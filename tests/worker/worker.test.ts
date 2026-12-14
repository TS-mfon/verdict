import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalTerms, type MarketTerms } from "../../src/lib/terms";
import { Journal, sha256, type MarketData, type Settlement, type SignedTransaction, type WithdrawalData } from "../../src/server/journal";
import { PredictionWorker, type WorkerDependencies } from "../../src/server/worker";

test("worker restarts from signed GenLayer and Stellar transactions and settles only after a success receipt", async () => {
  const terms: MarketTerms = {
    version: 1, question: "Did it rain?", source_kind: "official", source_url: "https://example.org/events/17",
    source_event_id: "17", resolution_rule: `YES if there was rain. ${"Read the source. ".repeat(425)}`,
    void_rule: `VOID if cancelled. ${"Suspect reports remain pending. ".repeat(24)}`,
    closes_at: 100, resolves_at: 110, resolve_by: 220,
  };
  const canonical = canonicalTerms(terms);
  const market: MarketData = {
    id: "1", creator: "owner", kind: "Pooled", termsHash: sha256(canonical), closesAt: 100, resolvesAt: 110, resolveBy: 220,
  };
  const genlayerTx = "aa".repeat(32);
  const settlementTx = "bb".repeat(32);
  const evidence = '{"status":"finalized"}';
  const result = { outcome: "NO", genlayerTx, settlementTx, evidenceHash: sha256(evidence) } as const;
  const signedGenlayer: SignedTransaction = { hash: `0x${genlayerTx}`, raw: "genlayer", nonce: 7 };
  const repricedGenlayer = { hash: `0x${"77".repeat(32)}`, raw: "0x77", nonce: 7 } as const;
  const signedStellar: SignedTransaction = { hash: settlementTx, raw: "stellar", expiresAt: 215 };
  const signedFinalization: SignedTransaction = { hash: `0x${"cc".repeat(32)}`, raw: "finalize", nonce: 8 };
  const sent: string[] = [];
  let now = 120_000;
  let admitted = false;
  let canFinalize = false;
  let finalized = false;
  let finalOutcome: "NO" | "PENDING" = "PENDING";
  let confirmed = false;
  let attempts = 0;
  const dependencies: WorkerDependencies = {
    stellar: {
      vault: "vault", scan: async () => undefined, ledgerTime: async () => 120, market: async () => ({ data: market }),
      prepareSettlement: async () => signedStellar,
      sendSettlement: async (_market, tx) => { sent.push(tx.raw); },
      settlementReceipt: async () => confirmed ? result : undefined,
      prepareVoid: async () => { throw new Error("Unexpected refund"); },
      sendVoid: async () => { throw new Error("Unexpected refund"); },
      voidReceipt: async () => { throw new Error("Unexpected refund"); },
      sourceMessages: async () => [], burnCommitment: () => { throw new Error("Unexpected burn"); },
    },
    genlayer: {
      prepareResolution: async () => { attempts += 1; return signedGenlayer; },
      send: async (tx) => {
        sent.push(tx.raw);
        if (sent.length === 1) throw new Error("Transient submission timeout");
      },
      admission: async (tx) => admitted && tx.hash === signedGenlayer.hash ? { state: "admitted", protocolId: genlayerTx } : { state: "pending" },
      recoverEnvelope: async () => ({ state: "replacement", transaction: repricedGenlayer }),
      resolution: async () => finalized ? { state: "finalized", outcome: finalOutcome, evidence, evidenceHash: result.evidenceHash }
        : { state: "pending", canFinalize },
      prepareFinalization: async () => signedFinalization, envelope: async () => undefined,
    },
    destinations: new Map(), now: () => now, log: () => undefined,
  };
  const directory = mkdtempSync(join(tmpdir(), "prediction-worker-"));
  try {
    const path = join(directory, "ledger.sqlite");
    let journal = new Journal(path);
    journal.putTerms(market.termsHash, canonical);
    journal.ingest([{ kind: "market", data: market }], { ledger: 1 });
    await new PredictionWorker(journal, dependencies).tick();
    assert.deepEqual(sent, ["genlayer"]);
    journal.close();

    journal = new Journal(path);
    const worker = new PredictionWorker(journal, dependencies);
    now += 60_000;
    await worker.tick();
    assert.deepEqual(sent, ["genlayer", "genlayer"]);
    assert.equal(attempts, 1);
    now += 60_000;
    await worker.tick();
    assert.deepEqual(sent, ["genlayer", "genlayer", repricedGenlayer.raw]);
    admitted = true;
    await worker.tick();
    await worker.tick();
    assert.deepEqual(sent, ["genlayer", "genlayer", repricedGenlayer.raw]);
    canFinalize = true;
    await worker.tick();
    await worker.tick();
    assert.deepEqual(sent, ["genlayer", "genlayer", repricedGenlayer.raw, "finalize", "finalize"]);
    assert.equal(journal.listMarkets()[0].state, "AWAITING_RESOLUTION");
    finalized = true;
    await worker.tick();
    assert.equal(journal.markets()[0].retryAt, now + 60_000);
    now += 59_999;
    await worker.tick();
    assert.equal(attempts, 1);
    now += 1;
    finalOutcome = "NO";
    await worker.tick();
    assert.equal(attempts, 2);
    await worker.tick();
    await worker.tick();
    await worker.tick();
    assert.equal(journal.listMarkets()[0].state, "AWAITING_SETTLEMENT");
    assert.deepEqual(sent, ["genlayer", "genlayer", repricedGenlayer.raw, "finalize", "finalize", "genlayer", "stellar"]);
    confirmed = true;
    await worker.tick();
    assert.equal(journal.listMarkets()[0].state, "SETTLED");
    assert.equal(journal.listMarkets()[0].settlementTx, settlementTx);
    journal.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function idleDependencies(stellar: Partial<WorkerDependencies["stellar"]> = {}): WorkerDependencies {
  const unexpected = () => { throw new Error("Unexpected worker action"); };
  return {
    stellar: {
      vault: "vault", scan: async () => undefined, ledgerTime: unexpected, market: unexpected, prepareSettlement: unexpected,
      settlementReceipt: unexpected, sendSettlement: unexpected, prepareVoid: unexpected, voidReceipt: unexpected,
      sendVoid: unexpected, sourceMessages: unexpected, burnCommitment: unexpected,
      ...stellar,
    },
    genlayer: {
      prepareResolution: unexpected, admission: unexpected, resolution: unexpected, send: unexpected,
      prepareFinalization: unexpected, envelope: unexpected, recoverEnvelope: unexpected,
    },
    destinations: new Map(), now: () => 120_000, log: unexpected,
  };
}

const timedMarket: MarketData = { id: "1", creator: "curator", kind: "Amm", termsHash: "ab".repeat(32), closesAt: 100, resolvesAt: 120, resolveBy: 200 };

test("an indexed market can reconcile a live timeout settlement after its deadline when the event scan is behind", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  journal.ingest([{ kind: "market", data: timedMarket }], { ledger: 1 });
  const confirmed: Settlement = { outcome: "VOID" };
  const worker = new PredictionWorker(journal, idleDependencies({
    ledgerTime: async () => timedMarket.resolveBy + 1,
    market: async () => ({ data: timedMarket, settlement: confirmed }),
  }));
  await worker.tick();
  assert.deepEqual(journal.listMarkets(), [{ ...timedMarket, ...confirmed, state: "SETTLED" }]);
});

test("the worker submits a refund after the published deadline instead of leaving the market unresolved", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const refund = { hash: "56".repeat(32), raw: "signed refund", expiresAt: timedMarket.resolveBy + 60 };
  let confirmed = false;
  const sent: string[] = [];
  journal.ingest([{ kind: "market", data: timedMarket }], { ledger: 1 });
  const worker = new PredictionWorker(journal, idleDependencies({
    ledgerTime: async () => timedMarket.resolveBy + 1,
    market: async () => ({ data: timedMarket }),
    prepareVoid: async () => refund,
    sendVoid: async (_market, tx) => { sent.push(tx.hash); },
    voidReceipt: async (_market, tx) => {
      assert.equal(tx.hash, refund.hash);
      return confirmed ? { outcome: "VOID", settlementTx: refund.hash } : undefined;
    },
  }));
  await worker.tick();
  assert.equal(journal.markets()[0].voided?.hash, refund.hash);
  assert.deepEqual(sent, [refund.hash]);
  confirmed = true;
  await worker.tick();
  assert.equal(journal.listMarkets()[0].state, "SETTLED");
  assert.equal(journal.listMarkets()[0].outcome, "VOID");
  assert.equal(journal.listMarkets()[0].settlementTx, refund.hash);
});

test("the worker checks the signed settlement receipt before retiring an expired envelope", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const evidence = '{"status":"finalized"}';
  const resolution = { outcome: "YES", genlayerTx: "cd".repeat(32), evidence, evidenceHash: sha256(evidence) } as const;
  const signed = { hash: "12".repeat(32), raw: "signed transaction", expiresAt: timedMarket.resolveBy - 1 };
  journal.ingest([{ kind: "market", data: timedMarket }], { ledger: 1 });
  journal.updateMarket(timedMarket.id, { state: "AWAITING_SETTLEMENT", resolution, settlement: signed });
  const worker = new PredictionWorker(journal, idleDependencies({
    ledgerTime: async () => timedMarket.resolveBy + 1,
    market: async () => ({ data: timedMarket }),
    settlementReceipt: async (_market, tx) => {
      assert.equal(tx.hash, signed.hash);
      const { evidence: _evidence, ...proof } = resolution;
      return { ...proof, settlementTx: signed.hash };
    },
  }));
  await worker.tick();
  const [stored] = journal.listMarkets();
  assert.equal(stored.state, "SETTLED");
  assert.equal(stored.settlementTx, signed.hash);
  assert.equal(stored.evidence, evidence);
});

