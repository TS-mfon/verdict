import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../src/app/api/relayer/route.ts";

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://verdict.test/api/relayer", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function setEnv(t: test.TestContext, name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test("the relayer proxy rejects malformed and oversized requests", async () => {
  assert.equal((await POST(request("{"))).status, 400);
  assert.equal((await POST(request({}))).status, 400);
  assert.equal((await POST(request({ xdr: "a", func: "b", auth: ["c"] }))).status, 400);
  assert.equal((await POST(request({ func: "a", auth: [] }))).status, 400);
  assert.equal((await POST(request({ func: "a", auth: Array(9).fill("b") }))).status, 400);
  assert.equal((await POST(request({ xdr: "a".repeat(64_001) }))).status, 413);
});

test("the relayer proxy rejects cross-origin browser requests", async () => {
  const response = await POST(request({ xdr: "abc" }, {
    origin: "https://evil.example",
    host: "verdict.test",
    "x-forwarded-proto": "https",
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { success: false, error: "Cross-origin relayer requests are not allowed." });
});

test("the relayer proxy forwards validated payloads without a browser origin", async (t) => {
  const previousFetch = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json({ success: true, hash: "a".repeat(64) });
  };
  t.after(() => { globalThis.fetch = previousFetch; });
  const response = await POST(request({ func: "func-xdr", auth: ["auth-xdr"] }, {
    origin: "https://verdict.test",
    host: "verdict.test",
    "x-forwarded-proto": "https",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, hash: "a".repeat(64) });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /smart-account-relayer-proxy/);
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get("origin"), null);
  assert.equal(calls[0].init?.body, JSON.stringify({ func: "func-xdr", auth: ["auth-xdr"] }));
});

test("the relayer proxy maps upstream origin and network failures safely", async (t) => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  globalThis.fetch = async () => Response.json({ success: false, error: "Origin is not allowed" }, { status: 403 });
  const denied = await POST(request({ xdr: "abc" }));
  assert.equal(denied.status, 502);
  assert.deepEqual(await denied.json(), { success: false, error: "The passkey relayer rejected this deployment origin." });

  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  const down = await POST(request({ xdr: "abc" }));
  assert.equal(down.status, 502);
  assert.match((await down.json() as { error: string }).error, /unavailable/);
});

test("the relayer proxy retries bounded DNS failures but never blindly replays a reset request", async (t) => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });

  let dnsCalls = 0;
  globalThis.fetch = async () => {
    dnsCalls += 1;
    if (dnsCalls === 1) {
      const error = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
      error.cause = { code: "ENOTFOUND" };
      throw error;
    }
    return Response.json({ success: true, hash: "b".repeat(64) });
  };
  const recovered = await POST(request({ xdr: "abc" }));
  assert.equal(recovered.status, 200);
  assert.equal(dnsCalls, 2);

  let persistentCalls = 0;
  globalThis.fetch = async () => {
    persistentCalls += 1;
    const error = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
    error.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
    throw error;
  };
  const exhausted = await POST(request({ xdr: "abc" }));
  assert.equal(exhausted.status, 502);
  assert.equal(persistentCalls, 3);

  let resetCalls = 0;
  globalThis.fetch = async () => {
    resetCalls += 1;
    const error = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
    error.cause = { code: "ECONNRESET" };
    throw error;
  };
  const ambiguous = await POST(request({ xdr: "abc" }));
  assert.equal(ambiguous.status, 502);
  assert.equal(resetCalls, 1);
});

test("the relayer proxy never forwards to its own relative browser path", async (t) => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  setEnv(t, "SMART_ACCOUNT_RELAYER_UPSTREAM_URL", undefined);
  setEnv(t, "NEXT_PUBLIC_SMART_ACCOUNT_RELAYER_URL", "/api/relayer");

  let target = "";
  globalThis.fetch = async (input) => {
    target = String(input);
    return Response.json({ success: true });
  };
  const response = await POST(request({ xdr: "abc" }));
  assert.equal(response.status, 200);
  assert.equal(target, "https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev");
});
