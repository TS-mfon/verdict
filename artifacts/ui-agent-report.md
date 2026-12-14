# Verdict UI agent report

Generated: 2026-12-14T17:41:23.917Z
Target: http://127.0.0.1:3121

## Summary

- Scenarios: **8**
- Steps: **37** (37 passed, 0 failed)
- Findings: **0**

## landing-desktop

Viewport: 1440x960

- PASS — Open landing and see the dive: Canvas dive and chapter headline rendered.
- PASS — Scroll hint reaches the product story: Page moved to y=839.
- PASS — Pause, wheel-steer, and resume without scrolling the document: Pause state recovered and wheel did not scroll.
- PASS — Wheel capture leaves a persistent navigation escape hatch: After the first wheel gesture the scroll hint fades while wheel steering remains captured. The navigation Markets link must stay visible as the way out.
- PASS — Every chapter button changes the headline: All six chapter jumps updated the chapter state.
- PASS — Arrow-key steering works: 02 / Address → 01 / Deposit

Screenshots:
- `test-results/ui-agent/landing-desktop-landing.png`

## markets-desktop

Viewport: 1440x1050

- PASS — Open the glass market index: Hero metrics and heading rendered.
- PASS — Shatter the index into the settlement explainer: Five-step settlement view visible.
- PASS — Escape closes the settlement explainer: Escape is the expected dismissal key for a full-surface view and should return focus to How settlement works.
- PASS — Back returns focus to the index control: Focus returned to How settlement works.
- PASS — Reopen the explainer and use the board link: Board reached at y=3.
- PASS — Keyboard search shortcut and clear: Search focused, empty state shown, Escape cleared.
- PASS — Watch, filter, reload, and keep the watchlist: Watchlist survived reload.
- PASS — Open a market and copy its share link: Share link copied.
- PASS — Rules and source are reachable: Official source link visible.

Screenshots:
- `test-results/ui-agent/markets-desktop-market-detail.png`

## trading-desktop

Viewport: 1440x1050

- PASS — Connect a wallet and open the trade ticket: Wallet connected and balance shown.
- PASS — Reject non-positive and malformed amounts: Invalid amounts stay disabled.
- PASS — Review and buy an AMM position: Purchase confirmed and position updated.
- PASS — Sell part of the position: Sale confirmed.
- PASS — Add test funds link carries the user to funding: Funding surface reached.

Screenshots:
- `test-results/ui-agent/trading-desktop-portfolio-add.png`

## settlement-desktop

Viewport: 1440x1050

- PASS — Buy a share before the result: Position opened with a confirmed Stellar purchase.
- PASS — Settled winner can collect the payout: Winning payout confirmed and the settled state is visible.

Screenshots:
- `test-results/ui-agent/settlement-desktop-settled-payout.png`

## portfolio-desktop

Viewport: 1440x1050

- PASS — Connect and add funds from the UI: Deposit confirmed.
- PASS — Create and copy a payment link: http://127.0.0.1:3121/pay/WADQOBYH…
- PASS — Review a Stellar withdrawal: Stellar withdrawal signed and confirmed.
- PASS — Active funding tabs stay open when selected again: Repeated selection kept the withdrawal form open.
- PASS — Switch to an explicit CCTP destination and return without losing balance: Base route loaded with balance intact.
- PASS — Cross-chain dust is rejected before approval: The 1 USDC floor is explained and enforced in the review flow.
- PASS — Confirm a CCTP withdrawal and follow delivery: Base delivery reached MINTED with both receipts.

Screenshots:
- `test-results/ui-agent/portfolio-desktop-portfolio-withdraw.png`

## curator-desktop

Viewport: 1440x1050

- PASS — Connect the curator and validate the form: 8 required fields prevented submission.
- PASS — Create a market and open its page: Created market link points to /markets/2.
- PASS — Retry a failed worker relay without duplicating the market: Relay failure stayed retryable and the retry cleared the warning.

Screenshots:
- `test-results/ui-agent/curator-desktop-created-market.png`

## config-latency

Viewport: 1280x900

- PASS — Admin waits for configuration before declaring curator access missing: While /api/config is still loading, /admin should show a checking state instead of “Curator wallet required” and a connect button.

## mobile

Viewport: 390x844

- PASS — Open landing on a phone: Phone landing is readable.
- PASS — Open markets and shatter the index on a phone: Mobile explainer opens and reassembles.
- PASS — Search and open a card on a phone: Market detail is usable at 390px.
- PASS — Phone portfolio connect state fits: Portfolio connect state rendered.

Screenshots:
- `test-results/ui-agent/mobile-portfolio.png`
