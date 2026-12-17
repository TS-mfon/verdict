# Resolution, settlement, and payout runbook

Verdict has no always-on settlement server. A market is reviewed by **GenLayer StudioNext**, settled on the **Stellar Soroban V2 vault**, and paid from the vault's internal winner balance as soon as the settlement receipt is final. This document describes the exact lifecycle, timings, failure handling, and operational checks.

> [!IMPORTANT]
> Verdict is a testnet preview. The 5-minute target below is an engineering SLO for the worker path, not a guarantee against external source publication delays or GitHub Actions scheduling jitter. The worker never invents a result: if the published source has not finalized, the market stays pending.

## 1. Resolution boundary

Every Stellar market commits to immutable canonical terms:

| Field | Meaning |
| --- | --- |
| `closes_at` | Betting closes on Stellar. All trade entry points reject at or after this timestamp. |
| `resolves_at` | GenLayer accepts a review only when `resolves_at <= timestamp < resolve_by`. Polymarket markets set `resolves_at = closes_at`. Kalshi markets use `max(close_time, expected_expiration_time)` because the event cannot be final before expiration. |
| `resolve_by` | Deadline for a funded, verified result. It is `resolves_at + 3 days` for imported markets. After this point the market can only be refunded. |

The review SLO is measured from `resolves_at`. For Polymarket that is identical to the betting close. For Kalshi, a final source result is not available at `closes_at`, so the review clock intentionally starts at `resolves_at`.

## 2. End-to-end lifecycle

```mermaid
stateDiagram-v2
    [*] --> OPEN: mkt_new indexed
    OPEN --> AWAITING_RESOLUTION: resolves_at reached, signed GenLayer tx journaled
    AWAITING_RESOLUTION --> AWAITING_RESOLUTION: admission / consensus / finalization polling
    AWAITING_RESOLUTION --> AWAITING_RESOLUTION: PENDING source, backoff then fresh attempt
    AWAITING_RESOLUTION --> AWAITING_SETTLEMENT: finalized YES / NO / VOID
    AWAITING_RESOLUTION --> UNDETERMINED: GenLayer terminal failure
    AWAITING_SETTLEMENT --> SETTLED: Stellar settle_market receipt verified (mkt_set)
    UNDETERMINED --> AWAITING_SETTLEMENT: resolve_by reached, void_expired submitted
    AWAITING_SETTLEMENT --> SETTLED: VOID receipt verified
    SETTLED --> [*]
```

### 2.1 Review and settlement

1. The worker scans Stellar vault events and reconciles every unsettled journal market whose `resolves_at <= ledgerTime`.
2. It publishes canonical terms to the journal (via the `market-terms` dispatch when a curator creates a market) and checks that the stored terms hash matches the on-chain commitment.
3. It signs a GenLayer `resolve_market(market_key, terms_json, terms_hash, attempt_id)` transaction locally and **journals the signed envelope before broadcasting**. A crash or cancelled Actions run resumes the exact envelope instead of double-spending a nonce.
4. GenLayer admits the transaction, runs consensus against the published source, and finalizes the decision. StudioNext auto-finalizes; non-Studio networks receive the extra finalization envelope when the protocol returns `canFinalize: true`.
5. The worker verifies the final GenLayer receipt, contract, signer, market key, terms hash, attempt ID, outcome (`YES`, `NO`, `VOID`, or `PENDING`), evidence object, and evidence hash.
6. For a terminal outcome the worker signs Stellar `settle_market(terms_hash, outcome, genlayer_tx, evidence_hash)` with the configured relayer and submits it **before** `resolve_by`. The Stellar contract accepts it only inside `[resolves_at, resolve_by)`, rejects replay of the same `genlayer_tx` receipt, writes the outcome, and emits `mkt_set`.
7. The worker verifies the `mkt_set` event against the signed XDR envelope and marks the journal market `SETTLED`. At that moment `claim` is open for every winner.

A finalized GenLayer transaction that ended with `FINISHED_WITH_ERROR` is an execution revert, not an undetermined review. The contract wrote no state, so the worker retries it with a fresh attempt after 10 seconds, up to five times while the resolution window is open. This absorbs small Stellar/GenLayer clock skew at the `resolves_at` boundary (the most likely cause of such a revert) without ever writing a fabricated outcome. If the transaction keeps reverting, the market becomes terminal `UNDETERMINED` and refunds follow the normal `resolve_by` path.