test("a mined GenLayer finalization releases the signer while its outcome is still indexing", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = canonicalTerms({
    version: 1, question: "Did it rain?", source_kind: "official", source_url: "https://example.org/events/17",
    source_event_id: "17", resolution_rule: "YES if it rained. NO if it did not rain.", void_rule: "VOID if the event is canceled.",
    closes_at: timedMarket.closesAt, resolves_at: timedMarket.resolvesAt, resolve_by: timedMarket.resolveBy,
  });
  const first = { ...timedMarket, termsHash: sha256(terms) };
  const second = { ...first, id: "2" };
  const transaction = { hash: `0x${"12".repeat(32)}`, raw: "signed envelope", nonce: 1 };
  const finalization = { hash: `0x${"34".repeat(32)}`, raw: "signed finalization", nonce: 2 };
  journal.putTerms(first.termsHash, terms);
  journal.ingest([{ kind: "market", data: first }, { kind: "market", data: second }], { ledger: 1 });
  journal.updateMarket(first.id, { state: "AWAITING_RESOLUTION", attempt: { id: "first", tx: transaction, protocolId: "ab".repeat(32), finalization } });
  const pending = idleDependencies({ ledgerTime: async () => first.resolvesAt, market: async (id) => ({ data: { ...first, id } }) });
  const sent: string[] = [];
  const worker = new PredictionWorker(journal, { ...pending, genlayer: {
    ...pending.genlayer,
    resolution: async () => ({ state: "pending", canFinalize: false }),
    envelope: async ({ hash }) => {
      assert.equal(hash, finalization.hash);
      return { status: "success" } as Awaited<ReturnType<typeof pending.genlayer.envelope>>;
    },
    prepareResolution: async () => ({ ...transaction, nonce: 3 }),
    send: async (signed) => { sent.push(signed.hash); },
  } });
  await worker.tick();
  assert.equal(journal.markets()[0].attempt?.finalization?.nonceWasConsumed, true);
  assert.equal(journal.markets()[0].state, "AWAITING_RESOLUTION");
  assert.equal(journal.markets()[1].state, "AWAITING_RESOLUTION");
  assert.deepEqual(sent, [transaction.hash]);
});

