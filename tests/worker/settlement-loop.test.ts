import assert from "node:assert/strict";
import test from "node:test";
import { canonicalTerms, type MarketTerms } from "../../src/lib/terms";
import { Journal, sha256, type MarketData, type Settlement, type WithdrawalData } from "../../src/server/journal";
import { PredictionWorker, type WorkerDependencies, type WorkerSleep } from "../../src/server/worker";

const vault = "vault";
const evidence = '{"status":"resolved","payouts":{"YES":"1","NO":"0"}}';
const evidenceHash = sha256(evidence);
const genlayerProtocol = "ab".repeat(32);
const settlementHash = "cd".repeat(32);
const genlayerSigned = { hash: `0x${"11".repeat(32)}`, raw: "genlayer-resolution", nonce: 1 };
const stellarSigned = { hash: settlementHash, raw: "stellar-settlement", expiresAt: 910 };

function termsFor(resolvesAt: number): MarketTerms {
  return {
    version: 1, question: "Did the source resolve yes?", source_kind: "polymarket",
    source_url: "https://gamma-api.polymarket.com/markets/123", source_event_id: "123",
    resolution_rule: "Use the finalized source result.", void_rule: "Refund if the source does not finalize.",
    closes_at: resolvesAt, resolves_at: resolvesAt, resolve_by: resolvesAt + 880,
  };
}

function marketFor(terms: MarketTerms, id = "1"): MarketData {
  return {
    id, creator: "curator", kind: "Amm", termsHash: sha256(canonicalTerms(terms)),
    closesAt: terms.closes_at, resolvesAt: terms.resolves_at, resolveBy: terms.resolve_by,
  };
}

function seed(journal: Journal, market: MarketData, terms: MarketTerms) {
  journal.putTerms(market.termsHash, canonicalTerms(terms));
  journal.ingest([{ kind: "market", data: market }], { ledger: 1 });
}

function lifecycleWorker(journal: Journal, market: MarketData, clock: { now: number }, options: {
  admissionPolls?: number; resolutionPolls?: number; reverts?: number;
} = {}) {
  const sent: string[] = [];
  let admissions = 0;
  let resolutions = 0;
  let reverts = options.reverts ?? 0;
  let admissionPolls = 0;
  let resolutionPolls = 0;
  let receiptPolls = 0;
  const dependencies: WorkerDependencies = {
    stellar: {
      vault, scan: async () => undefined, ledgerTime: async () => Math.floor(clock.now / 1_000),
      market: async () => ({ data: market }),
      prepareSettlement: async () => stellarSigned,
      sendSettlement: async (_market, tx) => { sent.push(tx.raw); },
      settlementReceipt: async (_market, tx): Promise<Settlement | undefined> => {
        receiptPolls += 1;
        return receiptPolls >= 2 ? {
          outcome: "YES", genlayerTx: genlayerProtocol, evidenceHash, settlementTx: tx.hash,
        } : undefined;
      },
      prepareVoid: async () => { throw new Error("Unexpected refund"); },
      sendVoid: async () => { throw new Error("Unexpected refund"); },
      voidReceipt: async () => { throw new Error("Unexpected refund"); },
      sourceMessages: async () => [], burnCommitment: () => { throw new Error("Unexpected burn"); },
    },
    genlayer: {
      prepareResolution: async () => { admissions += 1; return genlayerSigned; },
      send: async (tx) => { sent.push(tx.raw); },
      admission: async () => {
        if (!options.admissionPolls) return { state: "admitted" as const, protocolId: genlayerProtocol };
        admissionPolls += 1;
        return admissionPolls > options.admissionPolls
          ? { state: "admitted" as const, protocolId: genlayerProtocol }
          : { state: "pending" as const };
      },
      resolution: async () => {
        if (reverts > 0) {
          reverts -= 1;
          return { state: "reverted" as const };
        }
        if (!options.resolutionPolls) {
          resolutions += 1;
          return { state: "finalized" as const, outcome: "YES" as const, evidence, evidenceHash };
        }
        resolutionPolls += 1;
        if (resolutionPolls <= options.resolutionPolls) return { state: "pending" as const, canFinalize: false };
        resolutions += 1;
        return { state: "finalized" as const, outcome: "YES" as const, evidence, evidenceHash };
      },
      prepareFinalization: async () => { throw new Error("StudioNext finalizes without a second envelope"); },
      envelope: async () => undefined,
      recoverEnvelope: async () => { throw new Error("Unexpected recovery"); },
    },
    destinations: new Map(), now: () => clock.now, log: () => undefined,
  };
  return {
    worker: new PredictionWorker(journal, dependencies),
    sent,
    stats: () => ({ attempts: admissions, resolutions }),
  };
}

