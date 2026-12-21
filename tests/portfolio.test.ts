import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  Address, Contract, Keypair, Networks, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder,
  nativeToScVal, scValToNative, xdr, rpc,
} from "@stellar/stellar-sdk";
import { applyTradeToBook, costBookFromTrades, type PortfolioTrade } from "../src/lib/portfolio.ts";
import { i128, stellarAddress, u64, variant } from "../src/lib/stellar.ts";
import { Journal } from "../src/server/journal.ts";
import { verifyTradeReceipt, TradeVerificationError, type TradeReceipt } from "../src/server/trade-verification.ts";

const vault = StrKey.encodeContract(new Uint8Array(32).fill(7));
const smartOwner = StrKey.encodeContract(new Uint8Array(32).fill(9));
const operator = Keypair.random().publicKey();

function trade(overrides: Partial<PortfolioTrade> = {}): PortfolioTrade {
  return {
    txHash: "a".repeat(64), owner: Keypair.random().publicKey(), marketId: "1", side: "Yes", action: "Buy",
    usdc: "20000000", shares: "20000000", ledger: 10, observedAt: 1_000, source: "wallet", vault, ...overrides,
  };
}

test("average-cost accounting releases proportional cost on sells", () => {
  const first = trade({ txHash: "1".repeat(64), usdc: "10000000", shares: "10000000", observedAt: 100 });
  const second = trade({ txHash: "2".repeat(64), usdc: "20000000", shares: "10000000", observedAt: 200 });
  let book = costBookFromTrades([second, first]);
  assert.deepEqual(book["1"], { yesCost: "30000000", noCost: "0", yesShares: "20000000", noShares: "0", updatedAt: 200_000 });
  book = applyTradeToBook(book, trade({ txHash: "3".repeat(64), action: "Sell", usdc: "5000000", shares: "5000000", observedAt: 300 }));
  assert.equal(book["1"].yesCost, "22500000");
  assert.equal(book["1"].yesShares, "15000000");
  assert.equal(book["1"].updatedAt, 300_000);
});

test("selling more than held clamps to the open position", () => {
  let book = applyTradeToBook({}, trade({ usdc: "10000000", shares: "10000000", observedAt: 100 }));
  book = applyTradeToBook(book, trade({ action: "Sell", usdc: "50000000", shares: "50000000", observedAt: 200 }));
  assert.equal(book["1"].yesCost, "0");
  assert.equal(book["1"].yesShares, "0");
});

test("cost book keeps Yes and No sides independent", () => {
  const book = costBookFromTrades([
    trade({ txHash: "1".repeat(64), side: "Yes", usdc: "10000000", shares: "10000000" }),
    trade({ txHash: "2".repeat(64), side: "No", usdc: "5000000", shares: "5000000" }),
  ]);
  assert.equal(book["1"].yesCost, "10000000");
  assert.equal(book["1"].noCost, "5000000");
});

async function database(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "verdict-portfolio-"));
  const path = join(directory, "markets.sqlite");
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const journal = new Journal(path);
  journal.bindVault(vault);
  return journal;
}

test("portfolio trades are idempotent and scoped to the active vault", async (t) => {
  const journal = await database(t);
  const row = trade();
  assert.equal(journal.recordPortfolioTrade(row), true);
  assert.equal(journal.recordPortfolioTrade({ ...row, usdc: "99999999" }), false);
  assert.deepEqual(journal.listPortfolioTrades(row.owner), [row]);
  assert.equal(journal.listPortfolioTrades(Keypair.random().publicKey()).length, 0);
  assert.throws(() => journal.recordPortfolioTrade({ ...row, vault: StrKey.encodeContract(new Uint8Array(32).fill(8)) }));
  journal.close();
});

test("migrating the vault keeps verified trade history while old markets reset", async (t) => {
  const journal = await database(t);
  const row = trade();
  journal.recordPortfolioTrade(row);
  const nextVault = StrKey.encodeContract(new Uint8Array(32).fill(8));
  const summary = journal.migrateVault(nextVault);
  assert.equal(summary.changed, true);
  assert.equal(journal.listPortfolioTrades(row.owner).length, 0);
  assert.equal(journal.recordPortfolioTrade({ ...row, vault: nextVault }), true);
  assert.equal(journal.listPortfolioTrades(row.owner).length, 1);
  journal.close();
});

function buildEnvelope(operation: xdr.Operation, source: string) {
  const account = new (class { })() as never;
  void account;
  return new TransactionBuilder({ accountId: () => source, sequenceNumber: () => "1", incrementSequenceNumber: () => {} } as never,
    { fee: "100", networkPassphrase: Networks.TESTNET }).addOperation(operation).setTimeout(180).build();
}

function receiptFor(tx: Transaction, options: { returnValue?: xdr.ScVal; meta?: xdr.TransactionMeta; createdAt?: number; ledger?: number } = {}): TradeReceipt {
  return {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    envelopeXdr: tx.toEnvelope(),
    resultMetaXdr: options.meta ?? xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(), operations: [], txChangesBefore: [], txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events: [],
        returnValue: options.returnValue ?? xdr.ScVal.scvVoid(), diagnosticEvents: [] }),
    })),
    returnValue: options.returnValue,
    ledger: options.ledger ?? 100,
    createdAt: options.createdAt ?? 1_700_000_000,
  };
}