test("a consumed GenLayer nonce without an admission receipt starts a fresh attempt", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = canonicalTerms({
    version: 1, question: "Did it rain?", source_kind: "official", source_url: "https://example.org/events/17",
    source_event_id: "17", resolution_rule: "YES if it rained. NO if it did not rain.", void_rule: "VOID if the event is canceled.",
    closes_at: timedMarket.closesAt, resolves_at: timedMarket.resolvesAt, resolve_by: timedMarket.resolveBy,
  });
  const market = { ...timedMarket, termsHash: sha256(terms) };
  const stale = { hash: `0x${"12".repeat(32)}`, raw: "stale envelope", nonce: 4, preparedAt: -1_000 };
  const fresh = { hash: `0x${"34".repeat(32)}`, raw: "fresh envelope", nonce: 5 };
  const sent: string[] = [];
  let now = 120_000;
  journal.putTerms(market.termsHash, terms);
  journal.ingest([{ kind: "market", data: market }], { ledger: 1 });
  journal.updateMarket(market.id, { state: "AWAITING_RESOLUTION", attempt: { id: "stale", tx: stale } });
  const base = idleDependencies({ ledgerTime: async () => market.resolvesAt, market: async () => ({ data: market }) });
  const worker = new PredictionWorker(journal, { ...base, now: () => now, genlayer: {
    ...base.genlayer,
    admission: async () => ({ state: "pending" }),
    recoverEnvelope: async () => ({ state: "advanced" }),
    prepareResolution: async () => fresh,
    send: async (signed) => { sent.push(signed.raw); },
  } });

  await worker.tick();
  assert.equal(journal.markets()[0].attempt, undefined);
  assert.match(journal.markets()[0].error ?? "", /nonce advanced/i);
  assert.deepEqual(sent, []);

  now += 20_000;
  await worker.tick();
  assert.equal(journal.markets()[0].attempt?.tx.raw, fresh.raw);
  assert.deepEqual(sent, [fresh.raw]);
});

