import assert from "node:assert/strict";
import test from "node:test";
import { dispatchTelegramWake, dispatchWorkerTerms, dispatchWorkerWake } from "../src/server/wake.ts";

const fixtureToken = "fixture-token";

test("worker wake dispatches a bounded repository event without exposing its token", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const result = await dispatchWorkerWake({
    repository: "stellar/verdict",
    token: fixtureToken,
    reason: "deposit confirmed " + "x".repeat(300),
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, { dispatched: true, status: 204 });
  assert.equal(request?.url, "https://api.github.com/repos/stellar/verdict/dispatches");
  assert.equal((request?.init?.headers as Record<string, string>).Authorization, `Bearer ${fixtureToken}`);
  const body = JSON.parse(String(request?.init?.body));
  assert.equal(body.event_type, "worker-wake");
  assert.equal(body.client_payload.reason.length, 120);
  assert.ok(!String(request?.init?.body).includes(fixtureToken));
});

test("worker wake stays a no-op when GitHub dispatch is not configured", async () => {
  for (const [repository, token] of [["", "token"], ["not-a-repo", "token"], ["stellar/verdict", ""]]) {
    const result = await dispatchWorkerWake({ repository, token, reason: "test", fetchImpl: async () => {
      throw new Error("configured dispatches only");
    } });
    assert.deepEqual(result, { dispatched: false, reason: "not-configured" });
  }
});

test("worker wake reports an upstream failure without reading an unbounded body", async () => {
  let cancelled = false;
  const result = await dispatchWorkerWake({
    repository: "stellar/verdict",
    token: "token",
    reason: "test",
    fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 502 }),
  });
  assert.deepEqual(result, { dispatched: false, reason: "github-502" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test("telegram wake dispatches the update id for the durable drain job", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const result = await dispatchTelegramWake({
    repository: "stellar/verdict",
    token: fixtureToken,
    updateId: 9_007_199_254,
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, { dispatched: true, status: 204 });
  const body = JSON.parse(String(request?.init?.body));
  assert.equal(body.event_type, "telegram-wake");
  assert.equal(body.client_payload.updateId, 9_007_199_254);
  assert.equal(body.client_payload.reason, "telegram-message");
  assert.ok(!String(request?.init?.body).includes(fixtureToken));
});

test("telegram wake omits an invalid update id but remains dispatchable", async () => {
  let body = "";
  const result = await dispatchTelegramWake({
    repository: "stellar/verdict",
    token: fixtureToken,
    updateId: -1,
    fetchImpl: async (_input, init) => {
      body = String(init?.body);
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(result.dispatched, true);
  assert.equal("updateId" in JSON.parse(body).client_payload, false);
});

test("terms relay sends a hash-bound market-terms event", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const canonical = JSON.stringify({ question: "Will the relay arrive?" });
  const result = await dispatchWorkerTerms({
    repository: "stellar/verdict",
    token: fixtureToken,
    termsHash: "ab".repeat(32),
    terms: canonical,
    fetchImpl: async (input, init) => {
      request = { url: String(input), init };
      return new Response(null, { status: 204 });
    },
  });
  assert.deepEqual(result, { dispatched: true, status: 204 });
  assert.equal(request?.url, "https://api.github.com/repos/stellar/verdict/dispatches");
  const body = JSON.parse(String(request?.init?.body));
  assert.equal(body.event_type, "market-terms");
  assert.equal(body.client_payload.termsHash, "ab".repeat(32));
  assert.equal(body.client_payload.terms, canonical);
  assert.ok(!String(request?.init?.body).includes(fixtureToken));
});

test("terms relay rejects an invalid hash or oversized terms before dispatch", async () => {
  for (const termsHash of ["", "AB".repeat(32), "ab".repeat(31), "ab".repeat(33)]) {
    const result = await dispatchWorkerTerms({
      repository: "stellar/verdict", token: "token", termsHash, terms: "{}",
      fetchImpl: async () => { throw new Error("invalid terms must not dispatch"); },
    });
    assert.deepEqual(result, { dispatched: false, reason: "invalid-terms" });
  }
  const oversized = await dispatchWorkerTerms({
    repository: "stellar/verdict", token: "token", termsHash: "ab".repeat(32), terms: "x".repeat(16_385),
    fetchImpl: async () => { throw new Error("oversized terms must not dispatch"); },
  });
  assert.deepEqual(oversized, { dispatched: false, reason: "invalid-terms" });
});
