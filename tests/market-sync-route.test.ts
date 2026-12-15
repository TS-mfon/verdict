import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { POST } from "../src/app/api/market-sync/route.ts";

function withEnvironment(curator: string) {
  const previous = { ...process.env };
  process.env.NEXT_PUBLIC_CURATOR_ADDRESS = curator;
  process.env.GITHUB_REPOSITORY = "example/verdict";
  process.env.GITHUB_DISPATCH_TOKEN = "";
  return () => { process.env = previous; };
}

function post(body: string, ip = "203.0.113.7") {
  return POST(new Request("http://localhost/api/market-sync", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body,
  }));
}

test("market sync rejects callers other than the configured curator", async () => {
  const curator = Keypair.random().publicKey();
  const restore = withEnvironment(curator);
  try {
    assert.equal((await post("{}")).status, 403);
    const other = await post(JSON.stringify({ owner: Keypair.random().publicKey(), limit: 8 }));
    assert.equal(other.status, 403);
    assert.match((await other.json() as { error: string }).error, /curator/i);
  } finally { restore(); }
});

test("market sync rejects malformed payloads before dispatch", async () => {
  const restore = withEnvironment(Keypair.random().publicKey());
  try {
    assert.equal((await post("{")).status, 400);
    const oversized = await post(JSON.stringify({ owner: "G".repeat(2_000) }));
    assert.equal(oversized.status, 413);
  } finally { restore(); }
});
