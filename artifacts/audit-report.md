# Stellar Markets full-stack audit

## Phase 1 — Architecture and dependency map

```text
Browse / and /markets/[id]
  → /api/markets → deployment-bound SQLite catalog and canonical terms
  → Stellar RPC market / position reads → commitment check → review ticket
  → Freighter or Varial → signed Testnet transaction → Soroban vault

/portfolio and /pay/[address]
  → /api/config → sign register, deposit, claim or withdraw_stellar
  → USDC Stellar Asset Contract → one vault balance per owner
  → /api/payout-fee for CCTP → sign withdraw_cctp on Stellar
  → Circle burn event → Iris attestation → destination Circle receiver/native USDC
  → worker journal → /api/withdrawals → activity and explorer receipts

/admin and market CLI
  → /api/imports → Polymarket Gamma or Kalshi → canonical terms + SHA-256
  → curator approval → durable terms → create_market → verified mkt_new
  → SQLite catalog and worker scan

Worker
  → check deployment, acquire journal lease, page Stellar events
  → re-read immutable market terms and current vault state
  → GenLayer resolve_market → provider evidence → finalized result proof
  → relayer signs settle_market → mkt_set → public result and claims
  → after the review deadline, void_expired makes refunds claimable
```

The vault holds balances, positions, market collateral, receipt IDs, and W-address registrations in Soroban. The constructor fixes the curator, Stellar relayer, USDC contract, and CCTP messenger. The curator controls listings and the GenLayer operator initiates reviews. Stellar authorizes settlement through one relayer. There is no browser session credential that substitutes for wallet authorization. The app and worker journals are deployment-local, so canonical terms travel through a hash-bound `market-terms` repository dispatch. Circle delivery is limited to the configured Base Sepolia and Arbitrum Sepolia routes.

The audit began with the local snapshot taken before these edits. The workspace has no Git history, so locations below refer to that snapshot. Generated build trees, local credentials, installed package internals unrelated to these flows, and live state-changing operations are outside the source review.

## Phase 2 — Bug ledger

### [BUG-001] [HIGH]

- **Layer** Frontend
- **Location** `src/lib/wallet.ts:L53-L81`, `src/app/market-detail.tsx:L144-L156`
- **Root Cause** The recovery key included the AMM quote's minimum. New market data could change that minimum for the same customer intent.
- **Exploit or Failure Trace** A customer approves a purchase, then loses the RPC response. The market moves before the next review. The same order now reads a different storage key and asks for a second approval while the first submission is unresolved.
- **Remediation Plan** Identify the intent independently of its changing quote, validate the saved operation, and recover the exact signed envelope before opening another approval. Exercise a dropped response with a changed quote in the browser tests.

### [BUG-002] [HIGH]

- **Layer** UX Flow
- **Location** `src/app/portfolio.tsx:L87-L139`, `src/app/portfolio.tsx:L168-L175`
- **Root Cause** The review rendered the newest Circle fee. The final operation reused the earlier fee cap stored under the same withdrawal intent.
- **Exploit or Failure Trace** A customer retries an interrupted cash-out after the delivery quote changes. The review shows one amount while the transaction arguments contain the earlier amount.
- **Remediation Plan** Show the saved fee cap for a signed pending withdrawal, reuse its burn ID and operation, and allow a fresh quote after a definitive, recoverable failure.

### [BUG-003] [HIGH]

- **Layer** Backend
- **Location** `scripts/deploy-genlayer.ts:L25-L47`
- **Root Cause** On Bradbury the SDK's deployment call returns the GenLayer protocol ID, while the EVM receipt lookup and resume path expected the signed EVM envelope hash.
- **Exploit or Failure Trace** Submit a deployment through the Bradbury SDK. The envelope is mined, the SDK returns the distinct protocol ID, and the script polls that ID as an EVM receipt until it times out.
- **Remediation Plan** Capture and disclose the EVM hash before broadcast, check its receipt and admission, then switch to the protocol ID for consensus reads. Test with distinct hashes and the real SDK against local RPC.

### [BUG-004] [HIGH]

- **Layer** Protocol
- **Location** `contracts/genlayer/market_resolution.py:L279-L315`, `src/server/genlayer.ts:L134-L155`, `src/server/genlayer-proof.ts:L27-L49`
- **Root Cause** Only the latest resolution was addressable. Once terminal, later submissions were successful no-ops with a different attempt ID. The worker correctly required an exact attempt match and could not certify the result using the no-op.
- **Exploit or Failure Trace** GenLayer finalizes and the local attempt pointer is lost before Stellar settlement. The worker retries during the review window. GenLayer preserves its first terminal result, so the new receipt never matches the one readable attempt and settlement stalls.
- **Remediation Plan** Keep the first verdict immutable, persist retrievable finalized evidence per attempt, and allow an in-window retry to record the same terminal outcome under its new proof ID. Verify the finalized receipt and exact attempt on the worker.

### [BUG-005] [HIGH]

- **Layer** Backend
- **Location** `src/app/admin/page.tsx:L118-L144`, `src/app/api/markets/route.ts:L23-L45`
- **Root Cause** The wallet could broadcast market creation before the only durable server copy of the canonical terms existed.
- **Exploit or Failure Trace** The approved transaction reaches Stellar, then the browser loses its local storage before publishing. The create event contains the hash but no terms. The journal cannot display the rules or give GenLayer the committed inputs.
- **Remediation Plan** Validate the curator's exact signed Stellar creation envelope and store its matching terms before broadcast. Expose a listing after its successful creation event or receipt is verified. Test staging, retry, wrong vault, mismatched terms, and mismatched receipt with real XDR.