test("a finalized undetermined GenLayer review is terminal until the refund deadline", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = canonicalTerms({
    version: 1, question: "Did it rain?", source_kind: "official", source_url: "https://example.org/events/17",
    source_event_id: "17", resolution_rule: "YES if it rained. NO if it did not rain.", void_rule: "VOID if the event is canceled.",
    closes_at: timedMarket.closesAt, resolves_at: timedMarket.resolvesAt, resolve_by: timedMarket.resolveBy,
  });
  const market = { ...timedMarket, termsHash: sha256(terms) };
  const attempt = { id: "review-1", tx: { hash: `0x${"12".repeat(32)}`, raw: "signed resolution", nonce: 1 }, protocolId: "ab".repeat(32) };
  let ledgerTime = market.resolvesAt;
  let refundPrepared = false;
  const base = idleDependencies({
    ledgerTime: async () => ledgerTime,
    market: async () => ({ data: market }),
    prepareVoid: async () => {
      refundPrepared = true;
      return { hash: "56".repeat(32), raw: "signed refund", expiresAt: market.resolveBy + 60 };
    },
    sendVoid: async () => undefined,
    voidReceipt: async () => undefined,
  });
  const worker = new PredictionWorker(journal, { ...base, genlayer: {
    ...base.genlayer,
    resolution: async () => ({ state: "failed" }),
    prepareResolution: async () => { throw new Error("Undetermined reviews must not be retried"); },
  } });
  journal.putTerms(market.termsHash, terms);
  journal.ingest([{ kind: "market", data: market }], { ledger: 1 });
  journal.updateMarket(market.id, { state: "AWAITING_RESOLUTION", attempt });

  await worker.tick();
  assert.equal(journal.markets()[0].state, "UNDETERMINED");
  assert.equal(journal.markets()[0].attempt, undefined);
  assert.match(journal.markets()[0].error ?? "", /terminal/i);
  assert.equal(refundPrepared, false);

  await worker.tick();
  assert.equal(journal.markets()[0].state, "UNDETERMINED");
  assert.equal(refundPrepared, false);

  ledgerTime = market.resolveBy;
  await worker.tick();
  assert.equal(refundPrepared, true);
  assert.equal(journal.markets()[0].state, "AWAITING_SETTLEMENT");
});

