import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../src/app/api/imports/route.ts";
import { KalshiFeed, KalshiThrottle, kalshiFeed } from "../src/lib/kalshi.ts";
import { SourceUnavailable } from "../src/lib/source.ts";

const detail = "https://api.elections.kalshi.com/trade-api/v2/markets/KX-WIN-30";

function feed(fetcher: typeof fetch) {
  let now = 1_800_000_000_000;
  return {
    kalshi: new KalshiFeed(fetcher, () => now, async delay => { now += delay; }),
    now: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

test("Kalshi coalesces duplicates, caches results, and spaces distinct requests", async () => {
  const calledAt: number[] = [];
  const { kalshi, now, advance } = feed(async () => {
    calledAt.push(now());
    return Response.json({ market: { ticker: "KX-WIN-30" } });
  });
  assert.deepEqual(await Promise.all([kalshi.read(detail), kalshi.read(detail)]), [
    { market: { ticker: "KX-WIN-30" } }, { market: { ticker: "KX-WIN-30" } },
  ]);
  assert.equal(calledAt.length, 1);
  const second = detail + "?x=2";
  await kalshi.read(second);
  assert.equal(calledAt[1] - calledAt[0], 250);
  advance(59_000);
  assert.deepEqual(await kalshi.read(detail), { market: { ticker: "KX-WIN-30" } });
  assert.equal(calledAt.length, 2);
});

test("Kalshi honors Retry-After and refuses non-Kalshi origins", async () => {
  const { kalshi, advance } = feed(async () => new Response("", { status: 429, headers: { "Retry-After": "7" } }));
  await assert.rejects(kalshi.read(detail), error => error instanceof KalshiThrottle && error.retryAfter === 7);
  advance(3_000);
  await assert.rejects(kalshi.read(detail + "?next"), error => error instanceof KalshiThrottle && error.retryAfter === 4);
  advance(4_000);
  await assert.rejects(kalshi.read(detail), error => error instanceof KalshiThrottle && error.retryAfter === 7);
  await assert.rejects(kalshi.read("https://example.com/markets/KX-WIN-30"), /Kalshi/);
});

test("Kalshi treats upstream 5xx responses as temporary source failures", async () => {
  for (const status of [500, 502, 503, 504]) {
    const { kalshi } = feed(async () => new Response("", { status }));
    await assert.rejects(kalshi.read(detail), SourceUnavailable);
  }
});

test("the imports API maps unavailable Kalshi responses to a safe 502", async t => {
  const read = t.mock.method(kalshiFeed, "read", async () => { throw new SourceUnavailable(); });
  const response = await GET(new Request("http://localhost/api/imports?source=kalshi&id=KX-WIN-30"));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "The market source is temporarily unavailable. Try again shortly." });
  assert.equal(read.mock.callCount(), 1);
});
