import assert from "node:assert/strict";
import test from "node:test";
import { downsampleHistory, historyInterval, mergeHistory, parseExternalHistory, parseHistoryRange, priceDelta } from "../src/lib/history.ts";
import { loadMarketHistory, resetMarketHistoryCacheForTests, snapshotMarket } from "../src/server/market-history.ts";

test("history payloads accept both Polymarket response shapes and reject invalid prices", () => {
  const points = parseExternalHistory({ data: [
    { timestamp: 300, price: 0.5 }, { timestamp: 100, price: 0.4 }, { timestamp: 200, price: 2 },
  ] });
  assert.deepEqual(points, [{ t: 100, yes: 0.4 }, { t: 300, yes: 0.5 }]);
  assert.deepEqual(parseExternalHistory({ history: [{ t: 10, p: 0.61 }] }), [{ t: 10, yes: 0.61 }]);
  assert.deepEqual(parseExternalHistory(null), []);
});

test("history merge deduplicates the same minute and keeps the latest sample", () => {
  const merged = mergeHistory([{ t: 100, yes: 0.4 }], [{ t: 110, yes: 0.45 }, { t: 200, yes: 0.5 }]);
  assert.deepEqual(merged, [{ t: 110, yes: 0.45 }, { t: 200, yes: 0.5 }]);
  assert.ok(Math.abs(priceDelta(merged) - 0.05) < 1e-9);
});

test("range parsing and sampling are bounded", () => {
  assert.equal(parseHistoryRange("1H"), "1H");
  assert.equal(parseHistoryRange("nonsense"), "1W");
  assert.equal(historyInterval("ALL"), "max");
  const points = Array.from({ length: 500 }, (_, index) => ({ t: index * 60, yes: 0.5 }));
  assert.equal(downsampleHistory(points, 80).length, 80);
  assert.equal(downsampleHistory(points, 80).at(-1)?.t, points.at(-1)?.t);
});

test("history resolves a missing CLOB token from the source and survives a cold journal", async (t) => {
  resetMarketHistoryCacheForTests();
  const original = globalThis.fetch;
  const now = Math.floor(Date.now() / 1_000);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("gamma-api.polymarket.com/markets/")) {
      return new Response(JSON.stringify({ clobTokenIds: JSON.stringify(["yes-token", "no-token"]), outcomes: JSON.stringify(["Yes", "No"]) }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [{ timestamp: now - 600, price: 0.41 }, { timestamp: now - 120, price: 0.48 }] }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const market = snapshotMarket("1");
  assert.ok(market?.metadata);
  const metadata = { ...market.metadata, yesPrice: undefined, syncedAt: now - 7_200 };
  const result = await loadMarketHistory(null, metadata, "1H", now);
  assert.equal(result.source, "source");
  assert.deepEqual(result.points.map(point => point.yes), [0.41, 0.48]);
});

test("history returns an empty stored series instead of throwing when upstreams fail", async (t) => {
  resetMarketHistoryCacheForTests();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const market = snapshotMarket("1");
  assert.ok(market?.metadata);
  const now = Math.floor(Date.now() / 1_000);
  const metadata = { ...market.metadata, yesPrice: undefined, syncedAt: now - 7_200 };
  const result = await loadMarketHistory(null, metadata, "1H", now);
  assert.equal(result.source, "stored");
  assert.deepEqual(result.points, []);
});
