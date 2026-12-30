import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { POST } from "../src/app/api/test-funds/route.ts";
import { TEST_FUND_UNITS } from "../src/server/test-funds.ts";

const vault = "CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M";

test("test funding grants exactly 50 USDC in seven-decimal token units", () => {
  assert.equal(TEST_FUND_UNITS, 500_000_000n);
});

function withEnvironment(secret: string | undefined) {
  const previous = { ...process.env };
  process.env.NEXT_PUBLIC_STELLAR_VAULT = vault;
  if (secret) process.env.STELLAR_TEST_USER_SECRET = secret;
  else delete process.env.STELLAR_TEST_USER_SECRET;
  return () => { process.env = previous; };
}

function post(body: string) {
  return POST(new Request("http://localhost/api/test-funds", {
    method: "POST", headers: { "content-type": "application/json" }, body,
  }));
}

test("test funds fail closed when no treasury is configured", async () => {
  const restore = withEnvironment(undefined);
  try {
    const response = await post(JSON.stringify({ owner: Keypair.random().publicKey() }));
    assert.equal(response.status, 503);
  } finally { restore(); }
});

test("test funds reject malformed bodies and invalid Stellar accounts", async () => {
  const restore = withEnvironment(Keypair.random().secret());
  try {
    assert.equal((await post("{")).status, 400);
    assert.equal((await post("{}")).status, 400);
    const invalid = await post(JSON.stringify({ owner: "not-a-stellar-account" }));
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json() as { error: string }).error, /Stellar account/);
  } finally { restore(); }
});