### 2.2 Payouts are claimable immediately

`settle_market` does not loop over every holder. That would make settlement cost grow with the number of traders and could exceed Soroban resource limits. Instead:

- Winners call `claim(owner, market_id)` (or the scoped Telegram operator calls `claim_for(operator, owner, market_id)`).
- The contract verifies the outcome and the owner's recorded position, computes the pooled or AMM payout, marks the position claimed, and **credits the owner's internal vault balance immediately**.
- The owner then calls `withdraw_stellar` to send USDC to their Stellar wallet, or `withdraw_cctp` to burn through Circle CCTP and receive native USDC on Base Sepolia or Arbitrum Sepolia.
- The AMM creator claims residual LP backing with `claim_lp`.
- The app's market page shows **Collect payout** / **Collect refund** as soon as the on-chain outcome is present. `/positions` shows won and refund positions with a Collect link. The Telegram bot exposes the same claim action.

"Immediately released" therefore means **claimable in the same settlement pass**, not credited to every wallet automatically. This is an explicit contract design choice documented in the audit ledger.

### 2.3 PENDING is not final

GenLayer returns `PENDING` when the source is unreachable, provisional, ambiguous, or has not published a final result. Verdict treats that as **not final** and never fabricates an outcome.

- The first three PENDING checks retry after 30 seconds, then 60 s, 120 s, 240 s, and finally every 300 s. The first 2.5 minutes of retries fit inside the 5-minute worker window.
- Each retry uses a fresh `attempt_id`, which the resolver permits while the prior outcome is `PENDING`.
- Once the source publishes a final result, the next attempt writes `YES`, `NO`, or `VOID` and settlement proceeds in the same runner.
- If no final result appears before `resolve_by`, the market is refunded through `void_expired`.

### 2.4 Terminal UNDETERMINED

A canceled, non-accepted, failed, or repeatedly reverting GenLayer resolution is terminal. The worker writes `UNDETERMINED`, clears the attempt, and stops submitting reviews. Refunds open only after the published `resolve_by` deadline via `void_expired`. This prevents an unresolved verdict from being silently re-rolled and satisfies the rule that GenLayer's terminal state is final. The single bounded revert-retry carve-out above only applies when the contract wrote no state at all and the resolution window is still open.

## 3. The five-minute SLA

### Target

When a market reaches `resolves_at` **and the published source already has a final result**, the worker aims to complete wake → GenLayer admission and consensus → finalization → Stellar `settle_market` → verified `mkt_set` receipt in **under five minutes**.

### How it is met

| Layer | Behavior |
| --- | --- |
| Open browser | `useMarketCloseWake` schedules a wake at `max(resolves_at, closes_at) + 3s`. Any open Verdict tab watching the catalog triggers it, then repeats at most once a minute while a due market is still unresolved. |
| Vercel wake route | `POST /api/wake` dispatches a `worker-wake` repository event to GitHub Actions. Per-IP and global limits prevent dispatch abuse; a failed dispatch releases its reservation. |
| GitHub Actions dispatch | A `worker-wake` (or `market-terms`) run executes `worker -- --settle` with `WORKER_SETTLE_SECONDS=240`. The runner stays alive and polls GenLayer/Stellar every 3 seconds until all due markets settle, instead of exiting after one pass. |
| GitHub Actions schedule | Cron runs every five minutes with `worker -- --watch`. Each runner first settles anything already due, then sleeps without holding the journal lease until the next `resolves_at + 3s` within a 360-second horizon, and settles the full lifecycle inside the same runner. |
| Concurrency | Watch runs (`verdict-worker-watch`) use `cancel-in-progress: true`, so a new scheduled watcher replaces an older sleeping one. Settle runs (`verdict-worker-settle`) queue without cancelling each other, so a wake never kills an in-flight GenLayer review or Stellar settlement. A watcher holds no lease while sleeping, letting a dispatch settle immediately beside it. |
| Lease contention | If a cancelled runner has not yet released its 60-second lease, `--settle` and `--watch` wait and retry the scan inside their budget instead of failing on the first tick. |
| Priority | Market settlement runs before the outbound CCTP withdrawal queue. A bridge backlog cannot starve a closing market. |
| Retry backoff | PENDING retries at 30 s ×3, then 60 s, 120 s, 240 s, 300 s. Transient Stellar/GenLayer errors retry after 20 s, execution reverts after 10 s (up to five attempts), and an active review polls every 3 s inside the same window. |