function contractDataChange(key: xdr.ScVal, value: xdr.ScVal, state: "state" | "updated" | "created" = "updated") {
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100, ext: xdr.LedgerEntryExt.v0(),
    data: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(), contract: Address.fromString(vault).toScAddress(), key,
      durability: xdr.ContractDataDurability.persistent, val: value,
    })),
  });
  if (state === "state") return xdr.LedgerEntryChange.ledgerEntryState(entry);
  if (state === "created") return xdr.LedgerEntryChange.ledgerEntryCreated(entry);
  return xdr.LedgerEntryChange.ledgerEntryUpdated(entry);
}

function mapOf(fields: Record<string, xdr.ScVal>) {
  return xdr.ScVal.scvMap(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}

function positionKey(owner: string, id: bigint) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Position"), stellarAddress(owner), u64(id)]);
}

function marketKey(id: bigint) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Market"), u64(id)]);
}

test("direct buy receipts are verified from the signed envelope", () => {
  const owner = Keypair.random().publicKey();
  const contract = new Contract(vault);
  const operation = contract.call("buy", stellarAddress(owner), u64(5), variant("Yes"), i128(20_000_000n), i128(1n));
  const tx = buildEnvelope(operation, owner);
  const receipt = receiptFor(tx, { returnValue: i128(18_000_000n) });
  const verified = verifyTradeReceipt({ txHash: Buffer.from(tx.hash()).toString("hex"), owner, vault, receipt });
  assert.equal(verified.action, "Buy");
  assert.equal(verified.side, "Yes");
  assert.equal(verified.marketId, "5");
  assert.equal(verified.usdc, "20000000");
  assert.equal(verified.shares, "18000000");
  assert.equal(verified.source, "wallet");
});

test("operator sell receipts are attributed to Telegram", () => {
  const owner = Keypair.random().publicKey();
  const operation = new Contract(vault).call("sell_for", stellarAddress(operator), stellarAddress(owner),
    u64(2), variant("No"), i128(9_000_000n), i128(1n));
  const tx = buildEnvelope(operation, operator);
  const receipt = receiptFor(tx, { returnValue: i128(4_500_000n) });
  const verified = verifyTradeReceipt({ txHash: Buffer.from(tx.hash()).toString("hex"), owner, vault, operator, receipt });
  assert.equal(verified.source, "telegram");
  assert.equal(verified.action, "Sell");
  assert.equal(verified.side, "No");
  assert.equal(verified.usdc, "4500000");
  assert.equal(verified.shares, "9000000");
});

test("smart-account execute receipts derive shares from vault metadata", () => {
  const id = 5n;
  const smart = new Contract(smartOwner);
  const nested = [stellarAddress(smartOwner), u64(id), variant("Yes"), i128(20_000_000n), i128(1n)];
  const operation = smart.call("execute", stellarAddress(vault), xdr.ScVal.scvSymbol("buy"), xdr.ScVal.scvVec(nested));
  const tx = buildEnvelope(operation, operator);
  const oldPosition = mapOf({ yes: i128(0n), no: i128(0n), claimed: xdr.ScVal.scvBool(false) });
  const newPosition = mapOf({ yes: i128(18_000_000n), no: i128(0n), claimed: xdr.ScVal.scvBool(false) });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
    ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], txChangesAfter: [], events: [], diagnosticEvents: [],
    sorobanMeta: null,
    operations: [new xdr.OperationMetaV2({
      ext: xdr.ExtensionPoint.v0(), events: [],
      changes: [
        contractDataChange(positionKey(smartOwner, id), oldPosition, "state"),
        contractDataChange(positionKey(smartOwner, id), newPosition, "updated"),
      ],
    })],
  }));
  const receipt = receiptFor(tx, { meta });
  const verified = verifyTradeReceipt({ txHash: Buffer.from(tx.hash()).toString("hex"), owner: smartOwner, vault, receipt });
  assert.equal(verified.source, "passkey");
  assert.equal(verified.shares, "18000000");
  assert.equal(verified.usdc, "20000000");
  assert.equal(verified.action, "Buy");
});

test("verification rejects wrong owners, wrong vaults, failed receipts, and missing results", () => {
  const owner = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();
  const operation = new Contract(vault).call("buy", stellarAddress(owner), u64(1), variant("Yes"), i128(10_000_000n), i128(1n));
  const tx = buildEnvelope(operation, owner);
  const hash = Buffer.from(tx.hash()).toString("hex");
  const good = receiptFor(tx, { returnValue: i128(5_000_000n) });
  assert.throws(() => verifyTradeReceipt({ txHash: hash, owner: other, vault, receipt: good }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "wrong-owner");
  assert.throws(() => verifyTradeReceipt({ txHash: hash, owner, vault: StrKey.encodeContract(new Uint8Array(32).fill(4)), receipt: good }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "wrong-vault");
  assert.throws(() => verifyTradeReceipt({ txHash: hash, owner, vault,
    receipt: { ...good, status: "FAILED" } as unknown as TradeReceipt }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "failed-transaction");
  assert.throws(() => verifyTradeReceipt({ txHash: hash, owner, vault, receipt: receiptFor(tx) }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "missing-result");
});

test("verification rejects malformed or mismatched hashes", () => {
  const owner = Keypair.random().publicKey();
  const tx = buildEnvelope(new Contract(vault).call("stake", stellarAddress(owner), u64(1), variant("Yes"), i128(10_000_000n)), owner);
  const receipt = receiptFor(tx);
  assert.throws(() => verifyTradeReceipt({ txHash: "not-a-hash", owner, vault, receipt }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "invalid-hash");
  assert.throws(() => verifyTradeReceipt({ txHash: "f".repeat(64), owner, vault, receipt }),
    (error: unknown) => error instanceof TradeVerificationError && error.code === "hash-mismatch");
});