test("one settlement window completes GenLayer review, admission, finalization, and Stellar settlement within five minutes", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 123_000 };
  const { worker, sent, stats } = lifecycleWorker(journal, market, clock, { admissionPolls: 2, resolutionPolls: 2 });
  const sleeps: number[] = [];
  const sleep: WorkerSleep = async (milliseconds) => { sleeps.push(milliseconds); clock.now += milliseconds; };
  const startedAt = clock.now;
  const result = await worker.settleWindow({ deadline: startedAt + 270_000, sleep, pollMs: 3_000 });
  assert.equal(result.complete, true);
  assert.equal(result.due, 0);
  assert.ok(clock.now - startedAt < 5 * 60_000, "settlement must finish inside the five-minute SLA");
  const [settled] = journal.markets();
  assert.equal(settled.state, "SETTLED");
  assert.equal(settled.outcome, "YES");
  assert.equal(settled.genlayerTx, genlayerProtocol);
  assert.equal(settled.settlementTx, settlementHash);
  assert.equal(settled.evidence, evidence);
  assert.equal(settled.pendingChecks, undefined);
  assert.ok(sent.includes("genlayer-resolution"));
  assert.ok(sent.includes("stellar-settlement"));
  assert.equal(stats().resolutions, 1);
  assert.ok(sleeps.every((value) => value === 3_000), "active review polls every three seconds");
});

test("a PENDING source is retried quickly inside the SLA window and then backs off to protect GenLayer", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 120_000 };
  const sent: string[] = [];
  let protocolId = "ef".repeat(32);
  const dependencies: WorkerDependencies = {
    stellar: {
      vault, scan: async () => undefined, ledgerTime: async () => Math.floor(clock.now / 1_000),
      market: async () => ({ data: market }), prepareSettlement: async () => { throw new Error("not reached"); },
      settlementReceipt: async () => undefined, sendSettlement: async () => undefined,
      prepareVoid: async () => { throw new Error("not reached"); }, sendVoid: async () => undefined,
      voidReceipt: async () => undefined, sourceMessages: async () => [], burnCommitment: () => { throw new Error("unexpected"); },
    },
    genlayer: {
      prepareResolution: async () => ({ hash: `0x${"22".repeat(32)}`, raw: "pending-review", nonce: 1 }),
      send: async (tx) => { sent.push(tx.raw); },
      admission: async ({ hash }) => ({ state: "admitted" as const, protocolId: hash32Hex(hash) }),
      resolution: async () => ({ state: "finalized" as const, outcome: "PENDING" as const, evidence, evidenceHash }),
      prepareFinalization: async () => { throw new Error("not reached"); }, envelope: async () => undefined,
      recoverEnvelope: async () => { throw new Error("not reached"); },
    },
    destinations: new Map(), now: () => clock.now, log: () => undefined,
  };
  const worker = new PredictionWorker(journal, dependencies);
  const delays: number[] = [];
  for (let check = 1; check <= 7; check += 1) {
    let current = journal.markets()[0];
    while ((current.pendingChecks ?? 0) < check) {
      if (current.retryAt !== undefined && current.retryAt > clock.now) clock.now = current.retryAt;
      await worker.tick();
      current = journal.markets()[0];
    }
    delays.push((current.retryAt ?? 0) - clock.now);
  }
  assert.deepEqual(delays, [30_000, 30_000, 30_000, 60_000, 120_000, 240_000, 300_000]);
  assert.equal(journal.markets()[0].state, "AWAITING_RESOLUTION");
  assert.ok(sent.length >= 7);
  void protocolId;
});

function hash32Hex(value: string) {
  return value.startsWith("0x") ? value.slice(2) : value;
}

test("closed markets settle before an outbound withdrawal backlog is processed", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const withdrawal: WithdrawalData = {
    id: "01".repeat(32), owner: "G" + "A".repeat(55), amount: "20000000", destinationDomain: 6,
    recipient: "0x" + "02".repeat(32), maxFee: "0", sourceTxHash: "03".repeat(32),
  };
  journal.ingest([{ kind: "withdrawal", data: withdrawal }], { ledger: 1 });
  const order: string[] = [];
  const clock = { now: 120_000 };
  const dependencies: WorkerDependencies = {
    stellar: {
      vault, scan: async () => undefined, ledgerTime: async () => Math.floor(clock.now / 1_000),
      market: async () => { order.push("market"); return { data: market }; },
      prepareSettlement: async () => { throw new Error("not reached"); }, settlementReceipt: async () => undefined,
      sendSettlement: async () => undefined, prepareVoid: async () => { throw new Error("not reached"); },
      sendVoid: async () => undefined, voidReceipt: async () => undefined,
      sourceMessages: async () => { throw new Error("withdrawal probe"); },
      burnCommitment: () => { order.push("withdrawal"); return {} as never; },
    },
    genlayer: {
      prepareResolution: async () => genlayerSigned, send: async () => undefined,
      admission: async () => ({ state: "pending" as const }), resolution: async () => { throw new Error("not reached"); },
      prepareFinalization: async () => { throw new Error("not reached"); }, envelope: async () => undefined,
      recoverEnvelope: async () => { throw new Error("not reached"); },
    },
    destinations: new Map(), now: () => clock.now, log: () => undefined,
  };
  await new PredictionWorker(journal, dependencies).tick();
  assert.deepEqual(order, ["market", "withdrawal"]);
});