### [BUG-006] [HIGH]

- **Layer** Protocol
- **Location** `src/lib/terms.ts:L32-L41`, `contracts/genlayer/market_resolution.py:L47-L81`, `contracts/stellar/src/markets.rs:L37-L45`
- **Root Cause** JavaScript accepted text it would repair or escape during UTF-8 encoding, and the two runtimes disagreed about which whitespace counted as empty. Stellar also accepted deadlines outside the consumers' agreed calendar range.
- **Exploit or Failure Trace** A curator submits a malformed Unicode field or out-of-range date. The client can compute a commitment that the resolver cannot decode or the calendar input cannot represent. A market created with it can become unresolvable within a useful window.
- **Remediation Plan** Require well-formed scalar Unicode, share the Unicode White_Space definition, and cap deadlines at the end of year 9999 in the UI, API, GenLayer and Soroban.

### [BUG-007] [HIGH]

- **Layer** Backend
- **Location** `src/server/stellar.ts:L145-L159`, `src/server/stellar.ts:L224-L234`, `src/server/worker.ts:L73-L81`
- **Root Cause** The worker depended on a single RPC's retention window. One-shot diagnostics reported scan failures only through logs and still returned success.
- **Exploit or Failure Trace** The worker stops longer than the primary provider keeps events or burn receipts. It cannot advance safely. Operators running `--once` see exit status zero while funded withdrawals remain unprocessed.
- **Remediation Plan** Accept a verified archive endpoint for required event and receipt history, surface failures to one-shot callers, and preserve the cursor until missing history is recovered.

### [BUG-008] [MEDIUM]

- **Layer** Backend
- **Location** `src/server/journal.ts:L125-L129`, `src/app/api/markets/route.ts:L10-L17`, `src/app/api/withdrawals/route.ts:L8-L13`, `scripts/market.ts:L25-L42`
- **Root Cause** Only the worker checked deployment identity. The API and CLI could reuse a journal that belonged to a different vault.
- **Exploit or Failure Trace** Point the app at another vault while keeping the existing SQLite path. The catalog serves earlier listings and new writes can collide on market ID.
- **Remediation Plan** Bind or verify the vault in every journal entry point and protect the worker's resolver binding. Retain compatibility with journals already bound to the correct vault.

### [BUG-009] [MEDIUM]

- **Layer** Backend
- **Location** `src/app/api/markets/route.ts:L23-L47`, `src/app/api/payout-fee/route.ts:L12-L27`
- **Root Cause** The route handlers checked limits after buffering full bodies, and public market confirmation initiated lookups without a concurrency limit.
- **Exploit or Failure Trace** A request or upstream response exceeds its expected size. The old handler continues reading the entire body before rejecting it. During busy periods confirmation calls also contend for the same RPC connection pool.
- **Remediation Plan** Count UTF-8 bytes while reading and cancel oversized bodies. Bound concurrent market receipt lookups and return a clear retry status.

### [BUG-010] [MEDIUM]

- **Layer** Frontend
- **Location** `src/app/shell.tsx:L99-L106`, `src/app/shell.tsx:L151-L158`, `src/app/market-detail.tsx:L144-L159`, `src/app/market-detail.tsx:L218`
- **Root Cause** Reviews could survive changes to the connected wallet. Confirmation relied on the previously rendered owner and did not recheck all reviewed context.
- **Exploit or Failure Trace** A customer switches accounts in their wallet after reviewing a trade. The page can keep the old balance and review long enough to attempt approval for the wrong account.
- **Remediation Plan** Refresh the active identity before signing, reset reviews on wallet changes, and check available funds or shares at confirmation. Preserve exact signed retry for requests already submitted.

### [BUG-011] [MEDIUM]

- **Layer** UX Flow
- **Location** `src/app/portfolio.tsx:L43-L57`, `src/app/portfolio.tsx:L115-L139`, `src/app/market-detail.tsx:L149-L159`
- **Root Cause** Some address lookups, storage operations, and argument conversions ran before the shared transaction status handler. Local catch blocks discarded their errors.
- **Exploit or Failure Trace** The deposit-address RPC fails before wallet approval. The loading state disappears with no explanation or guidance.
- **Remediation Plan** Give pre-approval work its own visible progress and actionable error, while keeping the shared transaction messages for approval and confirmation.

### [BUG-012] [MEDIUM]

- **Layer** Backend
- **Location** `src/app/api/withdrawals/route.ts:L8-L16`, `src/server/journal.ts:L169-L178`, `src/server/journal.ts:L263-L265`
- **Root Cause** Every customer activity poll parsed all withdrawal rows, then filtered by wallet and applied the display limit.
- **Exploit or Failure Trace** Journal history grows. A customer who has never withdrawn still incurs a full scan and JSON parse of every withdrawal.
- **Remediation Plan** Index the withdrawal owner and let SQLite filter and limit before the API projects results.

### [BUG-013] [LOW]

- **Layer** Frontend
- **Location** `src/app/globals.css:L1`, `tests/e2e/customer.spec.ts:L1-L120`, `tests/e2e/markets.spec.ts:L1-L65`
- **Root Cause** Browser fixtures waited for the full page load and depended on remote Google Fonts requests to complete.
- **Exploit or Failure Trace** Browser traces show five navigations timing out with the page already rendered and a font request still pending. The customer action assertions never run.
- **Remediation Plan** Isolate the external font requests in the harness, navigate to DOM readiness, and assert visible page behavior. Use the real wallet message bridge with isolated local RPC fixtures.

