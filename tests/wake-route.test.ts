import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../src/app/api/wake/route.ts";
import { wakeLimiter } from "../src/server/wake-limiter.ts";

function configuredDispatch(t: { after: (fn: () => void) => void }, status = 204) {
  const previous = {
    token: process.env.GITHUB_DISPATCH_TOKEN,
    repository: process.env.GITHUB_REPOSITORY,
    fetch: globalThis.fetch,
  };
  process.env.GITHUB_DISPATCH_TOKEN = "test-token";
  process.env.GITHUB_REPOSITORY = "verdict-labs/markets";
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response(null, { status }); };
  t.after(() => {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.GITHUB_DISPATCH_TOKEN;
    else process.env.GITHUB_DISPATCH_TOKEN = previous.token;
    if (previous.repository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous.repository;
  });
  return () => calls;
}

test("a duplicate worker wake is accepted as an already-scheduled no-op", async (t) => {
  wakeLimiter.reset();
  configuredDispatch(t);
  const key = crypto.randomUUID();
  const request = () => new Request("http://verdict.test/api/wake", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": key },
    body: JSON.stringify({ reason: "deposit confirmed" }),
  });

  const first = await POST(request());
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { queued: true });

  const duplicate = await POST(request());
  assert.equal(duplicate.status, 202);
  assert.deepEqual(await duplicate.json(), { queued: false, scheduled: true, reason: "recently-requested" });
});

test("an invalid body does not block a later valid wake from the same client", async () => {
  wakeLimiter.reset();
  const key = crypto.randomUUID();
  const call = (body: string) => POST(new Request("http://verdict.test/api/wake", {
    method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": key }, body,
  }));
  assert.equal((await call("{")).status, 400);
  const valid = await call(JSON.stringify({ reason: "retry after a bad request" }));
  assert.equal(valid.status, 202);
  assert.notEqual((await valid.json()).reason, "recently-requested");
});

test("rotating spoofed forwarding headers cannot exceed the global dispatch budget", async (t) => {
  wakeLimiter.reset();
  const calls = configuredDispatch(t);
  const responses = [];
  for (let i = 0; i < 20; i++) {
    responses.push(await POST(new Request("http://verdict.test/api/wake", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100." + i },
      body: JSON.stringify({ reason: "spoofed " + i }),
    })));
  }
  assert.deepEqual(responses.slice(0, 8).map(response => response.status), Array(8).fill(202));
  assert.deepEqual(responses.slice(8).map(response => response.status), Array(12).fill(429));
  for (const limited of responses.slice(8)) assert.match(limited.headers.get("Retry-After") ?? "", /^\d+$/);
  assert.equal(calls(), 8);
});

test("parallel spoofed headers cannot reserve more than the global dispatch budget", async (t) => {
  wakeLimiter.reset();
  configuredDispatch(t);
  const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => POST(new Request("http://verdict.test/api/wake", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113." + i },
    body: JSON.stringify({ reason: "parallel " + i }),
  }))));
  assert.equal(responses.filter(response => response.status === 202).length, 8);
  assert.equal(responses.filter(response => response.status === 429).length, 12);
});

test("a failed GitHub dispatch does not consume the global dispatch budget", async (t) => {
  wakeLimiter.reset();
  const calls = configuredDispatch(t, 502);
  const responses = [];
  for (let i = 0; i < 12; i++) {
    responses.push(await POST(new Request("http://verdict.test/api/wake", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "192.0.2." + i },
      body: JSON.stringify({ reason: "upstream down " + i }),
    })));
  }
  assert.equal(responses.filter(response => response.status === 202).length, 12);
  assert.equal(responses.filter(response => response.status === 429).length, 0);
  assert.equal(calls(), 12);
  for (const response of responses) {
    assert.deepEqual(await response.json(), { queued: false, scheduled: true, reason: "dispatch-unavailable" });
  }
});