### Honest limits

- **Source finality.** If Polymarket or Kalshi has not published a final result, GenLayer correctly returns `PENDING`; no worker can force a result. Settlement then happens as soon as the source finalizes, or the market voids at `resolve_by`.
- **GitHub scheduling.** GitHub's cron is best-effort and may start a scheduled run late. The watcher overlap plus browser dispatch reduces the practical gap, but a hard real-time guarantee requires a paid always-on scheduler or dedicated server. No Vercel cron latency is hidden behind the "five minutes" claim.
- **Terminal undetermined.** Refunds intentionally wait for `resolve_by`, not five minutes.
- **Kalshi.** The review clock is `resolves_at`, which may be later than the betting close.

## 4. Worker modes and configuration

```bash
npm run worker                 # long-running local daemon, polls every 5 s
npm run worker -- --once       # one scan + reconcile pass
npm run worker -- --settle     # one bounded settlement window
npm run worker -- --watch      # settle what is due, then watch for the next close
npm run journal:checkpoint     # verify the shared Postgres schema or local SQLite integrity
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `WORKER_SETTLE_SECONDS` | `270` | Maximum seconds for a `--settle` window (workflow sets `240`). |
| `WORKER_WATCH_HORIZON_SECONDS` | `360` | How far ahead `--watch` will wait for a known `resolves_at`. |
| `WORKER_WATCH_SECONDS` | `600` | Maximum lifetime of a `--watch` runner. |

The worker also requires the live runtime secrets documented in `.env.example`; none of them are exposed to the browser.

## 5. Failure and recovery invariants

- **Single writer lease.** A Postgres/SQLite lease serializes each tick. Conflicts skip safely rather than racing signers.
- **Sign before send, journal before broadcast.** Every GenLayer and Stellar envelope is persisted and verified against the local XDR before submission.
- **Receipt before retirement.** Expired or failed envelopes are re-checked against the chain before a replacement is signed.
- **No fabricated finality.** Only a finalized GenLayer result plus a matching `mkt_set` event transitions a market to `SETTLED` with YES/NO/VOID.
- **Void fallback.** At or after `resolve_by`, the relayer can submit `void_expired`; the contract is permissionless at that boundary so any user can also unblock a refund. The UI exposes **Request market refund**.
- **Idempotent claim.** `claim` rejects a second claim for the same owner/market; `claim_lp` is single-use.

## 6. Catalog retention

The hourly Polymarket job upserts metadata; it never truncates the market table. A later poll adds unseen source markets and refreshes mutable metadata/prices for existing markets, while earlier markets remain in the journal and `/api/markets`. This was verified against production Postgres on 2026-12-17: **24 markets** (21 AMM, 3 pooled) remained listed across syncs, all 24 with metadata and 91 recorded price snapshots. A subsequent hourly sync appended market **#25** while IDs 1–24 remained live, confirmed by the production `/api/markets` response. Regression coverage lives in `tests/market-sync.test.ts` (`a later poll adds new markets without clearing previously imported ones`).

The Vercel catalog caches the live read for 60 seconds and briefly serves the bundled snapshot only while a cold journal read times out; the live roster replaces it automatically.

## 7. Automated coverage

- `tests/worker/settlement-loop.test.ts` — full GenLayer admission/finalization/Stellar settlement inside a 270 s window; PENDING backoff sequence; execution-revert retry and bounded-terminal behavior; lease-contention retry for both settle and watch modes; settlement prioritized over withdrawals; watcher sleeping to an approaching close; watcher exiting when nothing closes; watcher sleeping through a retry beyond one settle budget (no busy loop).
- `tests/worker/worker.test.ts` — signed-envelope recovery, settled-receipt verification, deadline refunds, terminal UNDETERMINED, log redaction, withdrawal bounds.
- `tests/close-wake.test.ts` — due/future/terminal close-wake planning and clock padding.
- `tests/market-sync.test.ts` — idempotent creation, metadata refresh, retention of earlier markets.

For live operations, run `npm run worker -- --once` with production credentials, then check `GET /api/health`, `GET /api/markets`, and the Actions run history.