### [BUG-014] [MEDIUM]

- **Layer** Protocol
- **Location** `src/lib/imports.ts:L13-L31`, `contracts/genlayer/market_resolution.py:L138-L168`
- **Root Cause** Polymarket imports accepted native outcome arrays and coerced any ID to a string, while the resolver required JSON-encoded arrays and an exact string ID.
- **Exploit or Failure Trace** An imported listing has ordinary array fields or a numeric ID. Its rules can be committed successfully, then a valid final outcome with the same provider representation returns PENDING.
- **Remediation Plan** Use the same ID rules and supported array encodings across both runtimes. Preserve exact decimal text checks and explicit provider finality.

### [BUG-015] [MEDIUM]

- **Layer** Backend
- **Location** `src/server/worker.ts:L170-L176`, `src/server/worker.ts:L212-L214`
- **Root Cause** A mined EVM finalization envelope remained reserved while the worker waited for the GenLayer consensus view to reflect the result.
- **Exploit or Failure Trace** The finalization EVM receipt arrives first and the consensus query lags. A second market reaches its review window, but the worker protects a signer nonce which the first transaction already consumed.
- **Remediation Plan** Verify the mined EVM envelope, then release the signer reservation. Maintain the exact finalized GenLayer decision requirement independently of the nonce reservation.

### [BUG-016] [MEDIUM]

- **Layer** Frontend
- **Location** `src/app/market-board.tsx:L19-L31`
- **Root Cause** A card took one on-chain price snapshot for an unchanged catalog listing.
- **Exploit or Failure Trace** Another customer trades while the board stays open. The detail ticket reflects the changed pool while the card keeps the original figure.
- **Remediation Plan** Refresh displayed open-market figures periodically, suppress overlapping reads, and match the live contract commitment and market type before displaying a quote.

### [BUG-017] [MEDIUM]

- **Layer** UX Flow
- **Location** `src/app/portfolio.tsx:L210-L233`, `src/app/portfolio.tsx:L294-L302`, `src/app/shell.tsx:L12-L44`, `src/app/shell.tsx:L78-L80`
- **Root Cause** A failed resource fetch could present as permanent loading, and recurring catalog responses could restart a portfolio scan even when the market IDs stayed the same.
- **Exploit or Failure Trace** Open a payment link while the config API is unavailable. The page stays at “Checking the payment link”. In a large portfolio, refreshing the unchanged catalog can interrupt slow position reads before they finish.
- **Remediation Plan** Bound request time, offer a retry for unavailable configuration and catalog requests, and tie position reads to stable market IDs and wallet context. Preserve known positions if an individual lookup fails.

### [BUG-018] [HIGH]

- **Layer** Protocol
- **Location** `src/server/cctp.ts:L130-L142`, `src/server/worker.ts:L56-L60`
- **Root Cause** CCTP delivery was terminal after the first block beyond the destination receipt. The worker then stopped checking that mint.
- **Exploit or Failure Trace** The recipient sees “Delivered” for a mint included near the destination head. The sequencer replaces that block before finality, removing the mint while the journal still reports delivery.
- **Remediation Plan** Require a canonical destination receipt covered by the finalized block tag, recheck legacy delivery rows, and keep pending signer nonces reserved while allowing safe additional mints.

### [BUG-019] [MEDIUM]

- **Layer** Frontend
- **Location** `src/lib/stellar.ts:L104-L114`, `src/lib/wallet.ts:L56-L69`
- **Root Cause** Customer and CLI submission flows accepted a terminal RPC status without checking that its XDR envelope matched the locally signed transaction.
- **Exploit or Failure Trace** A Stellar RPC returns a valid success response for a different transaction hash. The UI shows confirmation or clears the saved approval even though the intended transaction remains unresolved.
- **Remediation Plan** Verify successful and failed terminal receipts against the exact envelope and retain the signed approval whenever the receipt conflicts. Share the hash check with the worker and curator API.

