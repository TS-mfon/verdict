# Verdict

### The prediction market that settles itself.

**Verdict is a self-settling prediction market on Stellar: one USDC vault, a unique deposit address for every trader, GenLayer-reviewed outcomes, instant on-chain payouts, and CCTP withdrawals to other chains.**

[Live app](https://verdict-markets.vercel.app) · [API health](https://verdict-markets.vercel.app/api/health) · [GitHub](https://github.com/TS-mfon/verdict) · [Telegram bot](https://t.me/verdictmarketbot)

> **Stage:** Testnet beta, open source, pre-revenue. Test funds have no cash value. Contracts, passkeys, and the relayer have not completed an independent security audit.

---

## The pitch in 30 seconds

Prediction markets are becoming a mainstream way to price events, but most products still feel like crypto infrastructure with a trading UI bolted on. Users bridge assets, manage seed phrases, wait for manual resolution, and chase payouts across disconnected systems.

Verdict compresses that entire lifecycle into one product:

1. A trader connects a Stellar wallet, signs up with email, or creates a passkey account with no seed phrase.
2. They receive a personal `W…` muxed deposit address tied to one shared vault. Email users finish with a passkey smart account and sponsored Stellar fees.
3. They buy YES or NO on AMM or pooled markets.
4. When betting closes, **GenLayer reads the published source against canonical, hashed market terms and produces a finalized verdict**.
5. **Stellar writes that verdict on-chain and releases winning balances immediately.**
6. Winners withdraw on Stellar or use **Circle CCTP** to move USDC to Base or Arbitrum.
7. The same markets can be browsed, traded, and claimed from **Telegram** through a scoped operator grant.

The long-term thesis is simple: **the winning prediction market will not be the one with the most complicated trading engine. It will be the one that makes resolution and payout feel automatic.**

---

## The problem

### 1. Prediction markets still have a trust and settlement gap

Users are asked to believe that a market will resolve correctly, quickly, and fairly. In practice, resolution is often opaque, disputed, delayed, or dependent on a manual operator. Even when the outcome is obvious, payouts can sit behind a queue.

For a market to become a real business, **resolution has to feel like a utility, not a customer-support ticket.**

### 2. Crypto onboarding is still hostile

The target user does not want to:

- manage a seed phrase,
- bridge USDC before they can place a trade,
- understand why their funds are in three different contracts,
- wait for a manual withdrawal,
- or leave the app they already use to check a market.

Every extra step reduces activation and retention.

### 3. Stellar has the payment rails, but not a consumer-grade prediction venue

Stellar has fast, low-cost USDC, Circle CCTP, Soroban smart contracts, and passkey smart-account infrastructure. What it lacks is a clear consumer product that turns those rails into a complete event-market experience: discovery, pricing, trading, autonomous review, settlement, payouts, and cross-chain exit.

### 4. Market creators and communities have no easy way to launch a market

Communities, media brands, and wallets want event markets around their audiences, but they do not want to become market operators, oracle committees, or payout desks. They need infrastructure that lets them publish rules and let the protocol handle the rest.

---

## The solution

**Verdict is a settlement-first prediction market.**

Instead of treating resolution as an afterthought, Verdict makes the settlement path part of the product architecture:

| User pain | Verdict primitive |
| --- | --- |
| Funds scattered across chains and contracts | One Stellar USDC vault with a deterministic `W…` muxed deposit address per trader |
| Opaque resolution | GenLayer reviews the published source against canonical, hashed market terms |
| Winners wait for an operator | Stellar writes the verified verdict and opens claims immediately |
| Withdrawals trapped on Stellar | Circle CCTP sends native USDC to Base Sepolia or Arbitrum Sepolia |
| Seed phrases and fee friction | Passkey smart accounts with sponsored transactions |
| No always-on server | Vercel serverless API + GitHub Actions workers + repository-dispatch wake-ups |
| Trading requires a separate app | Telegram command center with scoped delegated trading and a passkey Mini App for withdrawals |
| Markets disappear after a refresh | Hourly Polymarket catalog sync that appends new markets and preserves old ones |

**Core invariant:** publish the rules first, let the source decide, and make settlement replay-safe.

---

## Why now

Three shifts make this the right moment:

1. **Prediction markets are becoming a mainstream category.** Polymarket and Kalshi have shown that event markets can attract real attention and real trading activity. The category is no longer an experiment.
2. **Stablecoin payment rails are maturing.** USDC on Stellar, Circle CCTP, and low-cost Soroban execution make dollar-denominated event markets practical without a heavy chain abstraction.
3. **AI-native verification is becoming usable on-chain.** GenLayer gives us a way to evaluate published evidence and return a structured verdict, while Stellar provides deterministic financial enforcement and finality.

The product is not “a prediction market with an AI chatbot.” It is a **prediction market whose resolution layer is designed to be autonomous, auditable, and fast enough to feel instant.**

---

## How Verdict works

### Architecture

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
    API --> Wake[worker-wake repository dispatch]
    API --> Terms[market-terms repository dispatch]
    API --> TG[telegram-wake repository dispatch]
    Wake --> Worker
    Terms --> Worker
    TG --> Telegram
```

### The trader journey

1. **Connect or create an account.** Use Freighter/Varial, sign up with email, or create a passkey smart account. Both the email and passkey paths avoid seed phrases; email users finish by creating a passkey smart account.
2. **Get a personal deposit address.** `register(owner)` creates a vault account ID and returns a muxed contract address `W…` that belongs to the shared vault. Email users receive this address immediately after their passkey is registered.
3. **Deposit USDC.** The payer sends USDC to the muxed address; the vault credits the owner's internal balance. The deposit is not a separate custody contract per user.
4. **Browse and price markets.** Markets are imported from Polymarket or created by the curator. AMM markets show indicative YES/NO share prices; pooled markets show stake share.
5. **Trade.** Buy YES or NO with a quoted minimum share amount, or sell existing shares. The ticket shows cost, estimated shares, protected minimum, and potential payout before confirmation.
6. **Wait for the close.** Betting closes at `closes_at`. The UI and worker schedule a wake at the resolution boundary.
7. **GenLayer reviews.** The worker sends canonical terms, terms hash, market key, and attempt ID to the GenLayer resolver. GenLayer returns a finalized `YES`, `NO`, `VOID`, `PENDING`, or terminal failure with an evidence hash.
8. **Stellar settles.** The worker verifies the final GenLayer receipt and submits `settle_market(...)` to Stellar before `resolve_by`. The contract rejects replay, writes the outcome, and emits `mkt_set`.
9. **Winners claim.** `claim` or `claim_for` credits the owner's vault balance immediately. Payouts are pull-based so settlement cost does not grow with holder count.
10. **Withdraw anywhere.** Withdraw to Stellar with `withdraw_stellar`, or burn through Circle CCTP and let the worker deliver native USDC on Base or Arbitrum.

### Resolution and settlement sequence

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

### The five-minute settlement target

The operational goal is to review, close, settle, and make payouts claimable within **five minutes of a market's review boundary** when the published source is already final.

How the system pursues that:

- A confirmed customer action or a due market dispatches a GitHub Actions wake.
- The worker runs a bounded `--settle` window and keeps polling GenLayer through admission, consensus, and finalization instead of exiting after one tick.
- A scheduled `--watch` runner sleeps without holding the journal lease until the next `resolves_at + 3s` close, then settles it in the same runner.
- Open market pages schedule an exact close timer and dispatch a wake at the boundary.
- PENDING source checks retry at 30 s, 60 s, 120 s, 240 s, and 300 s.
- A finalized GenLayer execution revert at the clock boundary is retried after 10 s instead of being treated as a terminal decision.
- Market settlement is prioritized ahead of the CCTP withdrawal queue.

**Honest limit:** GitHub Actions cron is best-effort, and no worker can settle before the source publishes a final result. A hard real-time guarantee requires an always-on scheduler; the current architecture minimizes latency and is designed to fail safely rather than invent an outcome.

---

## Product

### 1. Market discovery and trading

- Polymarket-style landing at `/`: sticky header with **Connect wallet**, `/`-focusing search, category rail with live counts, featured market with interactive one-week probability chart, Hot Topics, and a responsive market grid.
- Clicking a market card or YES/NO button opens the auth modal with the chosen market and side carried through; after sign-in the trader is taken straight to that market.
- Email signup/sign-in (Neon Auth password or OTP) joins Stellar wallet and passkey onboarding in the same modal. Email users get a permanent `W…` deposit address on the shared vault and sponsored Stellar fees.
- Search, category filters, sorting, watchlist, and deep links.
- Polymarket-style categories with counts, source artwork, 24-hour volume, and liquidity.
- AMM and pooled market types.
- Source-linked probability charts with `1H / 1D / 1W / ALL` ranges.
- A trade ticket with exact cost, estimated shares, protected minimum, and payout-if-correct.
- Market pages that keep rules, source, timing, on-chain commitment, position, and review receipts together.
- Market cards that animate green on sharp YES moves and shake red on sell-offs, with reduced-motion support.

### 2. Positions, P&L, and activity

- `/positions` is a live book of glossy position cards: market artwork, current quote, shares, mark value, entry cost, P&L, return, status, and sparkline.
- Portfolio P&L chart for marked value over time.
- Cost basis and P&L are rebuilt from a server-backed ledger of verified Stellar trade receipts (`/api/portfolio`), so portfolio analytics follow a wallet across devices instead of living in browser storage.
- `/activity` separates the verified trade ledger from CCTP withdrawal tracking, with trade receipts and burn / destination-mint receipts.

### 3. Portfolio and funding

- Vault balance and wallet USDC are shown separately so users understand where funds live.
- Add funds, payment links, and one-click test-wallet onboarding.
- Withdraw to Stellar or to Base Sepolia / Arbitrum Sepolia through CCTP.
- Payment links validate that a `W…` address belongs to the configured vault.

### 4. Profile and settings

- Public trader profile with username, display name, bio, and avatar under 1 MB.
- Telegram linking and operator-grant controls.
- Suggested markets to enter.

### 5. Admin dashboard

- Open, reviewing, settled, and exception counts.
- Market list with source and review status.
- One-click **Sync Polymarket now** and **Run settlement** controls.
- Market creation with staged canonical terms before wallet approval and resumable relay after a failed confirmation.

### 6. Telegram command center

The live bot is [@verdictmarketbot](https://t.me/verdictmarketbot). Commands:

- `/start`, `/help`
- `/markets`
- `/market [id]` — returns tappable market selection buttons
- `/portfolio`
- `/profile`
- `/review [id]`
- `/withdraw` — opens the passkey withdrawal Mini App for smart accounts (or guides G-wallet owners to the web portfolio)
- `/link [code]`

Telegram does not ask for a seed phrase and has no user-facing `/wake` command. Messages are written to a durable Postgres outbox; the webhook replies immediately and wakes the GitHub Actions drain job as a fallback. A trader can grant a scoped operator permission for `stake_for`, `buy_for`, `sell_for`, and `claim_for`, with per-trade, rolling 24-hour, and expiry limits. The operator cannot withdraw, settle, change signers, or claim LP funds.

The Telegram Mini App (`/tg/withdraw`) is the owner-authorized withdrawal path. It verifies the signed Telegram `initData` server-side against the bot token (HMAC check, 600-second freshness, private chat only), resolves the linked Verdict owner, and unlocks the passkey smart account on the user's device. The shared withdrawal form supports Stellar destinations and CCTP destinations to Base Sepolia or Arbitrum Sepolia. The passkey signs every withdrawal; the bot's delegated operator has no withdrawal authority. G-wallet owners are sent to the web portfolio because their withdrawal requires a wallet extension.

### 7. Passkey smart accounts

- Passkey sign-up with a smart account.
- Email signup/sign-in that upgrades into a passkey smart account with no seed phrase.
- Sponsored transactions through the configured relayer.
- No seed phrase required for the passkey path.
- Telegram Mini App signing: one-tap passkey approval for withdrawals from the linked smart account, with a clear unlock gate and retry states.
- Owner-only authority: the Mini App rejects a passkey that resolves to a different contract than the account linked to the Telegram chat; the bot operator cannot withdraw.
- Enabled in production config, but still needs a hosted acceptance test inside real Telegram clients on desktop and mobile, plus independent review before custody use.

### 8. Hourly Polymarket catalog sync

- GitHub Actions runs every hour at minute 17.
- Reads live, open binary markets from Polymarket Gamma.
- Creates a Stellar AMM market for each unseen source event through the curator.
- Refreshes mutable display metadata and price snapshots without rewriting the committed question or rules.
- **Never deletes earlier markets when a new batch arrives.** The production catalog currently holds **43 indexed markets (41 open: 38 AMM, 3 pooled; 2 settled)**, and retention across hourly syncs is covered by regression tests and live Postgres checks.

---

## Why Stellar + GenLayer

### Why Stellar

- **USDC-native settlement.** Dollar-denominated markets need a stable unit of account.
- **Low fees and fast finality.** Market settlement and claims should not cost more than the position.
- **Soroban smart contracts.** The vault enforces balances, operator limits, AMM accounting, settlement replay protection, and CCTP burns on-chain.
- **Protocol 30 muxed contract addresses.** One vault can issue a distinct `W…` deposit address for every trader without deploying a contract per user.
- **Circle CCTP.** Users can exit to Base or Arbitrum without a bespoke bridge.
- **Passkey smart accounts.** The ecosystem already has the verifier and relayer primitives needed for seedless onboarding.

### Why GenLayer

Prediction markets need a reviewer that can read natural-language rules and published evidence, then return a structured verdict. GenLayer provides:

- semantic review of the published source against the market's canonical terms,
- finalized, verifiable decisions with evidence hashes,
- a clean separation between **semantic judgment** (GenLayer) and **financial enforcement** (Stellar).

The Stellar contract does not trust a vague “AI says yes.” It accepts only a finalized GenLayer receipt bound to the exact market key, terms hash, attempt ID, and evidence hash. If the source is not final, GenLayer returns `PENDING`; if the review fails terminally, the market becomes `UNDETERMINED` and follows the published refund deadline. No outcome is invented.

StudioNext sponsors execution, but the client still sends a non-zero fee envelope because StudioNext enforces `FeeValueMustBeNonZero`. The resolver includes the required v0.4 runner header.

---

## Business model

Verdict is currently a **testnet beta with no protocol fee and no revenue**. The business model below is a set of hypotheses to validate, not a claim of current income.

### Potential revenue lines

1. **Trading take rate.** A small fee on AMM trades or spread capture, priced low enough to compete with centralized venues but high enough to fund review and settlement.
2. **Market creation and curation.** Paid market launches for media brands, wallets, communities, and event organizers that want a white-glove market and resolution pipeline.
3. **API and data access.** Market catalog, price history, resolution evidence, and settlement status for wallets, aggregators, and research tools.
4. **White-label deployments.** A version of the vault + review + settlement stack for ecosystems and communities that want their own branded event markets.
5. **Sponsored markets and ecosystem programs.** Partners fund liquidity or seed markets around launches, elections, sports, and community events.

### Why the model can work

- The expensive trust layer is shared across markets: one settlement worker, one review pipeline, one vault.
- Stellar transaction costs are negligible relative to the value of a resolved market.
- The same infrastructure serves web, passkeys, and Telegram distribution.
- Market creation can be automated from existing sources, reducing the marginal cost of launching new markets.

### Unit economics to validate

- Average review and settlement cost per market.
- Liquidity needed per AMM market to produce a usable price.
- Conversion from viewer → funded trader → repeat trader.
- Take rate required to cover review, liquidity incentives, and operations.
- Retention difference between web and Telegram users.

---

## Market opportunity

### Who we serve

1. **Crypto-native event traders** who want fast markets and self-custody without seed-phrase friction.
2. **Stellar and USDC holders** who already hold dollars on-chain and want a native yield/event-market product.
3. **Telegram communities** that discuss outcomes every day but have no native way to trade them.
4. **Creators, media brands, and wallets** that want curated event markets for their audiences.
5. **Data and oracle partners** that want their published sources to become resolvable markets.

### Why the wedge is Stellar + Telegram

- Stellar gives Verdict a low-cost USDC rail and a clear ecosystem of wallets and payment apps.
- Telegram gives Verdict distribution where event discussion already happens.
- Passkey onboarding removes the first major conversion blocker: seed phrases.
- GenLayer resolution gives Verdict a story that is differentiated from “another order book on another chain.”

### Market validation plan

- Launch a curated set of live testnet markets with clear sources and short resolution windows.
- Measure wallet connection, first deposit, first trade, repeat trade, and Telegram activation.
- Run a curator/creator pilot with one or two communities.
- Test whether users prefer AMM pricing or pooled stake markets for different categories.
- Interview wallets, communities, and event-data providers before building paid integrations.

We are not claiming product-market fit yet. The current product is the evidence that the full loop can be built and operated.

---

## Competition and moat

### Competitive landscape

| Player | Strength | Where Verdict differs |
| --- | --- | --- |
| Polymarket | Brand, liquidity, broad market catalog | Verdict is Stellar-native, uses GenLayer for autonomous review, and supports Telegram + passkey distribution |
| Kalshi | Regulated event contracts and mainstream distribution | Verdict is crypto-native, permissionless infrastructure, and focused on programmable settlement |
| Other on-chain prediction markets | Trading primitives and token incentives | Verdict's differentiator is the full resolution → settlement → payout → cross-chain exit loop |

### What is defensible

The moat is not “a prediction market contract.” That can be copied. The defensible layer is the **integrated operating system for event markets**:

- canonical terms and hashing,
- GenLayer review and evidence binding,
- replay-safe Stellar settlement,
- scoped operator trading for chat distribution,
- muxed deposit addresses on one vault,
- passkey onboarding,
- CCTP exits,
- hourly catalog ingestion with retention,
- and a serverless worker/wake architecture that avoids running a permanent settlement server.

The more markets Verdict resolves and the more distribution partners it connects, the more valuable that operating history becomes. Liquidity and brand are not yet moats; they are execution targets.

---

## Traction and proof

Verdict is a **working testnet product**, not a slide deck. What currently runs:

- **43 indexed testnet markets** on the V2 vault (41 open: 38 AMM, 3 pooled), across economy, politics, culture, sports, crypto, tech, and world categories.
- **V2 vault deployed and verified** on Stellar Testnet at `CAO43G2CZNXZYRVNE2VBEYNAFX6GDTLNTTI32U5XFOQLOR6PHG65VXZU`.
- **Muxed deposit addresses** verified live: registration, deposit, and distinct per-user `W…` addresses.
- **Scoped operator trading** verified live: operator buy and sell, with withdrawal and privileged methods rejected by the contract.
- **GenLayer resolution** verified live on Polymarket market `3244610`, finalized `NO` with an evidence hash. That live review used the V1 vault; no V2 settlement has executed yet because all current V2 markets remain open.
- **Hourly Polymarket sync** running on GitHub Actions with catalog retention verified across polls.
- **Telegram bot** live at `@verdictmarketbot`, with webhook secret enforcement, durable outbox, and Actions drain.
- **Verification:** 186 unit/integration tests, 27 Chromium E2E tests (including the Telegram Mini App withdrawal states), 8 UI-agent scenarios / 37 steps with 0 findings, 65 backend/API probes, 29 Soroban tests, 29 GenLayer tests, clean production build, 0 production dependency audit vulnerabilities.

**Not yet proven:** real users, revenue, mainnet deployment, a completed live V2 settlement, a completed live CCTP withdrawal, or an independent security audit. Those are the next milestones.

---

## Go-to-market

### Phase 1 — Stellar ecosystem launch

- Launch the testnet beta to Stellar wallets, USDC holders, and ecosystem communities.
- Run curated, short-duration markets with transparent sources.
- Use passkey onboarding and Telegram as the lowest-friction entry points.
- Collect activation and retention data; publish the operating metrics.

### Phase 2 — Creator and community markets

- Recruit a small group of curators: media accounts, Telegram communities, and event-focused brands.
- Give them a market-creation flow, canonical terms, automatic review, and a shareable payment/market link.
- Charge for curated market launches or revenue-share once volume justifies it.

### Phase 3 — Distribution partnerships

- Integrate with wallets and payment apps that already hold USDC on Stellar.
- Offer white-label markets and an API for catalog, price history, and resolution evidence.
- Add inbound CCTP so users can arrive from Base and Arbitrum in one step.

### Phase 4 — Mainnet and regulated expansion

- Complete independent audit, incident-response runbook, and monitoring.
- Establish legal/compliance posture by jurisdiction before real-money markets.
- Expand liquidity and market-maker partnerships.

---

## Roadmap and milestones

| Milestone | Status | Exit evidence |
| --- | --- | --- |
| V2 vault with muxed deposit addresses | **Implemented** | Live Stellar Testnet deployment; registration and deposit transactions verified |
| AMM and pooled markets | **Implemented** | 43 indexed testnet markets (41 open); trading, selling, claims, and LP accounting covered by tests |
| GenLayer resolver + automatic settlement worker | **Implemented and tested** | Finalized GenLayer review on V1; worker settlement loop and retry invariants covered by tests; live V2 settlement pending a closing market |
| Telegram command center + scoped operator | **Implemented** | Live bot, webhook, outbox, drain job, operator grant and revocation tests |
| Server-backed portfolio ledger | **Implemented** | Verified Stellar receipt indexing, idempotent persistence, cross-device cost basis, API + route tests |
| Outbound CCTP withdrawals | **Implemented and fixture-tested** | Burn, attestation, destination mint, nonce/receipt checks; live end-to-end withdrawal pending |
| Passkey smart accounts + sponsored transactions + Mini App withdrawals | **Implemented/opt-in** | Production config enabled; session/unlock/fallback E2E tests; hosted Telegram client acceptance test pending |
| Hourly Polymarket catalog sync + retention | **Implemented** | 43 indexed markets; retention regression tests and live Postgres verification |
| Inbound CCTP deposits | **Planned** | EVM → Stellar one-step arrival flow |
| Independent security audit | **Planned** | Third-party review of vault, passkey flow, worker, and CCTP path |
| Mainnet readiness | **Planned** | Audit, monitoring, legal/compliance review, incident response |

### Milestone — Verified testnet release (next)

**Goal:** move Verdict from a working testnet preview to a fully verified, auditable release.

- [ ] Implement and verify inbound EVM → Stellar CCTP deposits; outbound Stellar → Base and Arbitrum withdrawals already exist.
- [ ] Complete and verify a live V2 settlement cycle: market close → GenLayer finality → `settle_market` → winner claim.
- [ ] Complete a live CCTP withdrawal: Stellar burn → Circle attestation → destination mint on Base Sepolia or Arbitrum Sepolia.
- [ ] Run hosted passkey acceptance tests on desktop and mobile.
- [ ] Complete an independent security audit/review of the vault, passkey flow, worker, and CCTP path.
- [ ] Complete production-readiness work: real USDC/mainnet deployment, monitoring, incident-response runbook, and legal/compliance review.

### Next 30 days

- Execute a complete live V2 market close → GenLayer review → Stellar settlement → claim cycle.
- Complete a live CCTP withdrawal from Stellar to Base Sepolia or Arbitrum Sepolia.
- Run hosted passkey acceptance tests on desktop and mobile.
- Record a 3–5 minute demo video.
- Publish a security self-assessment and begin an independent audit.

### Next 90 days

- Ship inbound CCTP deposits.
- Launch a curator/creator pilot with clear metrics.
- Run hosted passkey acceptance tests for the Telegram Mini App on desktop and mobile.
- Run structured user interviews and publish activation/retention findings.

---

## Risks and honest limitations

1. **Regulatory risk.** Prediction markets and event contracts can be regulated as gambling or derivatives in some jurisdictions. Mainnet expansion requires legal review before real-money use.
2. **Resolution source risk.** GenLayer can only resolve from what the published source says. If the source is late, ambiguous, or changes, the market must remain `PENDING` or follow the published void rule. No system can force a source to be final.
3. **Smart-contract risk.** The vault, passkey integration, and relayer have not completed an independent security audit. Do not use real funds.
4. **Settlement infrastructure risk.** GitHub Actions cron is best-effort. The five-minute target is an engineering SLO, not a guarantee under delayed schedules or source publication.
5. **Liquidity cold-start risk.** Seeded AMM markets are not the same as organic liquidity. Market quality and spreads need real trading data.
6. **CCTP dependency.** Cross-chain withdrawals depend on Circle attestation and a funded destination relayer. Inbound EVM → Stellar CCTP is not implemented yet.
7. **Passkey/custody risk.** Passkey smart accounts are enabled but need hosted acceptance testing and review before custody use.
8. **Competition risk.** Polymarket and Kalshi have brand, liquidity, and regulatory head starts. Verdict must win on settlement automation, distribution, and developer/creator usability rather than trying to out-spend them on liquidity.

---

## Hackathon feature mapping

| Prompt feature | Status |
| --- | --- |
| One contract, a million deposit addresses | **Implemented** — muxed contract addresses on the V2 vault |
| No seed phrase, no fees | **Implemented/opt-in** — email signup or passkey smart accounts + sponsored relayer; hosted acceptance test pending |
| A market Stellar doesn’t have yet | **Implemented** — prediction market with AMM/pooled markets and GenLayer resolution guards; not a Reflector/RedStone/Chainlink price oracle |
| Deposit from any chain via Circle CCTP | **Partial** — outbound Stellar → Base/Arbitrum withdrawals implemented; inbound EVM → Stellar is not implemented |
| Price guard (Reflector/RedStone/Chainlink median) | Not used |
| Paid API / x402 | Not used |
| Stellar Registry verified-source badge | Not used |
| Agent wallet limits, checkout CLI, agent payments dashboard, yield router, quantum-safe account, confidential token wallet, fleet upgrade, pay-per-token, cross-chain treasury agent | Not used |

---

## Try it as a judge

1. Open https://verdict-markets.vercel.app and try the discovery landing: search with `/`, switch categories, click a market card or YES/NO, and watch the auth modal carry the chosen market and side with it.
2. In the modal, connect a Stellar Testnet wallet, create a passkey, or sign up with email and finish with a passkey to receive your permanent `W…` deposit address.
3. Use the modal's **Add 50 test USDC** button (or `/portfolio?view=add` → **Get 50 test USDC**), then enter an amount and click **Add funds** to move it into the vault.
4. Browse `/markets` — search, filter by category, star a market, and open a market.
5. On a market page, buy YES or NO, review the quote, confirm, then test **Sell** and **Collect payout** on a settled market.
6. Visit `/positions` for the premium position card, P&L, and portfolio chart; visit `/activity` for trades and withdrawal receipts.
7. Visit `/settings` and `/profile` to set username, display name, avatar, and Telegram linking.
8. Visit `/admin` with the curator wallet to run **Sync Polymarket now**, create a market, and inspect settlement state.
9. Test `/portfolio?view=withdraw`: withdraw to a Stellar wallet or select Base/Arbitrum for CCTP.
10. Open https://t.me/verdictmarketbot and test `/start`, `/help`, `/markets`, `/market`, `/portfolio`, `/profile`, and `/link`.
11. Use only test funds. Verify receipts against the Stellar Expert links below.

---

## Deployments and on-chain evidence

### Live URLs

- App: https://verdict-markets.vercel.app
- Health: https://verdict-markets.vercel.app/api/health
- Config: https://verdict-markets.vercel.app/api/config
- Markets API: https://verdict-markets.vercel.app/api/markets
- GitHub: https://github.com/TS-mfon/verdict
- Telegram: https://t.me/verdictmarketbot

Production was last verified on 2026-12-29, returning **43 indexed markets (41 open: 38 AMM, 3 pooled)**. GitHub Actions `Verify`, `Verdict settlement worker`, `Polymarket catalog sync`, and `Production keepalive` are passing.

### Contracts and accounts

| Component | Network | Address / Identifier |
| --- | --- | --- |
| Active vault V2 | Stellar Testnet | `CAO43G2CZNXZYRVNE2VBEYNAFX6GDTLNTTI32U5XFOQLOR6PHG65VXZU` |
| Legacy vault V1 | Stellar Testnet | `CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M` |
| USDC SAC | Stellar Testnet | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| CCTP TokenMessengerMinter | Stellar Testnet | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| Curator | Stellar Testnet | `GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN` |
| Settlement relayer | Stellar Testnet | `GDSL47C2UQO6BSPGQG3UQNU2XM2WPL527XAGLCEVKFQTAKAE5BF76SXK` |
| Telegram operator | Stellar Testnet | `GDFTBTMPE3NH2PEOFBLHK3W4D7BODZKDCQD6HJJHVRH3IQDNOCYI7LNQ` |
| Test trader | Stellar Testnet | `GBJBIQKRGZUUFTUNA5LHQJTFFOKNE4PDH5ILGOAVIISJOWPK5V2BISGD` |
| GenLayer resolver | StudioNext, chain 61997 | `0x766DD406DD31E01CE03E3Be58F8bEDD198dA4c85` |
| GenLayer operator | StudioNext | `0xFf1670158f2c6A7C90a039004f85033973f6ca9d` |
| CCTP EVM relayer | Base Sepolia / Arbitrum Sepolia | `0x5947A1ebAfa05847afC1a5BB73192f041d371D61` |

Explorer links:

- V2 vault: https://stellar.expert/explorer/testnet/contract/CAO43G2CZNXZYRVNE2VBEYNAFX6GDTLNTTI32U5XFOQLOR6PHG65VXZU
- V1 vault: https://stellar.expert/explorer/testnet/contract/CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M
- USDC SAC: https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
- CCTP TokenMessengerMinter: https://stellar.expert/explorer/testnet/contract/CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP

### Verified Stellar Testnet transactions

Every hash below was verified as successful on Horizon.

| Flow | Transaction | Ledger |
| --- | --- | ---: |
| V1 WASM upload | [6eaceccf…](https://stellar.expert/explorer/testnet/tx/6eaceccf4c005ec829f8032e7c8c89bcf74d42f8297ae3c97abaf98c2ea0b614) | 6244470 |
| V1 vault deploy | [91b7ed5a…](https://stellar.expert/explorer/testnet/tx/91b7ed5a457280ca1f24796b91974e18a93d799e0b913efb66a7a013b221d7f1) | 6244472 |
| V1 account registration | [223845bc…](https://stellar.expert/explorer/testnet/tx/223845bcaf6e14a814b628bcffa0d2db6afaae5e8303c23ff32d465382dd8c92) | 6269789 |
| V1 muxed deposit | [e556b2d9…](https://stellar.expert/explorer/testnet/tx/e556b2d9c1456fc0ae73512e2384df6735c9867af26d34d6c3a1d7235f067dba) | 6269790 |
| V2 WASM upload | [25b7d242…](https://stellar.expert/explorer/testnet/tx/25b7d242c028f6b5e0f0fadda5081656f241b85c81a527338c3724543f7457f9) | 6292796 |
| V2 vault deploy | [61e4b93d…](https://stellar.expert/explorer/testnet/tx/61e4b93dedeb3f9654e46848380145c50fc85338e5211552ae7d457d51a768cb) | 6292797 |
| V2 first market creation | [7232a090…](https://stellar.expert/explorer/testnet/tx/7232a090682418600684bec1228eacb559723d0718ffc9fa7a4f83068ba38566) | 6292881 |
| Scoped operator YES buy | [89bc012a…](https://stellar.expert/explorer/testnet/tx/89bc012ae96a3a3579651045db084e7a3eb9ec2c7a7260590c460ce64b39b6d3) | 6293766 |
| Scoped operator sell | [630dd863…](https://stellar.expert/explorer/testnet/tx/630dd86383f8f3def5ab98942310353599e5c4915b5f3f5a98cea140cbaeb611) | 6293785 |
| V2 set operator grant | [0620923a…](https://stellar.expert/explorer/testnet/tx/0620923aa5bb9647bf506a862092b23b8268402d1d88f399ffe94123b74b4499) | 6325548 |
| V2 50 USDC deposit | [13fea438…](https://stellar.expert/explorer/testnet/tx/13fea4385dfc9be69a4137fee2e79ef35757b4ce95e0c56bd314c9eaa1b14ff8) | 6325582 |
| V2 buy market 35 | [0cb571f2…](https://stellar.expert/explorer/testnet/tx/0cb571f2b378a2d3fce2b6611d185f69ef3aad8a57c6cc6724fbb7154d10e1f2) | 6325647 |
| V2 buy market 8 | [86e2f6fa…](https://stellar.expert/explorer/testnet/tx/86e2f6faac3ff0ff5e33dfccbb5153b739d976452ddba24c1a90a9678cc27bd6) | 6325669 |
| V2 sell market 8 | [a007267d…](https://stellar.expert/explorer/testnet/tx/a007267d6ee4d7bc9f1302f7c6ff70b63391bd621e4028103a5883927e45fc23) | 6325706 |

### GenLayer evidence

- Resolver deployment submission: `0x514361b51297a5cbee377f45c1bc0a442e29a1a935294a2b95afe81c7d0478ee` — finalized and accepted.
- Live review submission: `0x09026e4b2f3aadd350aad5093b29506a353546ac1ee1aa630c28e193481f0ead` — finalized `NO`, evidence hash `6baa6d5987fb1e6c7ded829e83bd258a67b576b6aefd7d23bb14f53ae1ddd798`.
- Honest note: that live review targeted Polymarket market `3244610` and referenced the **V1** vault key `…:CDUX3…:1`. No V2 settlement has executed yet because all current V2 markets remain open.

### Observed testnet balances

These are testnet balances only and have no cash value:

- Curator on V2: `35 USDC`
- Test trader on V2: `49.9999999 USDC`
- Operator-enabled test wallet on V2: `33.169048 USDC`
- Same test wallet on legacy V1: `24.9 USDC` (the V1 → V2 migration does not move per-user balances automatically)

---

## Screenshots

Committed in the repo:

- `docs/assets/verdict-landing.png` — Polymarket-style discovery landing with featured chart, categories, and market grid
- `docs/assets/verdict-auth.png` — auth modal with Stellar wallet, email, and passkey onboarding
- `docs/assets/verdict-mobile.png` — responsive mobile landing
- `docs/assets/verdict-settlement.png` — five-move settlement explainer

Fresh UI-agent captures are generated under `test-results/ui-agent/`, which is gitignored.

---

## How to run

### Prerequisites

- Node.js **22.13+**
- Rust with `wasm32v1-none` for Soroban builds
- Stellar CLI **30+** for contract deployment
- Python 3.12 for GenLayer contract tests

### Start the demo

```bash
npm ci
cp .env.example .env.local
npm run dev
```

Open <http://localhost:3000>.

The app runs against Stellar Testnet. The public configuration uses only `NEXT_PUBLIC_*` values; private keys, database URLs, relayer secrets, and bot tokens belong only in ignored `.env*` files or deployment secret stores. See the main `README.md` and `.env.example` for the full configuration table.

### Verify locally

```bash
npm run typecheck
npm test
npm run test:e2e
npm run ui-agent
npm run backend-agent
npm run build

cargo test --locked --manifest-path contracts/stellar/Cargo.toml
python3 -B -m unittest discover -s contracts/genlayer/tests
```

---

## Team and license

- **Builder:** `TS-mfon` (solo builder)
- **License:** MIT
- **Open source:** yes — full source, contracts, tests, deployment manifests, and audit ledger are in the repository.
- **Next hires / contractors:** independent smart-contract and passkey auditor, growth/community lead, legal/compliance advisor for real-money jurisdictions.

---

## Funding priorities

Verdict is not raising a priced round in this document. If funded through a pre-seed, grant, or ecosystem program, the capital would go to:

1. Independent security audit of the vault, passkey flow, worker, and CCTP path.
2. Live V2 settlement and CCTP withdrawal verification on testnet.
3. Inbound CCTP deposits and mainnet readiness.
4. Curator/creator pilot and initial market liquidity.
5. Legal/compliance review for target jurisdictions.
6. Monitoring, incident response, and operational reliability.

---

## Submission checklist

- [x] Public repository: https://github.com/TS-mfon/verdict
- [x] README with setup, architecture, deployments, verification, security, and limitations
- [x] Live URL works
- [x] Stellar Testnet contracts and transaction hashes listed above
- [x] GenLayer evidence listed above
- [x] No secrets committed; `.env*` is ignored
- [x] Honest unfinished items disclosed: inbound CCTP, live V2 settlement, live CCTP withdrawal, passkey hosted acceptance, independent audit, no revenue, no real users yet
- [x] Team: solo builder `TS-mfon`
- [x] License: MIT
- [ ] Demo video recorded
