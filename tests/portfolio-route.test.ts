import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { GET, POST } from "../src/app/api/portfolio/route.ts";
import { i128, stellarAddress, u64, variant } from "../src/lib/stellar.ts";
import { rpcServer } from "./worker/rpc-fixture.ts";

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const owner = Keypair.random().publicKey();

function buyTransaction() {
  return new TransactionBuilder(new Account(owner, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(vault).call("buy", stellarAddress(owner), u64(1), variant("Yes"), i128(20_000_000n), i128(1n)))
    .setTimeout(180).build();
}

function receipt(envelope: xdr.TransactionEnvelope, shares = 18_000_000n) {
  return {
    status: "SUCCESS", txHash: "", latestLedger: 100, latestLedgerCloseTime: 1_700_000_000,
    oldestLedger: 1, oldestLedgerCloseTime: 1_699_000_000,
    ledger: 100, createdAt: 1_700_000_000, applicationOrder: 1, feeBump: false,
    envelopeXdr: envelope.toXDR("base64"),
    resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0() }).toXDR("base64"),
    resultMetaXdr: xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(), operations: [], txChangesBefore: [], txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events: [],
        returnValue: i128(shares), diagnosticEvents: [] }),
    })).toXDR("base64"),
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
  };
}

async function environment(t: TestContext, handler: (method: string) => unknown) {
  const directory = await mkdtemp(join(tmpdir(), "verdict-portfolio-route-"));
  const path = join(directory, "markets.sqlite");
  const url = await rpcServer(t, ({ method }) => handler(method));
  const previous = process.env;
  process.env = { ...previous, APP_DB_PATH: path, NEXT_PUBLIC_STELLAR_VAULT: vault, STELLAR_RPC_URL: url,
    NEXT_PUBLIC_OPERATOR_ADDRESS: "" };
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  t.after(async () => {
    forgetSharedJournal();
    process.env = previous;
    await rm(directory, { recursive: true, force: true });
  });
}

test("portfolio GET validates the owner and returns an empty verified ledger", async (t) => {
  await environment(t, () => { throw new Error("RPC should not be called for GET"); });
  assert.equal((await GET(new Request("http://localhost/api/portfolio?owner=nope"))).status, 400);
  const response = await GET(new Request("http://localhost/api/portfolio?owner=" + owner));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { owner, vault, trades: [], costBook: {} });
});

test("portfolio POST verifies a receipt, persists it idempotently, and rebuilds cost basis", async (t) => {
  const tx = buyTransaction();
  const hash = Buffer.from(tx.hash()).toString("hex");
  const envelope = tx.toEnvelope();
  await environment(t, (method) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getTransaction");
    return receipt(envelope);
  });
  const post = (body: unknown) => POST(new Request("http://localhost/api/portfolio", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const first = await post({ owner, txHash: hash });
  assert.equal(first.status, 200);
  const created = await first.json() as { created: boolean; trade: { shares: string; usdc: string; side: string; source: string };
    costBook: Record<string, { yesCost: string; yesShares: string }> };
  assert.equal(created.created, true);
  assert.equal(created.trade.shares, "18000000");
  assert.equal(created.trade.usdc, "20000000");
  assert.equal(created.trade.side, "Yes");
  assert.equal(created.trade.source, "wallet");
  assert.equal(created.costBook["1"].yesCost, "20000000");
  assert.equal(created.costBook["1"].yesShares, "18000000");

  const replay = await post({ owner, txHash: hash });
  assert.equal(replay.status, 200);
  const repeated = await replay.json() as { created: boolean; trades: unknown[] };
  assert.equal(repeated.created, false);
  assert.equal(repeated.trades.length, 1);

  const list = await GET(new Request("http://localhost/api/portfolio?owner=" + owner));
  const body = await list.json() as { trades: unknown[]; costBook: Record<string, { yesCost: string }> };
  assert.equal(body.trades.length, 1);
  assert.equal(body.costBook["1"].yesCost, "20000000");
});

test("portfolio POST rejects malformed payloads and non-trade transactions", async (t) => {
  const stake = new TransactionBuilder(new Account(owner, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(vault).call("claim", stellarAddress(owner), u64(1)))
    .setTimeout(180).build();
  await environment(t, (method) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    return receipt(stake.toEnvelope());
  });
  const post = (body: unknown) => POST(new Request("http://localhost/api/portfolio", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  assert.equal((await post({ owner, txHash: "nope" })).status, 400);
  assert.equal((await post({ owner: "nope", txHash: "a".repeat(64) })).status, 400);
  assert.equal((await POST(new Request("http://localhost/api/portfolio", { method: "POST", body: "{" }))).status, 400);
  const claim = await post({ owner, txHash: Buffer.from(stake.hash()).toString("hex") });
  assert.equal(claim.status, 400);
  assert.equal((await claim.json() as { code: string }).code, "unsupported-call");
});

test("portfolio POST returns 404 when Stellar cannot find the transaction", async (t) => {
  await environment(t, (method) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    return { status: "NOT_FOUND", latestLedger: 100, latestLedgerCloseTime: 1_700_000_000,
      oldestLedger: 1, oldestLedgerCloseTime: 1_699_000_000 };
  });
  const response = await POST(new Request("http://localhost/api/portfolio", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner, txHash: "b".repeat(64) }),
  }));
  assert.equal(response.status, 404);
});