The customer flow uses the browse-first catalog, Yes/No selection, and price preview conventions from Polymarket and the review ticket and balance views from Kalshi. The official Kalshi demo was used for the ticket after the production site rate-limited the session. [Polymarket](https://polymarket.com/) · [Kalshi demo](https://demo.kalshi.co/markets/kxgoldw/gold-weekly-price-/kxgoldw-26dec1117) · [Kalshi portfolio](https://help.kalshi.com/en/articles/13823844-portfolio-balances-and-positions)

## Phase 3 - continuation audit

The Verdict continuation reviewed the passkey, Actions, Telegram, resolution-finality, and contract-payout surfaces added after the original report.

### [BUG-020] [HIGH]

- **Layer** Frontend / wallet
- **Location** `src/lib/passkey.ts`
- **Root Cause** A successful relayer acknowledgement was returned as a successful Stellar transaction before an on-chain receipt existed.
- **Failure Trace** The UI could clear a pending operation, display a confirmation, and skip recovery while the transaction was still only submitted.
- **Remediation** Poll for the exact Stellar receipt, verify its envelope hash, surface a recoverable pending error after the bounded wait, and keep the pending hash until success or definitive failure.

### [BUG-021] [HIGH]

- **Layer** Frontend / publication API
- **Location** `src/app/admin/page.tsx`, `src/app/api/markets/route.ts`
- **Root Cause** Passkey curator creation recorded an empty envelope, while the publication endpoint treated an empty envelope as an invalid signed approval. Market creation could fail after the passkey transaction was already submitted.
- **Failure Trace** The terms were not staged, so the worker could not resolve the on-chain market even if creation succeeded.
- **Remediation** Add an explicit server-validated `staged` publication intent, store canonical terms by hash, keep signed-envelope verification for extension wallets, and make passkey resume check the receipt rather than attempting to replay an empty envelope.

### [BUG-022] [HIGH]

- **Layer** Operations
- **Location** `.github/workflows/worker.yml`, `.github/workflows/telegram.yml`
- **Root Cause** The no-server runtime had no scheduled worker, wake dispatch target, Telegram polling loop, or state preservation.
- **Failure Trace** Markets could close without a process to settle them, and Telegram updates could be lost or replayed.
- **Remediation** Add concurrency-controlled Actions workflows, repository-dispatch wake-ups, SQLite checkpointing, cache restore/save, a separate Telegram offset cache, and documented eviction/concurrency limits.

### [BUG-023] [HIGH]

- **Layer** Protocol
- **Location** `src/server/worker.ts`, `src/server/journal.ts`
- **Root Cause** A finalized failed/canceled/undetermined GenLayer review caused the worker to clear the attempt and retry until the refund deadline.
- **Failure Trace** The market contradicted the product promise that GenLayer's unresolved verdict is final, repeatedly consuming signer work and delaying the known terminal outcome.
- **Remediation** Add `UNDETERMINED` as a terminal journal state, stop resolution attempts before the deadline, retain the diagnostic error, and resume only through `void_expired` after the published deadline. Add regression coverage for the terminal transition and deadline refund.

### [BUG-024] [MEDIUM]

- **Layer** UX / accessibility
- **Location** `src/app/landing.tsx`
- **Root Cause** Reduced-motion visitors could not move the dive at all because wheel, drag, and key handlers returned early. Space also did not actually pause because the drift acceleration immediately resumed.
- **Failure Trace** Accessibility users could not inspect chapters, and keyboard users saw a pause command with no effect.
- **Remediation** Allow manual position changes under reduced motion, add a real paused state, resume on deliberate movement, and keep automatic drift disabled for reduced motion.

### [BUG-025] [MEDIUM]

- **Layer** Backend / Telegram
- **Location** `scripts/telegram-bot.ts`
- **Root Cause** Command parsing, chat authorization, market ordering, and HTML escaping had no regression tests even though they process untrusted bot input.
- **Failure Trace** A malformed command or source question could produce incorrect ordering or broken/HTML-injected replies.
- **Remediation** Export bounded, testable helpers for command parsing, chat allowlisting, open-market selection, escaping, and summary injection; add tests for all paths.

### [BUG-026] [MEDIUM - operational limitation]

- **Layer** Operations
- **Location** Actions cache-backed journal
- **Root Cause** Actions cache is eviction-prone and not a transactional multi-run database.
- **Failure Trace** A cache eviction can lose journal progress and terms. Two independent runs must not process the same journal at once.
- **Remediation** Checkpoint and integrity-check before save, use workflow concurrency groups and the journal lease, and document that this is testnet/demo durability only. A production deployment needs durable external storage.

### [BUG-027] [MEDIUM - unverified external dependency]

- **Layer** Frontend / custody
- **Location** `src/lib/passkey.ts`, smart-account relayer
- **Root Cause** The passkey SDK and hosted relayer have not been exercised end-to-end against the configured live relayer in this environment, and the dependency is unaudited.
- **Failure Trace** A relayer/account-version mismatch could fail passkey creation or sponsored operations even though extension-wallet flows pass.
- **Remediation** Keep passkeys behind `NEXT_PUBLIC_SMART_ACCOUNTS`, document the risk prominently, and require a funded browser acceptance test plus independent security review before enabling them by default.

### [BUG-028] [LOW]

- **Layer** Frontend
- **Location** `src/app/landing.tsx`
- **Root Cause** Space changed the internal paused ref, but the visible pause control read a separate React state that only the pointer control updated.
- **Failure Trace** Keyboard users pressed Space, the dive stopped, and the control still said “Auto-diving”; the next Space press could invert the hidden state again.
- **Remediation** Update the React state from the keyboard handler as well, cover pause/resume in Chromium E2E, and keep reduced-motion behavior separate.

### [BUG-029] [MEDIUM]

- **Layer** Frontend / interaction
- **Location** `src/app/landing.tsx`
- **Root Cause** The immersive wheel handler was passive, so one wheel gesture changed the dive speed and scrolled the document at the same time. Resuming with wheel, drag, or an arrow key also skipped the visible pause-state update.
- **Failure Trace** A visitor trying to steer the dive could be thrown into the next section before the chapter changed. A visitor who paused, then wheeled or dragged, saw the dive move while the control still said “Paused.”
- **Remediation** Capture wheel input only while the hero is in view, prevent the competing page scroll, synchronize every resume path with the visible control, preserve Space/Page/Arrow behavior, and cover the wheel-resume and zero-scroll behavior in Chromium E2E.

### [BUG-030] [LOW]

- **Layer** Frontend / market catalog
- **Location** `src/app/market-board.tsx`
- **Root Cause** A transient Stellar read failure replaced a card’s last verified figures with `null`, even when the same market, terms hash, vault, and market kind were still current.
- **Failure Trace** A brief RPC failure could make a live card lose its probability and collateral until the next successful poll, creating a misleading blank state.
- **Remediation** Preserve the last matching snapshot on a failed refresh while still discarding data when the market commitment changes.

### [BUG-031] [MEDIUM]

- **Layer** Frontend / market index
- **Location** `src/app/glass-hero.tsx`
- **Root Cause** Escape had no handler, and the explainer's “Back to the board” link only targeted `#market-index`; neither action closed the full-surface definitions view.
- **Failure Trace** A visitor could reach the settlement board link or press the conventional Escape key and remain trapped in the explainer, with the market board still inert behind it.
- **Remediation** Close on Escape with focus returned to “How settlement works,” close before following the board anchor, and cover both paths in Chromium E2E and the interactive UI agent.

### [BUG-032] [HIGH]

- **Layer** Frontend / portfolio interaction
- **Location** `src/app/globals.css`, `src/app/portfolio.tsx`
- **Root Cause** The decorative `funds-card::before` ring covered the action area and intercepted pointer events. The decorative pseudo-element had no `pointer-events: none`.
- **Failure Trace** At desktop widths, clicking “Withdraw” was intercepted by the enclosing funds card, so the withdrawal form could not be opened from the visible control.
- **Remediation** Make the decoration non-interactive, add an explicit Overview return, and verify both Add funds and Withdraw remain directly clickable in the UI agent.

### [BUG-033] [LOW]

- **Layer** Frontend / portfolio navigation
- **Location** `src/app/portfolio.tsx`
- **Root Cause** The active Add funds or Withdraw control behaved as a toggle and navigated back to the overview when selected again.
- **Failure Trace** A user clicking the already-selected tab saw the form disappear, which reads as a failed or cancelled action rather than a no-op.
- **Remediation** Keep active funding controls selected on repeated clicks and provide a separate, explicit Overview action. Cover repeated selection in Chromium E2E and the UI agent.

### [BUG-034] [MEDIUM]

- **Layer** Frontend / curator access
- **Location** `src/app/admin/page.tsx`
- **Root Cause** The admin page rendered “Curator wallet required” from the default empty config before `/api/config` had resolved.
- **Failure Trace** On a slow configuration request, the actual curator saw a false access-denied state and a connect button before the app knew who the curator was.
- **Remediation** Render a checking state while configuration is pending, distinguish an unavailable configuration from a wrong wallet, and only show the connect action after a curator address is known. Add a delayed-response browser regression.

### [BUG-035] [LOW]

- **Layer** Backend / runtime wake-up
- **Location** `src/app/api/wake/route.ts`
- **Root Cause** A duplicate worker wake inside the rate window returned HTTP 429 even though the caller treats wakes as best-effort and never needs a retry signal.
- **Failure Trace** Rapid successful customer actions produced a browser console error and noisy failed-resource telemetry despite the worker already being scheduled.
- **Remediation** Return an accepted `202` no-op with `scheduled: true` for a duplicate wake and add a route-level regression for the repeated request.

### [BUG-036] [HIGH]

- **Layer** Backend / publication
- **Location** `src/app/api/markets/route.ts`, `src/server/confirmation-limiter.ts`
- **Root Cause** An unauthenticated caller could ask the app to perform an unbounded number of Stellar confirmation reads. The route had no global in-flight or rolling-window budget.
- **Failure Trace** Parallel confirmation requests could exhaust the app's RPC capacity and make legitimate publication, portfolio, and market reads unreliable.
- **Remediation** Add a global confirmation limiter with an eight-request in-flight ceiling, a 120-request/minute global budget, a per-key budget, safe `429` responses with `Retry-After`, and reservation release on every exit path. Cover the in-flight race in the API agent.

### [BUG-037] [HIGH]

- **Layer** Backend / worker wake
- **Location** `src/server/wake-limiter.ts`, `src/app/api/wake/route.ts`
- **Root Cause** Concurrent wake requests checked the global budget before any of them reserved or recorded a dispatch, so parallel spoofed forwarding headers could all pass the limit.
- **Failure Trace** A burst of requests could dispatch more than the configured eight GitHub events per minute, exhausting Actions and hiding retry behavior.
- **Remediation** Reserve capacity synchronously at claim time, record the dispatch before awaiting GitHub, release only invalid-body reservations, enforce a bounded key cache, and add parallel-burst regressions plus API-agent probes.

### [BUG-038] [HIGH]

- **Layer** Backend / curator staging
- **Location** `src/app/api/markets/route.ts`, `src/app/admin/page.tsx`
- **Root Cause** The `staged: true` intent accepted an unsigned publication body and could grow the terms journal before any curator approval had been verified.
- **Failure Trace** An unauthenticated caller could write staged terms without controlling the configured curator, bypassing the publication approval boundary.
- **Remediation** Require a signed curator envelope for staging, reject unsigned staging with `400`, keep staging idempotent, and add unit plus API-agent regressions proving the journal does not grow.

### [BUG-039] [MEDIUM]

- **Layer** Backend / upstream feeds
- **Location** `src/lib/kalshi.ts`, `src/lib/gamma.ts`, `src/app/api/imports/route.ts`
- **Root Cause** Kalshi requests had no coalescing, cache, request spacing, or cooldown equivalent to the Polymarket feed, and malformed or oversized upstream payloads could surface as generic client errors.
- **Failure Trace** Rapid listing/import requests could hammer Kalshi, duplicate work, or turn an upstream outage into a misleading `400` instead of a temporary `502`.
- **Remediation** Add bounded caching, in-flight coalescing, request spacing, Retry-After cooldowns, safe payload limits, and map upstream `5xx` failures through `SourceUnavailable` to `502`. Add feed-level and route-level regressions.

### [BUG-040] [MEDIUM]

- **Layer** Backend / withdrawals
- **Location** `src/app/api/withdrawals/route.ts`
- **Root Cause** Owner validation accepted only Ed25519 account IDs even though passkey owners are contract addresses, and journal construction happened outside the guarded error path.
- **Failure Trace** A passkey user could successfully withdraw but could not read their withdrawal history. A journal open failure could escape as an unstructured error.
- **Remediation** Accept both valid Stellar accounts and smart-account contracts, scope history to the exact owner, open and close the journal inside the guarded path, map deployment/open failures to safe `503` responses, and cover both owner types.

### [BUG-041] [HIGH]

- **Layer** Protocol / CCTP worker
- **Location** `src/lib/cashout.ts`, `contracts/stellar/src/cctp.rs`, `src/server/worker.ts`
- **Root Cause** Cross-chain withdrawals accepted amounts as small as ten stroops, and the worker re-read the full withdrawal table for every row it reconciled.
- **Failure Trace** An attacker could create many economically meaningless burns and force quadratic journal work, consuming relayer capacity without meaningful funds at risk.
- **Remediation** Enforce a **1 USDC** cross-chain floor in both the quote and Soroban contract, keep native Stellar withdrawals unrestricted, precompute nonce/domain state once per worker pass, and add contract, quote, and single-read regressions.

### [BUG-042] [HIGH]

- **Layer** Security / evidence URLs
- **Location** `src/lib/url-safety.ts`, `src/lib/terms.ts`, `contracts/genlayer/market_resolution.py`
- **Root Cause** Official-market URL validation rejected `localhost` but accepted literal loopback/private/link-local IPv4 forms, IPv6 literals, `.internal`/`.home.arpa` hosts, and wildcard-DNS rebinding services such as `sslip.io` and `nip.io`.
- **Failure Trace** A curator could bind a market to an internal metadata endpoint or a DNS name that resolves to one, creating a server-side request forgery path during review.
- **Remediation** Reject all IPv4 literals, malformed/encoded hosts, blocked local suffixes, and known rebinding suffixes in both TypeScript and GenLayer; add matching malicious-host regressions and document that an arbitrary public DNS name remains subject to the runtime's network sandbox.

### [BUG-043] [LOW]

- **Layer** Backend / imports
- **Location** `src/app/api/imports/route.ts`
- **Root Cause** The route's generic error branch returned `400` for every non-throttle failure, including temporary upstream outages.
- **Failure Trace** A Polymarket or Kalshi `5xx` looked like a bad customer request, encouraging edits to valid input instead of a retry.
- **Remediation** Classify upstream `5xx` responses as `SourceUnavailable`, return a safe `502`, keep malformed customer input at `400`, and add route regressions for both providers.

### [BUG-044] [LOW]

- **Layer** Frontend / documentation
- **Location** `src/app/admin/page.tsx`, `README.md`
- **Root Cause** Copy implied that passkey transactions could resume curator publication, while server verification intentionally requires an Ed25519 curator signature and the public config only exposes a valid Ed25519 curator.
- **Failure Trace** A passkey user could expect a market-creation path that the security model does not support.
- **Remediation** Clarify that passkeys cover trading, deposits, and withdrawals while curator publication requires an Ed25519 Stellar wallet; replace the misleading pending copy.

### [BUG-045] [LOW]

- **Layer** Frontend / landing input
- **Location** `src/app/landing.tsx`, `tests/e2e/landing.spec.ts`
- **Root Cause** The keyboard listener was installed by a passive effect after the pause control had already painted. A very early Space press could arrive before the listener existed, which made the browser test intermittently lose the first pause.
- **Failure Trace** The control remained “Auto-diving” after the first Space press, then later key handling worked normally.
- **Remediation** Mark the canvas as input-ready only after wheel, pointer, and keyboard listeners are attached, and wait for that state before sending the initial key in Chromium E2E. This removes the first-input race without changing pause semantics.

### [BUG-046] [HIGH]

- **Layer** Protocol / no-server journal
- **Location** `src/app/api/markets/route.ts`, `src/server/wake.ts`, `src/server/worker.ts`, `.github/workflows/worker.yml`
- **Root Cause** The app and Actions worker can use different SQLite journals. Staging and confirmation wrote terms only to the app journal, while the worker needs those terms to construct a GenLayer review.
- **Failure Trace** A market could be confirmed on Stellar yet remain permanently unresolved because the worker journal had the creation event but not the canonical rules.
- **Remediation** Relay canonical, hash-bound terms with a `market-terms` repository dispatch from staging and confirmation; persist both values in the worker before scanning; reject a half-provided pair; keep replay idempotent without another RPC read or journal write; and add unit plus API-agent probes for canonical payloads and replay delivery.

### [BUG-047] [MEDIUM]

- **Layer** Backend / worker wake
- **Location** `src/app/api/wake/route.ts`
- **Root Cause** The route consumed its global dispatch budget before GitHub accepted the dispatch and returned the raw `github-NNN` failure reason.
- **Failure Trace** A GitHub outage burned every wake slot while producing no work, and callers could observe provider status details.
- **Remediation** Keep the pre-network reservation, but release it on failure and record the dispatch only after a successful GitHub response. Return a generic `dispatch-unavailable` reason; add serial, parallel, and upstream-failure regressions.

### [BUG-048] [MEDIUM]

- **Layer** Security / Telegram bot
- **Location** `scripts/telegram-bot.ts`, `.env.example`, `README.md`
- **Root Cause** A blank `TELEGRAM_ALLOWED_CHAT_IDS` allowed every chat, so an unconfigured or accidentally cleared allowlist exposed the bot publicly.
- **Failure Trace** Any Telegram user could query markets, portfolios, and review state or request worker wakes.
- **Remediation** Make the blank allowlist deny every chat, update the setup copy, and change the authorization regression to require an explicit numeric allowlist.

### [BUG-049] [LOW]

- **Layer** Observability / worker logs
- **Location** `src/server/worker.ts`
- **Root Cause** Log redaction removed URLs and very long transaction blobs but not Stellar `S…` secret seeds or 64-hex hashes.
- **Failure Trace** A relayer or signing error could copy sensitive key material or a transaction hash into persisted worker output.
- **Remediation** Redact Stellar secret seeds and any 64-plus-hex value before truncation; add a regression with a real key shape and hash.

### [BUG-050] [LOW]

- **Layer** Worker / CCTP backlog
- **Location** `src/server/worker.ts`
- **Root Cause** One Actions pass reconciled every outstanding withdrawal, so a large backlog could consume the workflow timeout before market settlement ran.
- **Failure Trace** Attackers could crowd out time-sensitive market reviews by creating many valid dust-cleared withdrawals.
- **Remediation** Process at most 32 withdrawals per tick while still precomputing nonce/domain serialization across the full backlog; add a 40-withdrawal regression.

### [BUG-051] [MEDIUM]

- **Layer** Frontend / curator recovery
- **Location** `src/app/admin/page.tsx`
- **Root Cause** A confirmed market whose final terms relay failed showed a warning but discarded the retry context, so the curator had no in-page way to send the terms after fixing GitHub configuration.
- **Failure Trace** The market existed on Stellar but the worker could not review it; the only recovery was to construct the confirmation request manually.
- **Remediation** Retain the confirmed transaction hash and terms, render a **Retry worker relay** action, reuse the idempotent confirmation endpoint, and clear the warning only after the worker acknowledges terms. Add an interactive agent journey that fails one confirmation relay and retries it without duplicating the market.

## Phase 4 - Verification

The remediated tree passes the available local checks:

- `npm run typecheck`
- `npm test` - 108 TypeScript tests
- `npm run test:e2e` - 20 Chromium flows
- `npm run ui-agent` - 8 scenarios, 37 UI steps, 0 findings
- `npm run backend-agent` - 65 API probes, 0 failed, 0 findings
- `npm run build`
- `npm audit --omit=dev` - 0 vulnerabilities
- `cargo test --locked` - 26 vault tests
- `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings`
- `python3 -B -m unittest discover -s contracts/genlayer/tests` - 29 resolver tests

New coverage exercises signed-only staging, canonical terms relay, confirmed replay without another RPC read or write, worker ingestion of relayed terms, failed wake budget release, confirmation in-flight limits, wake reservation races, owner-scoped passkey withdrawals, Kalshi throttling, upstream `5xx` mapping, private/rebinding evidence hosts, CCTP dust rejection and per-tick backlog caps, one-read worker passes, repeated AMM buys and sells with both outcome liabilities fully backed, losing-side claims, empty and one-sided pools, terminal GenLayer failure, deadline refunds, Telegram deny-by-default authorization, wake dispatch, an in-place retry after a failed worker relay, the persistent watchlist, keyboard pause/steering, wheel steering without page scroll, reduced-motion movement, the small-screen landing layout, the glass market index shatter/reassemble flow, settled payout collection, and a delivered CCTP withdrawal. The interactive UI agent also checks the delayed curator configuration state, active funding controls, accessibility names, console/page errors, failed requests, and horizontal overflow. The API agent runs isolated HTTP abuse and concurrency probes against a temporary journal and fixture upstreams. The market index is DOM/CSS rather than a WebGL dependency, so it remains usable in the static fallback and reduced-motion mode. The build warning for `smart-account-kit`'s optional Stellar Wallets Kit peer is scoped out in `next.config.ts`; the adapter is not used by the passkey path.

The funded live path remains outside local verification: a GenLayer decision followed by Stellar settlement and CCTP delivery on both destination chains still needs a deployed resolver, a funded GenLayer signer, test USDC, destination gas, and a running Actions workflow with repository secrets. The existing Testnet vault predates the audited date cap, so applying that change requires a revised Wasm deployment and a separate journal, as documented in the README.

## Phase 5 - Production deployment verification

The production handover pass added and verified the following:

- **Vercel 404 fixed.** The project had been created without a framework preset. It now uses the Next.js preset, Node.js 22.x, an unprotected production alias, and a successful production build served from `https://verdict-markets.vercel.app`.
- **Shared persistence completed.** Vercel functions and the Actions worker now use the same transactional Postgres journal. SQLite remains the local/test adapter only. The live Neon path passed every transactional smoke-test branch, including replay, conflict rejection, progress locking, history, and worker-lease contention.
- **Postgres pool startup fixed.** The adapter no longer sends `search_path` as a connection startup parameter; it applies the schema after each pooled connection is established and retries bounded transient connection failures.
- **CORS tightened.** API responses are cross-origin-readable only for the configured `APP_ORIGIN`, with `Vary: Origin`. The backend agent's default-deny assertion remains enforced when no origin is configured.
- **CI expression fixed.** The optional Postgres smoke step no longer references a secret inside an `if` expression; it conditionally runs from the secret-backed environment instead.
- **Telegram schedule guarded.** A missing bot token produces a successful no-op instead of a red scheduled workflow.
- **Live probes passed.** Production `/`, `/api/config`, `/api/markets`, owner-scoped withdrawals, invalid-owner handling, import validation, CCTP fee lookup, preflight, method limits, and oversized/malformed wake handling returned their expected status codes.
- **Adversarial agents rerun.** The backend agent passed 65/65 probes with zero findings; the UI agent passed 8 scenarios and 37 interaction steps with zero findings.

## Phase 6 - Resolution, settlement, and catalog-retention audit

The continuation pass focused on the close → GenLayer review → Stellar settlement → payout path and on keeping previously polled markets visible.

### Issues found and fixed

- **[BUG-052] Single-pass worker could not meet the five-minute close target.** Each Actions wake ran one tick and exited, so a GenLayer review that needed admission polling, finalization, and a Stellar settlement receipt required multiple dispatches. Added `settleWindow()` (`--settle`) that keeps one runner alive through the full lifecycle with 3-second active polling, and `watchWindow()` (`--watch`) that sleeps without holding the lease until the next `resolves_at + 3s` close and settles it in the same runner.
- **[BUG-053] Outbound CCTP backlog could run before market settlement.** Ticks now reconcile all due market settlements before touching the withdrawal queue, so bridge work cannot starve a closing market.
- **[BUG-054] PENDING source checks retried too slowly and indiscriminately.** PENDING is still not final, but the first three retries now happen at 30 s, then 60 s, 120 s, 240 s, and 300 s. Each retry uses a fresh attempt ID and clears the previous attempt, allowing settlement within the SLA once the source publishes.
- **[BUG-055] No exact close-time wake from the app.** Added `planCloseWake()` and `useMarketCloseWake()`, invoked by the market board and market detail views. They fire a wake at `max(resolves_at, closes_at) + 3s`, repeat at most once a minute while a due market is unresolved, and ignore settled/outcome/terminal markets.
- **[BUG-056] Watcher busy-loop when a retry landed beyond the settle sub-budget.** `watchWindow()` now sleeps to `nextRetryAt` and tracks the pending retry instead of immediately re-entering settlement. Covered by a regression test.
- **[BUG-057] Lease contention failed a fresh runner after watcher preemption.** `tick({ requireScan: true })` threw on a held 60-second lease, so a dispatch immediately after a cancelled watcher could fail. `--settle` and `--watch` now retry lease acquisition and preserve the initial scan requirement until the first successful scan; `watchWindow()` no longer clears its first-tick scan flag on an error.
- **[BUG-058] Clock-boundary GenLayer execution reverts became terminal UNDETERMINED.** A finalized `FINISHED_WITH_ERROR` transaction wrote no contract state, yet was treated like a GenLayer undetermined decision. The client now distinguishes `reverted` from terminal `failed`; the worker retries an execution revert after 10 s up to five times while the resolution window is open, then becomes terminal `UNDETERMINED`. A canceled, non-accepted, or otherwise finalized failed review remains terminal immediately.
- **[BUG-059] Wake dispatches could cancel an active settlement runner.** The workflow used one concurrency group with `cancel-in-progress: true`, so a minute-by-minute close wake could kill an in-flight GenLayer review or Stellar settlement. Scheduled watchers now use `verdict-worker-watch` (replace sleeping watchers) while wake/push resolves use `verdict-worker-settle` with queueing, never preempting active work.

### Production catalog retention

Direct Postgres inspection and cache-busted live reads confirmed that hourly Polymarket syncs append without clearing:

- 24 markets persisted and remained listed across syncs (IDs 1–23 remained while market #24 was appended).
- The next hourly sync appended market #25 while retaining IDs 1–24; the live `/api/markets` response returned 25 open markets with `x-verdict-catalog: live`.
- 24 metadata rows and 91 YES/NO price snapshots were retained.
- Latest verified sync timestamp: `2026-12-17T21:14:15Z`.
- `/api/markets` returned `x-verdict-catalog: live` with the retained roster.

### Verification (Phase 6)

- `npm run typecheck` — clean
- `npm test` — **163 passing, 0 failing**
- `npm run test:e2e` — **22 passing**
- `npm run ui-agent` — **8 scenarios, 37 steps, 0 failed, 0 findings**
- `npm run backend-agent` — **65 probes, 0 failed, 0 findings**
- `npm run build` — clean
- `npm audit --omit=dev` — 0 vulnerabilities
- `cargo test --locked` — **29 passed**
- `cargo fmt --check` / `cargo clippy --all-targets -- -D warnings` — clean
- `python3 -B -m unittest discover -s contracts/genlayer/tests` — **29 passed**

### Remaining external limits

- A hard five-minute guarantee without an open browser and with delayed GitHub cron requires an always-on scheduler; the worker does not pretend cron is real-time.
- `PENDING` is never fabricated into an outcome. If the external source has not finalized, settlement waits for finality or refunds at `resolve_by`.
- `settle_market` makes payouts immediately claimable through `claim` / `claim_for`; it does not push USDC into every wallet in a loop.
