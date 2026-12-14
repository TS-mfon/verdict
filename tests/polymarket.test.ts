import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../src/app/api/imports/route.ts";
import { gammaFeed, GammaFeed, GammaThrottle } from "../src/lib/gamma.ts";
import { listPolymarketImports } from "../src/lib/imports.ts";
import { SourceUnavailable } from "../src/lib/source.ts";

const events = "https://gamma-api.polymarket.com/events?version=v2&limit=5";
const detail = "https://gamma-api.polymarket.com/markets/41";

function feed(fetcher: typeof fetch) {
  let now = 1_800_000_000_000;
  return {
    gamma: new GammaFeed(fetcher, () => now, async delay => { now += delay; }),
    now: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

test("Gamma coalesces in-flight requests and caches a listing for one minute", async () => {
  let hits = 0;
  const { gamma, advance } = feed(async () => Response.json({ hit: ++hits }));
  assert.deepEqual(await Promise.all([gamma.read(events), gamma.read(events)]), [{ hit: 1 }, { hit: 1 }]);
  advance(59_999);
  assert.deepEqual(await gamma.read(events), { hit: 1 });
  advance(1);
  assert.deepEqual(await gamma.read(events), { hit: 2 });
});

test("Gamma spaces requests for different URLs and respects upstream Retry-After", async () => {
  const calledAt: number[] = [];
  const { gamma, now, advance } = feed(async () => {
    calledAt.push(now());
    return calledAt.length === 2 ? new Response("", { status: 429, headers: { "Retry-After": "8" } }) : Response.json({});
  });
  await gamma.read(events);
  await assert.rejects(gamma.read(detail), error => error instanceof GammaThrottle && error.retryAfter === 8);
  assert.equal(calledAt[1] - calledAt[0], 250);
  advance(4_000);
  await assert.rejects(gamma.read(detail), error => error instanceof GammaThrottle && error.retryAfter === 4);
  assert.equal(calledAt.length, 2);
  advance(4_000);
  assert.deepEqual(await gamma.read(detail), {});
});

test("Gamma bounds the number of cached URLs and retries an uncached error", async () => {
  let hits = 0;
  const { gamma } = feed(async () => ++hits === 1 ? new Response("", { status: 404 }) : Response.json(hits));
  await assert.rejects(gamma.read(detail), /Polymarket/);
  assert.equal(await gamma.read(detail), 2);
  for (let id = 100; id < 164; id++) await gamma.read("https://gamma-api.polymarket.com/markets/" + id);
  assert.equal(await gamma.read(detail), 67);
});

test("Gamma treats upstream 5xx responses as temporary source failures", async () => {
  for (const status of [500, 502, 503, 504]) {
    const { gamma } = feed(async () => new Response("", { status }));
    await assert.rejects(gamma.read(detail), SourceUnavailable);
  }
});

test("event discovery requests the selected protocol and only returns open binary markets", async () => {
  const market = {
    id: "41", question: "Will North release this week?", description: "Use the official announcement.",
    outcomes: '["Yes","No"]', active: true, closed: false, endDate: "2030-01-01T00:00:00Z",
  };
  const urls: URL[] = [];
  const { gamma } = feed(async input => {
    urls.push(new URL(String(input)));
    return Response.json([
      { markets: [{ ...market, version: "v2", positionIds: ["19", "20"] }, { ...market, id: "42", version: "v1", clobTokenIds: '["10","11"]' }] },
      { markets: [{ ...market, version: "v2" }, { ...market, id: "43", version: "v2", outcomes: '["A","B"]' }] },
    ]);
  });
  const now = 1_800_000_000;
  assert.deepEqual(await listPolymarketImports("v2", gamma, now), [{ id: "41", question: market.question, closesAt: 1_893_456_000 }]);
  assert.deepEqual(await listPolymarketImports("v1", gamma, now), [{ id: "42", question: market.question, closesAt: 1_893_456_000 }]);
  assert.deepEqual(urls.map(url => [url.pathname, url.searchParams.get("version")]), [["/events", "v2"], ["/events", "v1"]]);
});

test("the imports API forwards backoff and requires a version for browsing", async t => {
  const read = t.mock.method(gammaFeed, "read", async () => { throw new GammaThrottle(9); });
  const invalid = await GET(new Request("http://localhost/api/imports?source=polymarket&version=v3"));
  assert.equal(invalid.status, 400);
  assert.equal(read.mock.callCount(), 0);
  const limited = await GET(new Request("http://localhost/api/imports?source=polymarket&version=v2"));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "9");
  assert.match(String(read.mock.calls[0].arguments[0]), /[?&]version=v2(?:&|$)/);
});

test("the imports API maps an unavailable Polymarket source to a safe 502", async t => {
  const read = t.mock.method(gammaFeed, "read", async () => { throw new SourceUnavailable(); });
  const response = await GET(new Request("http://localhost/api/imports?source=polymarket&id=41"));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "The market source is temporarily unavailable. Try again shortly." });
  assert.equal(read.mock.callCount(), 1);
});