test("an RPC error retains its diagnostic message while redacting request details", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const lines: string[] = [];
  const dependencies = idleDependencies({ scan: async () => {
    throw { code: -32000, message: `RPC history is unavailable at https://example.org/rpc/credential ${"ab".repeat(64)}\nDiscarded details` };
  } });
  await new PredictionWorker(journal, { ...dependencies, log: (value) => lines.push(value) }).tick();
  assert.deepEqual(lines, ["Stellar event scan: RPC history is unavailable at [RPC URL] [transaction data]"]);
});

test("worker logs redact Stellar secrets, hashes, and transaction data", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const lines: string[] = [];
  const secret = Keypair.random().secret();
  const dependencies = idleDependencies({ scan: async () => {
    throw new Error(`signing failed for ${secret} hash ${"cd".repeat(32)}`);
  } });
  await new PredictionWorker(journal, { ...dependencies, log: (value) => lines.push(value) }).tick();
  assert.deepEqual(lines, ["Stellar event scan: signing failed for [stellar secret] hash [transaction data]"]);
});

test("a withdrawal backlog processes at most 32 entries per tick", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const withdrawals: WithdrawalData[] = Array.from({ length: 40 }, (_, index) => ({
    id: (index + 1).toString(16).padStart(2, "0").repeat(32),
    owner: "G" + "A".repeat(55),
    amount: "20000000",
    destinationDomain: 6,
    recipient: "0x" + (index + 1).toString(16).padStart(2, "0").repeat(32),
    maxFee: "0",
    sourceTxHash: (index + 100).toString(16).padStart(2, "0").repeat(32),
  }));
  journal.ingest(withdrawals.map(data => ({ kind: "withdrawal" as const, data })), { ledger: 1 });
  let messages = 0;
  const dependencies = idleDependencies({
    burnCommitment: () => ({ amount: 1n } as never),
    sourceMessages: async () => { messages += 1; return []; },
  });
  dependencies.now = () => 1;
  dependencies.log = () => undefined;
  await new PredictionWorker(journal, dependencies).tick();
  assert.equal(messages, 32);
});

test("a withdrawal pass reads the journal once instead of once per withdrawal", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const withdrawals: WithdrawalData[] = Array.from({ length: 12 }, (_, index) => ({
    id: (index + 1).toString(16).padStart(2, "0").repeat(32),
    owner: "G" + "A".repeat(55),
    amount: "20000000",
    destinationDomain: 6,
    recipient: "0x" + (index + 1).toString(16).padStart(2, "0").repeat(32),
    maxFee: "0",
    sourceTxHash: (index + 20).toString(16).padStart(2, "0").repeat(32),
  }));
  journal.ingest(withdrawals.map(data => ({ kind: "withdrawal" as const, data })), { ledger: 1 });
  for (const withdrawal of withdrawals) journal.updateWithdrawal(withdrawal, { retryAt: 120_001 });
  const original = journal.withdrawals.bind(journal);
  let reads = 0;
  journal.withdrawals = () => { reads += 1; return original(); };
  await new PredictionWorker(journal, idleDependencies()).tick();
  assert.equal(reads, 1);
});
