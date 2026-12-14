import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../src/app/api/payout-fee/route.ts";
import { quoteCrossChainWithdrawal } from "../src/lib/cashout.ts";

test("a cross-chain quote preserves the seventh decimal and rounds the maximum fee up", () => {
  // Circle charges 1.25 basis points on 12.345678 USDC, or 0.00154320975 USDC.
  assert.deepEqual(quoteCrossChainWithdrawal(123456789n, "1.25"), {
    burn: 123456780n,
    remainder: 9n,
    maxFee: 15440n,
    receiveAtLeast: 123441340n,
  });
});

test("a cross-chain quote computes from the exact digits of a fee supplied in exponent form", () => {
  const quote = quoteCrossChainWithdrawal(1_000_000_000_000_000_000_000_000n, "1.000000000000000000001e-1");
  assert.equal(quote.maxFee, 10_000_000_000_000_000_010n);
});

test("cross-chain withdrawals enforce a one USDC floor", () => {
  assert.deepEqual(quoteCrossChainWithdrawal(10_000_009n, "0"), {
    burn: 10_000_000n, remainder: 9n, maxFee: 0n, receiveAtLeast: 10_000_000n,
  });
  assert.throws(() => quoteCrossChainWithdrawal(9_999_999n, "0"), /at least 1 USDC/);
  assert.throws(() => quoteCrossChainWithdrawal(10_000_000n, "9999.999999"), /fee is too high/);
});

test("invalid and oversized amounts and fee texts are rejected", () => {
  assert.throws(() => quoteCrossChainWithdrawal(0n, "0"), /valid withdrawal amount/);
  assert.throws(() => quoteCrossChainWithdrawal(-10n, "0"), /valid withdrawal amount/);
  assert.throws(() => quoteCrossChainWithdrawal(1n << 127n, "0"), /valid withdrawal amount/);

  for (const fee of ["", "-1", " 1", "1\n", "1.", "Infinity", "10000", "123456789".repeat(10), "1e-999999"]) {
    assert.throws(() => quoteCrossChainWithdrawal(10_000_000n, fee), /invalid transfer fee/);
  }
});

test("the payout fee route caches the exact Standard Transfer fee briefly for the destination", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response(`[
    {"finalityThreshold":1000,"minimumFee":100},
    {"finalityThreshold":2000,"minimumFee":0.1234567890123456789}
  ]`));

  const request = new Request("http://localhost/api/payout-fee?destination=6");
  const responses = await Promise.all([GET(request), GET(request)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { basisPoints: "0.1234567890123456789" });
  }
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(String(upstream.mock.calls[0].arguments[0]), "https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/27/6");

  now += 31_000;
  assert.equal((await GET(request)).status, 200);
  assert.equal(upstream.mock.callCount(), 2);
});

test("unsupported or ambiguous destinations never make an upstream request", async t => {
  const upstream = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
  for (const query of ["", "?destination=27", "?destination=06", "?destination=6&destination=3"]) {
    const response = await GET(new Request("http://localhost/api/payout-fee" + query));
    assert.equal(response.status, 400);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("bad, timed-out, and unavailable upstream quotes produce a recoverable failure", async t => {
  t.mock.method(console, "warn", () => {});
  const upstreamResponses = [
    new Response("Internal details", { status: 429 }),
    new Response("Broken JSON"),
    new Response(" ".repeat(4_097)),
    Response.json({ error: "Wrong format" }),
    Response.json([{ finalityThreshold: 1000, minimumFee: 0 }]),
    Response.json([{ finalityThreshold: 2000, minimumFee: 10_000 }]),
    Response.json([{ finalityThreshold: 2000, minimumFee: false }]),
    Response.json([{ finalityThreshold: 2000, minimumFee: 0 }, { finalityThreshold: 2000, minimumFee: 1 }]),
  ];
  let calls = 0;
  let timedOut = true;
  let canceled = false;
  let sent = false;
  const oversized = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.close();
      else { sent = true; controller.enqueue(new Uint8Array(4_097)); }
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 }));
  upstreamResponses.unshift(oversized);
  const timeout = t.mock.method(AbortSignal, "timeout", () => timedOut ? AbortSignal.abort() : new AbortController().signal);
  const upstream = t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return upstreamResponses[calls++] ?? Response.json([{ finalityThreshold: 2000, minimumFee: 0 }]);
  });
  const request = new Request("http://localhost/api/payout-fee?destination=3");
  const aborted = await GET(request);
  assert.equal(aborted.status, 503);
  assert.equal(timeout.mock.calls[0].arguments[0], 4_000);

  timedOut = false;
  for (const _upstreamResponse of upstreamResponses) {
    const response = await GET(request);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "The transfer fee is temporarily unavailable. Try again." });
  }
  assert.ok(canceled);

  const recovered = await GET(request);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { basisPoints: "0" });
  assert.equal(upstream.mock.callCount(), upstreamResponses.length + 2);
  assert.equal(String(upstream.mock.calls[0].arguments[0]), "https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/27/3");
});
