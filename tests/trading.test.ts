import assert from "node:assert/strict";
import { test } from "node:test";
import { marketFigures, meaningfulMarketFigures, parseTradeInput, quoteTrade, selectMarkets } from "../src/lib/trading.ts";
import type { PublicMarket } from "../src/lib/public.ts";

const pools = { yesTotal: 30_000_000n, noTotal: 70_000_000n, yesReserve: 20_000_000n, noReserve: 80_000_000n,
  collateral: 100_000_000n };
const markets = [
  { id: "1", kind: "Amm", closesAt: 2000, terms: { question: "Will Cedar reach the final?" } },
  { id: "2", kind: "Pooled", closesAt: 1000, terms: { question: "Will the port open?" } },
  { id: "3", kind: "Amm", closesAt: 950, outcome: "VOID", terms: { question: "Will it snow?" } },
] as PublicMarket[];

test("trade input accepts familiar decimal entry without rounding or interpreting exponents", () => {
  assert.equal(parseTradeInput(".50"), 5_000_000n);
  assert.equal(parseTradeInput("1."), 10_000_000n);
  assert.equal(parseTradeInput(" 1,200.75 "), 12_007_500_000n);
  for (const value of ["", "0", "3e2", "20,00", "-1", "0.00000001"]) assert.equal(parseTradeInput(value), 0n);
});

test("a ticket shows the paid amount and payout if correct for pools and AMM buys", () => {
  const pooled = quoteTrade({ ...pools, kind: "Pooled" }, "Yes", "Buy", 10_000_000n);
  assert.deepEqual(pooled, { pay: 10_000_000n, receive: 0n, shares: 0n, payout: 27_500_000n, minimum: 0n });
  const buy = quoteTrade({ ...pools, kind: "Amm" }, "Yes", "Buy", 10_000_000n);
  assert.equal(buy?.pay, 10_000_000n);
  assert.equal(buy?.shares, 12_222_222n);
  assert.equal(buy?.payout, buy?.shares);
  assert.equal(buy?.minimum, 12_099_999n);
  assert.equal(quoteTrade({ ...pools, kind: "Pooled" }, "Yes", "Sell", 1n), null);
});

test("selling shows estimated proceeds and the protected minimum, independent of potential payout", () => {
  const sell = quoteTrade({ ...pools, kind: "Amm" }, "Yes", "Sell", 10_000_000n);
  assert.ok(sell && sell.receive > 0n && sell.minimum < sell.receive);
  assert.equal(sell?.shares, 10_000_000n);
  assert.equal(sell?.pay, 0n);
  assert.equal(sell?.payout, 0n);
  assert.equal(quoteTrade(null, "No", "Sell", 10_000_000n), null);
});

test("market figures distinguish AMM prices from stake share and empty markets", () => {
  assert.deepEqual(marketFigures({ ...pools, kind: "Amm" }), { yes: 80, no: 20 });
  assert.deepEqual(marketFigures({ ...pools, kind: "Pooled" }), { yes: 30, no: 70 });
  assert.equal(marketFigures({ ...pools, kind: "Pooled", yesTotal: 0n, noTotal: 0n }), null);
});

test("dust and extreme pools do not replace the imported source quote", () => {
  assert.deepEqual(meaningfulMarketFigures({ ...pools, kind: "Pooled" }), { yes: 30, no: 70 });
  assert.equal(meaningfulMarketFigures({ ...pools, kind: "Pooled", collateral: 100_000n }), null);
  assert.equal(meaningfulMarketFigures({ ...pools, kind: "Amm", noReserve: 0n }), null);
  assert.equal(meaningfulMarketFigures({ ...pools, kind: "Amm", yesTotal: 0n, noTotal: 0n }), null);
  assert.deepEqual(meaningfulMarketFigures({ ...pools, kind: "Amm", yesTotal: 1n, noTotal: 0n }), { yes: 80, no: 20 });
});

test("discovery handles closed and settled markets, sorting and search without mutating source data", () => {
  assert.deepEqual(selectMarkets(markets, "Ending soon", "", 900).map(market => market.id), ["2", "1"]);
  assert.deepEqual(selectMarkets(markets, "Ending soon", "", 1000).map(market => market.id), ["1"]);
  assert.deepEqual(selectMarkets(markets, "Settled", " SNOW ", 1000).map(market => market.id), ["3"]);
  assert.deepEqual(selectMarkets(markets, "Tradable", "cedar", 1000).map(market => market.id), ["1"]);
  assert.deepEqual(selectMarkets(markets, "Watching", "", 1000).map(market => market.id), ["1", "2", "3"]);
  assert.deepEqual(markets.map(market => market.id), ["1", "2", "3"]);
});
