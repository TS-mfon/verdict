import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { GET } from "../src/app/api/withdrawals/route.ts";
import { Journal } from "../src/server/journal.ts";

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const owner = Keypair.random().publicKey();
const smartOwner = StrKey.encodeContract(Buffer.alloc(32, 8));

async function environment(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "verdict-withdrawals-"));
  const path = join(directory, "markets.sqlite");
  const previous = process.env;
  process.env = { ...previous, APP_DB_PATH: path, NEXT_PUBLIC_STELLAR_VAULT: vault };
  t.after(async () => { process.env = previous; await rm(directory, { recursive: true, force: true }); });
  const journal = new Journal(path);
  journal.bindVault(vault);
  journal.ingest([
    { kind: "withdrawal", data: { id: "a", owner, amount: "10000000", destinationDomain: 6,
      recipient: "0x" + "11".repeat(32), maxFee: "0", sourceTxHash: "aa".repeat(32) } },
    { kind: "withdrawal", data: { id: "b", owner: smartOwner, amount: "20000000", destinationDomain: 6,
      recipient: "0x" + "22".repeat(32), maxFee: "0", sourceTxHash: "bb".repeat(32) } },
    { kind: "withdrawal", data: { id: "c", owner: Keypair.random().publicKey(), amount: "30000000", destinationDomain: 6,
      recipient: "0x" + "33".repeat(32), maxFee: "0", sourceTxHash: "cc".repeat(32) } },
  ], { ledger: 10 });
  journal.close();
  return { path, directory };
}

test("withdrawal history is owner-scoped for both wallet and passkey accounts", async t => {
  await environment(t);
  const ask = (address: string) => GET(new Request("http://localhost/api/withdrawals?owner=" + address));
  const wallet = await ask(owner);
  assert.equal(wallet.status, 200);
  const walletRows = await wallet.json() as Array<{ id: string; owner: string }>;
  assert.deepEqual(walletRows.map(row => row.id), ["a"]);
  assert.deepEqual(walletRows.map(row => row.owner), [owner]);

  const passkey = await ask(smartOwner);
  assert.equal(passkey.status, 200);
  const passkeyRows = await passkey.json() as Array<{ id: string; owner: string }>;
  assert.deepEqual(passkeyRows.map(row => row.id), ["b"]);
  assert.deepEqual(passkeyRows.map(row => row.owner), [smartOwner]);
});

test("withdrawal history rejects malformed owners and hides journal open failures", async t => {
  await environment(t);
  assert.equal((await GET(new Request("http://localhost/api/withdrawals?owner=nope"))).status, 400);
  process.env.APP_DB_PATH = "/proc/verdict-not-a-database";
  const unavailable = await GET(new Request("http://localhost/api/withdrawals?owner=" + owner));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "Withdrawal activity is temporarily unavailable. Try again shortly." });
});
