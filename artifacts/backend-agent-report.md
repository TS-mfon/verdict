# Verdict backend agent report
Generated: 2026-12-16T10:20:13.268Z
Target: http://127.0.0.1:3221
## Summary
- Steps: **65** (65 passed, 0 failed)
- Findings: **0**
- Journal: 4 terms, 4 markets, 3 withdrawals, 110592 bytes
## config

- PASS — Configuration endpoint returns public deployment data: Expected behavior observed.
- PASS — Configuration endpoint does not expose server secrets: Expected behavior observed.

## markets

- PASS — Catalog lists every market with published terms: Expected behavior observed.
- PASS — Catalog hides a market whose terms are missing: Expected behavior observed.
- PASS — Catalog strips worker-only progress fields: Expected behavior observed.
- PASS — Catalog exposes the exact published terms: Expected behavior observed.

## publication

- PASS — A curator-signed envelope can stage terms: Expected behavior observed.
- PASS — Staging relays canonical terms to the settlement worker: Expected behavior observed.
- PASS — Signed staging is durable before broadcast: Expected behavior observed.
- PASS — Staging without a curator approval is rejected: Expected behavior observed.
- PASS — Rejected staging cannot grow the terms journal: Expected behavior observed.
- PASS — A signed approval for different terms is rejected: Expected behavior observed.
- PASS — Malformed publication JSON returns a safe 400: Expected behavior observed.
- PASS — Oversized publication bodies are rejected before storage: Expected behavior observed.
- PASS — An unknown Stellar transaction is reported as pending: Expected behavior observed.

## confirmation

- PASS — A matching Stellar receipt publishes the market: Expected behavior observed.
- PASS — Confirmation relays canonical, hash-bound terms: Expected behavior observed.
- PASS — Replaying a confirmed publication stays idempotent: Expected behavior observed.
- PASS — Confirmed replay performs no additional Stellar RPC read: Expected behavior observed.
- PASS — Confirmed replay still relays terms for a fresh worker journal: Expected behavior observed.
- PASS — A receipt from another vault cannot publish a market: Expected behavior observed.
- PASS — A receipt that does not bind the submitted terms is rejected: Expected behavior observed.
- PASS — An unavailable RPC is reported without leaking internals: Expected behavior observed.
- PASS — Concurrent Stellar confirmations respect the in-flight cap: Expected behavior observed.

## withdrawals

- PASS — Withdrawal history is scoped to the requested owner: Expected behavior observed.
- PASS — Passkey smart-account owners can read their withdrawals: Expected behavior observed.
- PASS — Malformed owner filters are rejected instead of queried: Expected behavior observed.

## imports

- PASS — Import validation rejects /api/imports?source=other: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=polymarket: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=polymarket&version=v3: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=polymarket&id=0: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=polymarket&id=..%2F..%2Fetc: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=kalshi&id=lowercase: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=kalshi&id=http%3A%2F%2F127.0.0.1: Expected behavior observed.
- PASS — Import validation rejects /api/imports?source=kalshi&id=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA: Expected behavior observed.

## payout-fee

- PASS — Fee validation rejects /api/payout-fee: Expected behavior observed.
- PASS — Fee validation rejects /api/payout-fee?destination=999: Expected behavior observed.
- PASS — Fee validation rejects /api/payout-fee?destination=6&destination=6: Expected behavior observed.
- PASS — Fee validation rejects /api/payout-fee?destination=abc: Expected behavior observed.
- PASS — An invalid Circle fee is converted to a generic 503: Expected behavior observed.
- PASS — Ambiguous Circle fee schedules are rejected: Expected behavior observed.
- PASS — Upstream fee failures do not leak provider details: Expected behavior observed.
- PASS — A standard Circle fee is returned as basis points: Expected behavior observed.
- PASS — Successful fee lookups are cached: Expected behavior observed.
- PASS — The second configured CCTP route resolves its own fee: Expected behavior observed.

## wake

- PASS — Malformed wake bodies are rejected: Expected behavior observed.
- PASS — Oversized wake bodies are rejected: Expected behavior observed.
- PASS — A configured wake dispatches one GitHub event: Expected behavior observed.
- PASS — A failed GitHub dispatch releases its budget and hides provider details: Expected behavior observed.
- PASS — A duplicate wake is coalesced without another dispatch: Expected behavior observed.
- PASS — Wake dispatch bounds the caller-supplied reason: Expected behavior observed.
- PASS — The GitHub token is sent as authorization and never echoed: Expected behavior observed.
- PASS — Parallel requests reserve only the remaining global dispatch budget: Expected behavior observed.
- PASS — Rotating spoofed forwarding headers cannot exceed the global budget: Expected behavior observed.
- PASS — Rate-limited wakes return a retry delay: Expected behavior observed.

## hardening

- PASS — APIs do not grant cross-origin reads by default: Expected behavior observed.
- PASS — POST /api/config is method-limited: Expected behavior observed.
- PASS — GET /api/wake is method-limited: Expected behavior observed.
- PASS — POST /api/withdrawals is method-limited: Expected behavior observed.
- PASS — No response leaks credentials, storage paths, SQL, or stack frames: Expected behavior observed.

## concurrency

- PASS — Parallel catalog reads stay healthy: Expected behavior observed.
- PASS — Parallel owner-scoped history reads stay healthy: Expected behavior observed.
- PASS — Parallel unsigned staging attempts remain rejected: Expected behavior observed.

## integrity

- PASS — Exactly one new market was indexed by confirmation: Expected behavior observed.
- PASS — The rejected abuse request never entered the journal: Expected behavior observed.