test("the close watcher sleeps until an approaching resolution time, then settles inside one runner", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 100_000 };
  const { worker } = lifecycleWorker(journal, market, clock);
  const sleeps: number[] = [];
  const sleep: WorkerSleep = async (milliseconds) => { sleeps.push(milliseconds); clock.now += milliseconds; };
  const result = await worker.watchWindow({ deadline: clock.now + 600_000, horizonMs: 360_000, sleep });
  assert.equal(result.handled, 1);
  assert.equal(result.due, 0);
  assert.equal(sleeps[0], 23_000, "wait until 3 seconds after the market resolves_at");
  assert.equal(journal.markets()[0].state, "SETTLED");
  assert.ok(clock.now - 100_000 < 120_000, "waking for the next close avoids an idle five-minute cycle");
});

test("the close watcher exits immediately when no market closes inside its horizon", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(10_000);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 100_000 };
  const { worker } = lifecycleWorker(journal, market, clock);
  let sleeps = 0;
  const result = await worker.watchWindow({
    deadline: clock.now + 600_000, horizonMs: 360_000,
    sleep: async (milliseconds) => { sleeps += 1; clock.now += milliseconds; },
  });
  assert.deepEqual(result, { handled: 0, due: 0 });
  assert.equal(sleeps, 0);
  assert.equal(journal.markets()[0].state, "OPEN");
});

test("the close watcher waits for a retry beyond one settle budget instead of spinning", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  let virtual = 123_000;
  const clock = { get now() { virtual += 1; return virtual; } };
  const { worker } = lifecycleWorker(journal, market, clock);
  const startedAt = virtual;
  journal.updateMarket(market.id, { retryAt: startedAt + 30_000 });
  const sleeps: number[] = [];
  const result = await worker.watchWindow({
    deadline: startedAt + 90_000, horizonMs: 360_000, settleBudgetMs: 20_000,
    sleep: async (milliseconds) => { sleeps.push(milliseconds); virtual += milliseconds; },
  });
  assert.equal(result.handled, 1);
  assert.equal(result.due, 0);
  assert.ok(sleeps[0] > 20_000, "a retry beyond the settle budget is slept on, not busy-looped");
  assert.equal(journal.markets()[0].state, "SETTLED");
});

test("the settlement window waits through lease contention from a preempted watcher", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 123_000 };
  const staleLease = journal.acquireLease(clock.now, 60_000);
  assert.ok(staleLease, "a cancelled watcher still owns the lease");
  const { worker } = lifecycleWorker(journal, market, clock);
  const sleep: WorkerSleep = async (milliseconds) => { clock.now += milliseconds; };
  const result = await worker.settleWindow({ deadline: clock.now + 180_000, requireScan: true, sleep });
  assert.equal(result.complete, true);
  assert.equal(result.due, 0);
  assert.equal(journal.markets()[0].state, "SETTLED");
  assert.ok(clock.now - 123_000 < 5 * 60_000, "lease contention still settles inside the five-minute SLA");
});

test("a single GenLayer execution revert is retried instead of becoming terminal", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 123_000 };
  const { worker } = lifecycleWorker(journal, market, clock, { reverts: 2 });
  const sleep: WorkerSleep = async (milliseconds) => { clock.now += milliseconds; };
  const result = await worker.settleWindow({ deadline: clock.now + 180_000, requireScan: true, sleep });
  assert.equal(result.complete, true);
  assert.equal(journal.markets()[0].state, "SETTLED");
  assert.equal(journal.markets()[0].revertChecks, undefined);
  assert.ok(clock.now - 123_000 < 5 * 60_000);
});

test("repeated GenLayer execution reverts become terminal instead of looping forever", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 123_000 };
  const { worker, stats } = lifecycleWorker(journal, market, clock, { reverts: 100 });
  for (let step = 0; step < 50 && journal.markets()[0].state !== "UNDETERMINED"; step += 1) {
    const current = journal.markets()[0];
    if (current.retryAt !== undefined && current.retryAt > clock.now) clock.now = current.retryAt;
    await worker.tick();
  }
  assert.equal(stats().attempts, 6);
  assert.equal(journal.markets()[0].state, "UNDETERMINED");
  assert.match(journal.markets()[0].error ?? "", /reverted/i);
});

test("the close watcher retries through lease contention instead of failing the run", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const terms = termsFor(120);
  const market = marketFor(terms);
  seed(journal, market, terms);
  const clock = { now: 100_000 };
  assert.ok(journal.acquireLease(clock.now, 10_000));
  const { worker } = lifecycleWorker(journal, market, clock);
  const sleep: WorkerSleep = async (milliseconds) => { clock.now += milliseconds; };
  const result = await worker.watchWindow({ deadline: clock.now + 600_000, horizonMs: 360_000, requireScan: true, sleep });
  assert.equal(result.handled, 1);
  assert.equal(result.due, 0);
  assert.equal(journal.markets()[0].state, "SETTLED");
});
