<div align="center">

# Verdict

**The prediction market that settles itself.**

One Stellar USDC vault · a unique deposit address for every trader · GenLayer-reviewed outcomes · immediate winner payouts · CCTP withdrawals to Base and Arbitrum.

[Live app](https://verdict-markets.vercel.app) · [API health](https://verdict-markets.vercel.app/api/health) · [Architecture](#architecture) · [Deployments](#live-testnet-deployments) · [Verification](#verification) · [Security](#security-model)

[![Verify](https://github.com/TS-mfon/verdict/actions/workflows/ci.yml/badge.svg)](https://github.com/TS-mfon/verdict/actions/workflows/ci.yml)
[![Settlement worker](https://github.com/TS-mfon/verdict/actions/workflows/worker.yml/badge.svg)](https://github.com/TS-mfon/verdict/actions/workflows/worker.yml)
[![Telegram bot](https://github.com/TS-mfon/verdict/actions/workflows/telegram.yml/badge.svg)](https://github.com/TS-mfon/verdict/actions/workflows/telegram.yml)
[![Polymarket sync](https://github.com/TS-mfon/verdict/actions/workflows/market-sync.yml/badge.svg)](https://github.com/TS-mfon/verdict/actions/workflows/market-sync.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-0c6b4f.svg)](LICENSE)

<sub>Stellar Testnet · Circle USDC + CCTP · GenLayer StudioNext · Next.js 16 · Soroban Rust</sub>

</div>

![Verdict landing page](docs/assets/verdict-landing.png)

> [!WARNING]
> Verdict is a **testnet preview**, not production custody software. Test funds have no value. The contracts, passkey integration, and hosted relayer have not completed an independent security audit. CCTP withdrawals currently require a funded destination relayer on Base Sepolia and Arbitrum Sepolia.

## Why Verdict

Most prediction markets split the user experience across a bridge, an oracle committee, a manual resolution desk, and a payout queue. Verdict makes the settlement path part of the product:

| Friction | Verdict |
| --- | --- |
| Funds scattered across chains and contracts | **One Soroban vault** with a deterministic `W…` muxed contract deposit address per trader |
| Opaque disputes and retry loops | **GenLayer reads the published source** against canonical, hashed market terms |
| Winners wait for an operator | **Stellar releases winning balances immediately** after the verified verdict is written |
| Withdrawals trap USDC on Stellar | **Circle CCTP** delivers native USDC to Base Sepolia or Arbitrum Sepolia |
| A permanent server is needed to settle | **Vercel serverless API + GitHub Actions worker + repository-dispatch wake-ups** |
| Trading requires leaving the chat app | **Delegated operator limits** let a linked Telegram chat buy, sell, and claim while withdrawals still require wallet approval |

The core invariant is simple: **publish the rules first, let the source decide, and make settlement replay-safe.**

## Product tour

### Browse, price, and take a side

The landing page at `/` is built for discovery and conversion, in the spirit of Polymarket:

- A sticky header keeps **Connect wallet**, primary navigation, and a search box focused with `/` one click away.
- A category rail with live counts filters the board in place.
- The featured market pairs the question and YES/NO shortcuts with a hoverable one-week probability chart, volume, liquidity, and close time.
- **Hot topics** and a responsive market grid keep volume, sparklines, source odds, and YES/NO buttons on screen at every width.
- Clicking a card, or a YES/NO shortcut, opens the auth modal with the selected market and side carried through. After connecting, the trader lands directly on that market (or the market index) instead of hunting for it.
- Email sign-up/sign-in, passkey creation/unlock, and Stellar wallet connection sit side by side in the modal.

Discovering and pricing a market follows the useful parts of Polymarket's model without imitating an order book:

- Search, filter, sort, watch, and deep-link into every market.
- Browse Polymarket-style categories with counts, source artwork, 24-hour volume, and liquidity.
- Pooled markets show stake share; AMM markets show indicative YES/NO share prices.
- Fresh pools with dust collateral keep showing the imported source quote instead of a misleading `0¢ / 100¢`.
- Every market carries a source-linked probability chart with `1H / 1D / 1W / ALL` ranges.
- A sharp YES move animates the card green; a sell-off shakes it red, with reduced-motion support.
- A trade ticket shows exact cost, estimated shares, protected minimum, and potential payout before confirmation.
- Market pages keep the rules, source, timing, on-chain commitment, position, and review receipt together.

### Positions, P&L, and activity

`/positions` is a live book, not a transaction table. Each glossy position card combines the market artwork, current YES/NO quote, share count, mark value, entry cost, P&L, percentage return, status, and a sparkline. A portfolio P&L chart shows the last week of marked value. Cost basis is rebuilt from a server-backed ledger of verified Stellar trade receipts (`/api/portfolio`), so positions, P&L, and average cost follow the wallet across browsers and devices. Trades confirmed before this release (or made outside Verdict) have no recorded cost basis and still show a clear "cost basis starts with your next trade" state.

`/activity` separates CCTP withdrawal tracking from the verified trade ledger. Trade rows show side, USDC amount, shares bought or sold, source (wallet, passkey, or Telegram), timestamp, and a Stellar receipt link. Withdrawal rows show the burn receipt and, when delivered, the destination mint receipt.

### Trade from Telegram

The bot is a full command center, not a notification relay. Send `/start` or `/help` to see every command; typing `/` opens Telegram's menu with `/markets`, `/market`, `/portfolio`, `/profile`, `/review`, `/withdraw`, `/link`, and `/help`.

- `/market` without an ID opens a tappable market selector. Pick a market, choose YES or NO, choose a preset amount or enter a custom USDC amount, review the quote, and confirm from the same private chat.
- Open positions can be sold and settled winners can be collected from inline buttons on the market card.
- Linking is one-time and chat-scoped. A linked chat cannot trade from a group, and the bot never asks for a seed phrase or private key.
- Trades are placed through a revocable on-chain `OperatorGrant` with a 25 USDC per-trade limit, a 100 USDC rolling daily limit, and a 30-day expiry. The operator can call `stake_for`, `buy_for`, `sell_for`, and `claim_for` only; it cannot withdraw, settle markets, claim LP, change signers, or exceed the grant.
- `/withdraw` opens a Telegram Mini App (`/tg/withdraw`) for passkey smart accounts. The Mini App verifies Telegram `initData` server-side, unlocks the linked smart account with the owner's passkey, and reuses the same withdrawal form as the web app for Stellar and CCTP destinations. Every withdrawal still requires the passkey; the bot and its scoped operator can display balances and open the Mini App, but can never move funds out.
- G-wallet accounts still approve withdrawals with their wallet extension, so `/withdraw` guides them to the web portfolio in a browser. Group chats cannot withdraw, and the Mini App never asks for a seed phrase or private key.
- The webhook writes every update to a durable Postgres outbox, dispatches a `telegram-wake` event to GitHub Actions, and replies immediately when warm. If Vercel is cold or unavailable, the woken Actions worker drains the same outbox exactly once.

### Profile, settings, and discovery

`/profile` is a public trader page with an avatar, display name, username, bio, position preview, categories, Telegram status, and suggestions chosen from held/watchlisted categories. `/settings` edits the profile, resizes a PNG/JPEG/WebP avatar in-browser until it is under 1 MB, and creates a one-time Telegram link. The form is protected against a late profile fetch overwriting unsaved edits.

### Deposit once, receive your own address

The vault registers each owner with a sequential account ID and derives a `W…` muxed contract address from the contract address and that ID. Every deposit address resolves to the same deployed vault, so liquidity is pooled while deposits remain attributable.

A plain transfer to the contract without the registered ID is not credited.

### Optional passkey smart account

The app includes an opt-in passkey flow with sponsored Stellar transactions through the Stellar smart-account SDK. It is disabled by default (`NEXT_PUBLIC_SMART_ACCOUNTS=false`) and is not audited for production custody. Browser requests go to the same-origin `/api/relayer`, which validates the hosted function and authorization entries, caps the simulated resource fee, signs the transaction with a server-only sponsor account (`SMART_ACCOUNT_RELAYER_SECRET`), and submits it to Stellar Testnet. The SDF hosted proxy is used only as an upstream fallback when no sponsor secret is configured. The same smart account can sign one-tap withdrawals inside the Telegram Mini App: `POST /api/telegram/miniapp/session` verifies the signed `initData` (600-second freshness, private-chat only), binds it to the linked Verdict owner, and returns the public config. The Mini App only unlocks the exact smart-account contract linked to that Telegram chat, so a different passkey is rejected and the Telegram operator grant never includes withdrawal authority.

### Email sign-up with a permanent deposit address

Setting server-only `NEON_AUTH_BASE_URL` enables the email path in the auth modal. Sign-up and sign-in use Neon Auth (password or email OTP); Verdict stores only a hash of its own HttpOnly session token in the shared journal. After verifying the email, the user creates a passkey smart account, Verdict registers it with `register(owner)` on the shared vault, reads the returned account ID, and derives the permanent `W…` muxed deposit address. Returning email users unlock the same smart account with their passkey. Email alone never moves funds: every withdrawal still requires the passkey. When `NEON_AUTH_BASE_URL` is unset, the modal keeps the email option visible but disabled with an explanation, while wallet and passkey auth continue to work.

### GenLayer is treated as final

- `PENDING` means the source is not final yet; a later scan can start a fresh attempt.
- `YES`, `NO`, and `VOID` are terminal results.
- A finalized failed, canceled, or undetermined review becomes terminal `UNDETERMINED` until the refund deadline.
- A finalized transaction that reverted before writing contract state (`FINISHED_WITH_ERROR`, typically a few seconds of clock skew at `resolves_at`) is retried after 10 s up to five times while the resolution window is open, then becomes terminal `UNDETERMINED`. No outcome is ever invented.
- Stellar settlement verifies the final receipt, market key, terms hash, attempt ID, evidence hash, and exact decision before writing the outcome.

The deployed StudioNext contract uses the required v0.4 runner header and a non-zero explicit fee envelope. Deployment is rejected when either is missing.

See [`docs/RESOLUTION.md`](docs/RESOLUTION.md) for the complete resolution, settlement, and payout runbook, including the five-minute SLA architecture and its honest limits.

### Outbound CCTP withdrawals

A trader burns USDC through the Stellar CCTP messenger. The Actions worker reads the exact burn receipt, obtains the Circle attestation, and submits the destination mint through a relayer account. The destination mint is only marked final after the receipt consumes the expected Circle nonce and pays the recipient.

**Inbound EVM → Stellar CCTP deposits are not implemented yet.** The current product supports USDC already on Stellar and outbound withdrawals to Base Sepolia and Arbitrum Sepolia. Do not claim one-step deposits from another chain until that path is built and tested.

## Architecture

```mermaid
flowchart LR
    Browser[Next.js client] --> API[Vercel API routes]
    API --> DB[(Shared Postgres journal)]
    Browser --> Vault[Stellar Soroban vault]
    Browser --> Wallet[Freighter / passkey smart account]
    Worker[GitHub Actions worker] --> DB
    Worker --> Vault
    Worker --> GenLayer[GenLayer StudioNext resolver]
    Worker --> StellarRPC[Stellar RPC]
    Worker --> CCTP[Circle CCTP + destination relayer]
    Telegram[Telegram bot on Vercel + Actions] --> API
    Telegram --> Operator[Scoped Stellar operator]
    Operator --> Vault
    MiniApp[Telegram Mini App /tg/withdraw] --> API
    MiniApp --> Wallet
    API --> Wake[worker-wake repository dispatch]
    API --> Terms[market-terms repository dispatch]
    API --> TG[telegram-wake repository dispatch]
    Wake --> Worker
    Terms --> Worker
    TG --> Telegram
```

### Settlement sequence

```mermaid
sequenceDiagram
    actor Trader
    participant UI as Verdict
    participant Vault as Stellar vault
    participant Worker as Actions worker
    participant GL as GenLayer
    participant CCTP as Circle CCTP

    Trader->>UI: Connect wallet or passkey
    UI->>Vault: register(owner)
    Vault-->>UI: W… muxed deposit address
    Trader->>Vault: deposit USDC
    Trader->>UI: Buy YES / NO
    UI->>Vault: stake or AMM trade
    Worker->>GL: Review canonical terms + source
    GL-->>Worker: Final YES / NO / VOID / UNDETERMINED
    Worker->>Vault: settle_market(verified receipt)
    Trader->>Vault: claim payout
    Trader->>Vault: burn USDC for CCTP
    Worker->>CCTP: attestation + destination mint
    CCTP-->>Trader: Native USDC on Base or Arbitrum
```

### Shared durable journal

Vercel functions and GitHub Actions do not share a filesystem. Hosted runtimes therefore use one transactional Postgres journal:

- content-addressed terms and market commitments;
- Stellar event cursor and replay protection;
- market settlement progress and signed transaction recovery;
- owner-scoped withdrawal history;
- market price snapshots for source-linked charts;
- public profiles, unique usernames, avatars, and one-time Telegram link codes;
- a durable Telegram update outbox with atomic claims, leases, and retry backoff;
- a single worker lease implemented with an atomic upsert.

Local development and the test suite still use SQLite (`APP_DB_PATH=:memory:` or a temporary file). `APP_DB_PATH` deliberately takes precedence locally; hosted deployments set `DATABASE_URL` and must not set `APP_DB_PATH`.

The Postgres adapter uses row locks for progress updates and transactions for cursor/event ingestion, so an API request cannot overwrite a worker's signed settlement attempt. A live transaction smoke test runs against an isolated schema.

### No-server runtime

The Next.js app is hosted on Vercel. There is no always-on settlement server:

1. A confirmed customer action calls `/api/wake` after the Stellar transaction succeeds.
2. The route dispatches a bounded `worker-wake` repository event.
3. A wake dispatch runs `worker -- --settle` with a four-minute budget. It stays inside one runner while GenLayer admits, reviews, and finalizes the market and Stellar writes `mkt_set`, so a source that is already final at close settles in seconds rather than waiting for another run per step.
4. The five-minute schedule runs `worker -- --watch`. It settles what is due, then sleeps without holding the journal lease until the next `resolves_at + 3s` within its horizon, and settles that close in the same runner.
5. Open tabs add an exact close timer (`useMarketCloseWake`) at `max(resolves_at, closes_at) + 3s` and repeat at most once a minute while a due market remains unresolved.

The wake call is an accelerator, never part of transaction success. A failed dispatch releases its rate-limit slot and returns a generic recoverable response.

Watch runs and settle runs use separate Actions concurrency groups, so a wake never cancels an in-flight GenLayer review or Stellar settlement. Lease contention from a preempted watcher is retried inside the budget instead of failing the first tick. GitHub's cron is best-effort: a hard real-time five-minute guarantee with no open browser and a delayed schedule would require an always-on scheduler. If the external source has not published a final result, GenLayer correctly returns `PENDING` and no worker can force settlement.

[`keepalive.yml`](.github/workflows/keepalive.yml) also requests the public catalog every five minutes. This keeps the serverless function and Neon compute from going cold between user sessions; it never performs a write.

### Terms relay

The API and worker share terms through Postgres. When a curator stages or confirms a market, the canonical terms and hash are stored before broadcast. A `market-terms` dispatch also wakes the worker immediately; the scheduled pass repairs a missed relay on the next run.

### Delegated Telegram trading

The V2 Soroban vault keeps custody with the trader while allowing an explicitly configured operator to place trades from Telegram. The owner calls `set_operator(owner, operator, per_trade_limit, daily_limit, expires_at)` or `revoke_operator(owner)`; the active grant is readable through `operator_grant(owner)`.

Every operator trade is scoped to the owner and enforced on-chain:

- `stake_for` and `buy_for` debit the owner's vault balance and record the resulting position for that owner.
- `sell_for` and `claim_for` credit proceeds back to the owner only.
- Per-trade and rolling 24-hour daily limits are checked before accounting changes, and an expired or revoked grant is rejected.
- Operator methods are not authorized for withdrawals, settlement, LP claims, signer changes, or role changes.

The adversarial Soroban tests cover over-limit trades, daily-limit exhaustion, expiry, revoked operators, and attempts to call privileged methods. The V2 vault is deployed at the address below; the original V1 vault remains on-chain with its funds untouched.

### Hourly Polymarket catalog

[`market-sync.yml`](.github/workflows/market-sync.yml) runs at minute 17 of every hour. It reads live, open binary markets from Polymarket Gamma, creates a Stellar AMM market for each unseen source event through the configured curator, and refreshes mutable display metadata (image, 24-hour volume, liquidity, and YES/NO quotes) without rewriting the committed question or rules. New markets are seeded with `POLYMARKET_AMM_SEED_USDC` (5 USDC by default) so they can trade immediately. The curator can also queue the same sync from `/admin`.

The sync is idempotent by `(source, source_id)`: a retry updates metadata and never creates a duplicate market. Previously polled markets are never deleted when a new batch arrives. If a creation fails, the remaining markets still refresh and the failure is returned in the bounded sync summary. Each refresh also records a YES/NO price snapshot, so charts continue to work when the public source history endpoint is unavailable. Missing Polymarket CLOB token IDs are resolved on demand from the source market.

Production retention was verified against the shared Postgres journal on 2026-12-17: successive hourly syncs retained all earlier IDs and appended a new market each time (24 open markets, 24 metadata rows, 91 price snapshots at the latest sync `2026-12-17T21:14:15Z`).

The app also heals the schedule. When `GET /api/markets` sees a catalog whose newest `syncedAt` is older than 55 minutes, it dispatches the same `market-sync` event after the response. The worker exits early when another run already refreshed the catalog, so duplicate dispatches are cheap. A build-time snapshot (`src/data/catalog-snapshot.json`) is served for at most the first few seconds of a cold Neon start, then replaced by the live journal on the next request. Returning browsers also paint their last catalog from local storage while the network refreshes it.

Refresh the bootstrap snapshot during release preparation with `npm run market:snapshot`; it refuses to write an empty catalog.

## Live testnet deployments

| Component | Network | Address / identifier |
| --- | --- | --- |
| Frontend + API | Vercel Production | <https://verdict-markets.vercel.app> |
| Soroban vault (V2) | Stellar Testnet | `CAO43G2CZNXZYRVNE2VBEYNAFX6GDTLNTTI32U5XFOQLOR6PHG65VXZU` |
| Legacy Soroban vault (V1, untouched) | Stellar Testnet | `CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M` |
| Curator account | Stellar Testnet | `GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN` |
| Settlement relayer | Stellar Testnet | `GDSL47C2UQO6BSPGQG3UQNU2XM2WPL527XAGLCEVKFQTAKAE5BF76SXK` |
| Telegram operator | Stellar Testnet | `GDFTBTMPE3NH2PEOFBLHK3W4D7BODZKDCQD6HJJHVRH3IQDNOCYI7LNQ` |
| Test trader | Stellar Testnet | `GBJBIQKRGZUUFTUNA5LHQJTFFOKNE4PDH5ILGOAVIISJOWPK5V2BISGD` |
| GenLayer resolver | StudioNext (`studio-dev`, chain 61997) | `0x766DD406DD31E01CE03E3Be58F8bEDD198dA4c85` |
| GenLayer operator | StudioNext | `0xFf1670158f2c6A7C90a039004f85033973f6ca9d` |
| USDC SAC | Stellar Testnet | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| CCTP TokenMessengerMinter | Stellar Testnet | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| V2 vault WASM hash | Stellar Testnet | `c428e5d415d7d3a472ab3d24d4b6063c362fa63d14769c5794aa215e9d6a5794` |
| V2 upload transaction | Stellar Testnet | `25b7d242c028f6b5e0f0fadda5081656f241b85c81a527338c3724543f7457f9` (ledger `6292796`) |
| V2 deploy transaction | Stellar Testnet | `61e4b93dedeb3f9654e46848380145c50fc85338e5211552ae7d457d51a768cb` (ledger `6292797`) |
| V2 deployment ledger | Stellar Testnet | `6292797` |

Machine-readable receipts live in [`artifacts/deployments`](artifacts/deployments):

- [`stellar-testnet-v2.json`](artifacts/deployments/stellar-testnet-v2.json)
- [`stellar-testnet.json`](artifacts/deployments/stellar-testnet.json)
- [`genlayer-studio-dev.json`](artifacts/deployments/genlayer-studio-dev.json)
- [`wallets-testnet.json`](artifacts/deployments/wallets-testnet.json) — public addresses only

### Verified live flows

- V2 upload and deploy receipts finalized on Stellar Testnet at ledger `6292797`.
- Curator account `#1` deposited 200 USDC into V2 and test trader account `#2` deposited 50 USDC.
- 25 Polymarket-sourced AMM markets are live on V2 (19 initial, 6 appended by later hourly syncs) with a 5 USDC seed each; later syncs never clear or rewrite earlier markets. The 2026-12-17T21:14:15Z journal check held 24 markets, 24 metadata rows, and 91 price snapshots; the next hourly sync appended market #25 while retaining IDs 1–24.
- The scoped operator completed a live 1 USDC YES buy (`89bc012ae96a3a3579651045db084e7a3eb9ec2c7a7260590c460ce64b39b6d3`), then sold the full position (`630dd86383f8f3def5ab98942310353599e5c4915b5f3f5a98cea140cbaeb611`). The trader ended at `49.9999999 USDC` with a zero position, and the curator held `105 USDC` after seeding.
- Operator `withdraw_stellar` simulation is rejected while the owner's grant remains limited to `stake_for`, `buy_for`, `sell_for`, and `claim_for`.
- The production faucet created a fresh Stellar account through Friendbot and returned `needsTrustline: true` before any USDC was sent.
- The Telegram webhook returns 401 for an invalid secret, 200 for a signed probe, and triggered a passing `Verdict Telegram bot` workflow run.
- Legacy V1 checks: vault upload/deploy, distinct muxed addresses, idempotent registration, muxed deposit, native withdrawal, and unauthorized `create_market` rejection were exercised live.
- A fresh wallet was funded through the production faucet, signed its USDC trustline, registered on the live vault, received a `W…` payment address, and was paid by a second account. The vault credited the deposit in transaction `e556b2d9c1456fc0ae73512e2384df6735c9867af26d34d6c3a1d7235f067dba`; the registration is `223845bcaf6e14a814b628bcffa0d2db6afaae5e8303c23ff32d465382dd8c92`.
- GenLayer resolved Polymarket market `3244610` to a finalized `NO` with evidence hash `6baa6d5987fb1e6c7ded829e83bd258a67b576b6aefd7d23bb14f53ae1ddd798`.
- The final GenLayer resolver submission is `0x514361b51297a5cbee377f45c1bc0a442e29a1a935294a2b95afe81c7d0478ee`.
- The live review submission is `0x09026e4b2f3aadd350aad5093b29506a353546ac1ee1aa630c28e193481f0ead`.

## Repository map

```text
src/app/                 Next.js pages and API routes
src/app/landing.tsx      Polymarket-style discovery landing and live market catalog
src/app/landing-market-card.tsx Featured market, market tiles, and probability charts
src/app/auth-modal.tsx   Wallet, email OTP, passkey onboarding, and deposit address
src/app/glass-hero.tsx   Smoked-glass market index and settlement explainer
src/app/market-board.tsx Discovery, filters, search, watchlist
src/app/market-detail.tsx Rules, quotes, trade/claim ticket
src/app/positions.tsx    Glossy live positions, P&L cards, portfolio chart
src/app/activity.tsx     Dedicated withdrawal and trade-entry history
src/app/profile.tsx      Public profile, avatar/settings, Telegram linking
src/app/charts.tsx       Source-linked price and portfolio value charts
src/app/portfolio.tsx    Deposit, withdrawal, payment links, position preview
src/app/admin/page.tsx   Curator imports, staging, creation, resume
src/app/use-close-wake.ts Open-tab close timer for the settlement worker
src/lib/close-wake.ts    Pure close-wake planning and terminal filtering
src/lib/                 Stellar, terms, trading, categories, profiles, CCTP
src/server/              Journal, market history, Telegram webhook, worker, GenLayer
docs/RESOLUTION.md       Resolution, settlement, payout runbook and SLA limits
contracts/stellar/       Soroban V2 vault, operator grants, AMM accounting (29 tests)
contracts/genlayer/      GenLayer v0.4 resolver and tests (29 tests)
scripts/                 Deployment, vault migration, live checks, Telegram, UI/API agents
.github/workflows/       Verify, settlement worker, Telegram bot, Polymarket sync, keepalive
artifacts/               Deployment manifests, agent reports, audit ledger
tests/                   Unit, integration, contract fixtures, E2E
```

## Quick start

### Prerequisites

- Node.js **22.13+**
- Rust with `wasm32v1-none` for Soroban builds
- Stellar CLI **30+** for contract deployment
- Python 3.12 for GenLayer contract tests

### Run locally

```bash
npm ci
cp .env.example .env.local
npm run dev
```

Open <http://localhost:3000>.

Local routes:

- `/` — Polymarket-style discovery landing with featured chart, categories, search, and market grid
- `/markets` — market catalog
- `/markets/[id]` — rules, quote, trade, claim/refund
- `/portfolio` — deposit, payment link, withdrawal, position preview
- `/positions` — glossy live positions, P&L, returns, and portfolio chart
- `/activity` — dedicated trade and withdrawal history
- `/profile` and `/settings` — public trader profile, avatar, Telegram link, and operator grants
- `/admin` — curator imports, market sync, creation, staging, and settlement controls
- `/pay/[address]` — validated muxed payment link

### Test with the shared journal

```bash
DATABASE_URL='postgresql://…' npm run test:postgres
```

The smoke test creates an isolated schema, exercises terms, replay, conflict rejection, progress updates, owner history, and lease contention, then drops the schema.

## Configuration

Start from [`.env.example`](.env.example). Never commit `.env.local`, private keys, bot tokens, or relayer credentials.

| Group | Keys |
| --- | --- |
| Public app | `NEXT_PUBLIC_STELLAR_VAULT`, `NEXT_PUBLIC_CURATOR_ADDRESS`, `NEXT_PUBLIC_RELAYER_ADDRESS`, `NEXT_PUBLIC_OPERATOR_ADDRESS`, `NEXT_PUBLIC_STELLAR_RPC_URL` |
| Shared persistence | `DATABASE_URL` (hosted) or `APP_DB_PATH` (local SQLite) |
| Stellar runtime | `STELLAR_RPC_URL`, `STELLAR_ARCHIVE_RPC_URL`, `STELLAR_START_LEDGER`, `STELLAR_RELAYER_SECRET`, `STELLAR_OPERATOR_SECRET` |
| Curator CLI | `STELLAR_CURATOR_SECRET` |
| GenLayer | `GENLAYER_NETWORK=studio-dev`, `GENLAYER_RPC_URL`, `GENLAYER_SIGNER_KEY`, `GENLAYER_CONTRACT_ADDRESS`, `GENLAYER_RESOLUTION_LOOKUP=attempt` |
| CCTP | `BASE_SEPOLIA_RPC_URL`, `ARBITRUM_SEPOLIA_RPC_URL`, `CCTP_EVM_RELAYER_KEY` |
| Worker timing | `WORKER_SETTLE_SECONDS`, `WORKER_WATCH_HORIZON_SECONDS`, `WORKER_WATCH_SECONDS` |
| GitHub wake | `GITHUB_REPOSITORY`, `GITHUB_DISPATCH_TOKEN`, `APP_ORIGIN` |
| Email auth (Neon Auth) | `NEON_AUTH_BASE_URL` (server-only; leave blank to disable email and keep wallet/passkey auth) |
| Market sync | `POLYMARKET_SYNC_LIMIT`, `POLYMARKET_SYNC_IDS`, `MARKET_SYNC_CREATE`, `POLYMARKET_AMM_SEED_USDC` |
| Test faucet | `STELLAR_TEST_USER_SECRET` (Testnet treasury only) |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_OFFSET_PATH` |
| Optional passkeys | `NEXT_PUBLIC_SMART_ACCOUNTS`, smart-account verifier values, `SMART_ACCOUNT_RELAYER_SECRET`, `SMART_ACCOUNT_RELAYER_MAX_RESOURCE_FEE`, `SMART_ACCOUNT_RELAYER_UPSTREAM_URL` |

Only `NEXT_PUBLIC_*` values are exposed to the browser. Never prefix a private key or server credential with `NEXT_PUBLIC_`.

### GenLayer StudioNext requirements

The resolver must begin with the v0.4 runner header:

```python
# v0.4.0
# { "Depends": "py-genlayer:kzybg95x1gn21dw72m7hyg0maaap04n4nx55j9yt6fkdqxtz6bz0" }
```

The client must also send a non-zero explicit fee envelope. StudioNext sponsors execution, but `FeeValueMustBeNonZero` is still enforced. The worker fetches `estimateTransactionFees()` and retries transient RPC failures.

## Operations

### Settlement worker

```bash
npm run worker                       # local daemon, polls every 5 s
npm run worker -- --once
npm run worker -- --settle           # bounded settlement window (Actions wake)
npm run worker -- --watch            # settle due markets, then watch the next close
npm run journal:checkpoint
```

[`worker.yml`](.github/workflows/worker.yml) runs every five minutes with `--watch` and on `worker-wake` / `market-terms` dispatches with `--settle`. It uses the shared `DATABASE_URL`, verifies the journal schema, and prioritizes due market settlement before the CCTP withdrawal queue. Timing is bounded by `WORKER_SETTLE_SECONDS` (workflow `240`), `WORKER_WATCH_HORIZON_SECONDS` (`360`), and `WORKER_WATCH_SECONDS` (`600`). See [`docs/RESOLUTION.md`](docs/RESOLUTION.md) for the failover and retry invariants.

### Curator dashboard

`/admin` is the operational surface for the curator wallet. It shows open, reviewing, settled, and exception counts; lists markets with source and review status; and provides one-click `Sync Polymarket now` and `Run settlement` controls. Market creation stages canonical terms before wallet approval, resumes a failed relay without a second signature, and links directly to each created market.

### Telegram bot and command center

```bash
npm run telegram -- --once
npm run telegram -- --drain
npm run telegram:setup
```

Published commands: `/start`, `/help`, `/markets`, `/market [id]`, `/portfolio`, `/profile`, `/review [id]`, `/withdraw`, and `/link [code]`. There is no user-facing `/wake` command: the webhook and outbox wake the GitHub Actions worker automatically when a message arrives.

The live bot is [@verdictmarketbot](https://t.me/verdictmarketbot). `telegram:setup` registers the webhook, publishes the nine-command slash menu users see when they type `/`, and sets the "Open Verdict" mini-app menu button. Private chats can browse, link, and trade after an operator grant; group chats remain deny-by-default unless their numeric IDs are added to `TELEGRAM_ALLOWED_CHAT_IDS`. The webhook verifies Telegram's `X-Telegram-Bot-Api-Secret-Token` header in constant time and caps update bodies at 64 KB.

Every Telegram message is first written to the shared `telegram_updates` outbox. A newly queued update dispatches a `telegram-wake` repository event to GitHub Actions and is then claimed atomically by the Vercel webhook for an immediate reply. The webhook's claimed reply means normal chat stays fast; if the webhook cold-starts, times out, or cannot deliver, the woken Actions job runs `npm run telegram -- --drain`, claims the pending row with `FOR UPDATE SKIP LOCKED` (SQLite uses an immediate transaction), and replies exactly once. Claims expire after 60 seconds, so a crashed worker is recovered automatically; failed deliveries back off and stop after six attempts. Duplicate Telegram deliveries are idempotent and never send a second reply. The Actions polling fallback remains available when no webhook secret is configured.

### Contract deployment

```bash
npm run deploy:stellar
GENLAYER_NETWORK=studio-dev npm run deploy:genlayer
```

Deployment scripts write receipts to `artifacts/deployments/`. Treat the finalized GenLayer receipt as canonical; do not accept a pending or unrelated transaction as settlement proof.

## Verification

```bash
npm run typecheck
npm test
npm run test:e2e
npm run ui-agent
npm run backend-agent
npm run build
npm audit --omit=dev

cargo test --locked --manifest-path contracts/stellar/Cargo.toml
cargo fmt --manifest-path contracts/stellar/Cargo.toml --check
cargo clippy --locked --manifest-path contracts/stellar/Cargo.toml --all-targets -- -D warnings

python3 -B -m unittest discover -s contracts/genlayer/tests
```

| Check | Current result |
| --- | --- |
| TypeScript typecheck | clean |
| Unit / integration | 190 passing |
| Chromium E2E | 30 passing |
| Interactive UI agent | 8 scenarios, 39 steps, 0 findings |
| Backend/API agent | 65 probes, 0 failed |
| Production build | clean |
| Production dependency audit | 0 vulnerabilities |
| Soroban V2 vault | 29 passing |
| GenLayer resolver | 29 passing |
| Rust fmt / clippy | clean |
| Shared Postgres journal | live transactional smoke test passing |

The [`audit ledger`](artifacts/audit-report.md) records fixed bugs, failure traces, and remaining external verification limits.

### Browser and API agents

`npm run ui-agent` launches a disposable local app and drives real Chromium journeys: the discovery landing, feature chart, category rail, keyboard search, wallet/email/passkey auth modal, market intent, malformed and valid trades, settlement, deposits, payment links, withdrawals, curator creation, failed relay recovery, delayed configuration, and phone layout. It checks console errors, failed requests, overflow, duplicate IDs, accessible names, image alt text, and expected user-visible outcomes.

`npm run backend-agent` starts isolated Stellar, Circle, and GitHub fixtures and probes publication, replay, owner scoping, imports, fees, wake coalescing, rate limits, concurrent abuse, journal integrity, and secret leaks.

Reports are in [`artifacts`](artifacts). Screenshots are written under `test-results/` and are not committed.

## Security model

> [!CAUTION]
> Do not use Verdict with real funds. This project has not completed an independent custody or contract audit.

- No secret material belongs in the client, Git history, screenshots, logs, or build output.
- Settlement requires an exact finalized GenLayer receipt and matching market commitment.
- Stellar submissions verify the returned receipt against the locally signed XDR envelope.
- CCTP requires the exact burn message, Circle attestation, destination nonce, and a finalized destination mint.
- The journal uses idempotent event replay, row locks, a single worker lease, and conflict rejection.
- `UNDETERMINED` is terminal until the published refund deadline; it is never silently re-rolled.
- Passkey accounts are opt-in and disabled by default.
- The API exposes public read data; it does not accept private keys or hold user signing material.

Report suspected vulnerabilities through GitHub's private security advisory flow. Do not publish exploit details or funded-account traces in a public issue.

## Known limitations

- Payouts are pull-based by design: `settle_market` writes the outcome and emits `mkt_set`, after which winners collect immediately with `claim`/`claim_for`. Funds are not pushed into every wallet automatically, which keeps settlement cost independent of holder count.
- The five-minute settlement target depends on the published source already being final at close and on GitHub Actions starting the worker promptly. GitHub cron is best-effort; when no browser is open and a scheduled run starts late, a hard real-time guarantee would require an always-on scheduler. See [`docs/RESOLUTION.md`](docs/RESOLUTION.md).
- If Polymarket or Kalshi has not published a final result at close, GenLayer correctly returns `PENDING`; the worker retries with backoff and settles as soon as the source finalizes, or refunds at `resolve_by`.
- Inbound EVM → Stellar CCTP is not implemented.
- The CCTP destination relayer (`0x5947A1ebAfa05847afC1a5BB73192f041d371D61`) is funded with 0.01 ETH on Base Sepolia and 0.1 ETH on Arbitrum Sepolia; the remaining check is a full claim → withdraw → destination-mint run.
- The legacy V1 vault (`CDUX3W…`) still holds its original testnet funds and is not automatically migrated. V2 is the active vault; migration clears only vault-bound journal data while preserving profiles, Telegram links, and queued updates.
- Telegram private chats work without an allowlist; group chats must be allowlisted explicitly.
- The shared Neon credential should be rotated once more and the new URL applied to Vercel and the GitHub `DATABASE_URL` secret together. No secret was committed to Git.
- The passkey flow needs a hosted acceptance test and an independent review before custody use.
- Trade cost basis is server-backed from verified Stellar receipts and follows a wallet across devices. Only trades confirmed through Verdict are indexed; historical on-chain trades and trades from before this release have no recorded cost basis, so their mark value is shown without P&L.
- The Telegram Mini App passkey withdrawal flow has E2E coverage for its session, unlock-gate, fallback, and retry states, but has not yet completed a hosted passkey acceptance test inside a real Telegram client on desktop and mobile.
- Polymarket source history is fetched live and backed by hourly snapshots. There is no independent historical volume index yet.
- StudioNext and Stellar testnet RPCs are intermittently flaky; production clients must retry idempotently.

## Roadmap

### Milestone — Verified testnet release (next)

- [ ] Implement and verify inbound EVM → Stellar CCTP deposits; outbound Stellar → Base and Arbitrum withdrawals already exist.
- [ ] Complete and verify a live V2 settlement cycle: market close → GenLayer finality → `settle_market` → winner claim.
- [ ] Complete a live CCTP withdrawal: Stellar burn → Circle attestation → destination mint on Base Sepolia or Arbitrum Sepolia.
- [ ] Run hosted passkey acceptance tests on desktop and mobile.
- [ ] Complete an independent security audit/review of the vault, passkey flow, worker, and CCTP path.
- [ ] Complete production-readiness work: real USDC/mainnet deployment, monitoring, incident-response runbook, and legal/compliance review.

### Later

- [ ] Inbound EVM → Stellar CCTP deposits.
- [ ] Live hosted passkey acceptance tests on desktop and mobile.

### Completed

- [x] V2 vault with scoped operator grants, Telegram in-chat trading, and 19 seeded Polymarket AMM markets.
- [x] Source-linked market charts and hourly price snapshots.
- [x] Automated review → settlement path with exact close wake, lease-contention retry, and clock-boundary revert recovery inside the five-minute target.
- [x] Catalog retention across hourly polls (24 live markets, 91 price snapshots) verified on production Postgres.
- [x] Server-backed cost basis and cross-device portfolio analytics rebuilt from verified Stellar trade receipts.
- [x] Telegram Mini App signing and one-tap passkey withdrawals (`/withdraw` → `/tg/withdraw`), with owner-only authority enforced by the smart account.

## Contributing

1. Fork the repository and create a focused branch.
2. Add a failing test for every behavior change.
3. Run the full verification block above.
4. Keep secrets out of commits and use conventional commit messages.
5. Open a pull request with the test plan and any new deployment receipts.

## License

[MIT](LICENSE) © 2026 Verdict contributors.
