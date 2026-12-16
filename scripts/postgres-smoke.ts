import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { PostgresJournal } from "../src/server/postgres-journal.ts";
import type { MarketData } from "../src/server/journal.ts";

const connectionString = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set TEST_DATABASE_URL or DATABASE_URL to run the Postgres journal smoke test.");

const schema = `verdict_smoke_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const vault = "vault-smoke";
const resolver = "studio-dev:resolver-smoke";
const terms = JSON.stringify({ version: 1, question: "Does the shared journal work?" });
const termsHash = createHash("sha256").update(terms).digest("hex");
const market: MarketData = {
  id: `smoke-${randomUUID()}`,
  creator: "curator-smoke",
  kind: "Pooled",
  termsHash,
  closesAt: 1_900_000_000,
  resolvesAt: 1_900_000_060,
  resolveBy: 1_900_000_120,
  sourceTxHash: "ab".repeat(32),
};
const withdrawal = {
  id: "cd".repeat(32),
  owner: "owner-smoke",
  amount: "10000000",
  destinationDomain: 6,
  recipient: `0x${"12".repeat(32)}`,
  maxFee: "10",
  sourceTxHash: "ef".repeat(32),
};

const journal = new PostgresJournal(connectionString, { schema });
try {
  await journal.bindVault(vault);
  await journal.bindDeployment(vault, resolver);
  await assert.rejects(journal.bindDeployment(vault, "studio-dev:other-resolver"), /another deployment/i);

  await journal.putTerms(termsHash, terms);
  assert.equal(await journal.getTerms(termsHash), terms);
  await assert.rejects(journal.putTerms(termsHash, terms + " "), /hash/i);

  await journal.ingest([
    { kind: "market", data: market },
    { kind: "withdrawal", data: withdrawal },
  ], { ledger: 42, cursor: "fixture-a" });
  await journal.updateMarket(market.id, { state: "AWAITING_RESOLUTION", error: "retry" });
  await journal.updateWithdrawal(withdrawal, { state: "ATTESTED", nonce: `0x${"31".repeat(32)}` });
  await journal.ingest([], { ledger: 43, cursor: "fixture-b" });

  assert.equal((await journal.markets())[0]?.state, "AWAITING_RESOLUTION");
  assert.equal((await journal.withdrawals())[0]?.state, "ATTESTED");
  assert.deepEqual((await journal.listWithdrawalsByOwner(withdrawal.owner)).map(row => row.state), ["ATTESTED"]);
  assert.deepEqual(await journal.getCursor(), { ledger: 43, cursor: "fixture-b" });
  await assert.rejects(journal.ingest([], { ledger: 41 }), /backwards/i);
  await assert.rejects(journal.ingest([
    { kind: "withdrawal", data: { ...withdrawal, amount: "1" } },
  ], { ledger: 44 }), /conflict/i);
  assert.deepEqual(await journal.getCursor(), { ledger: 43, cursor: "fixture-b" });

  const telegramPayload = JSON.stringify({ update_id: 9_001 });
  assert.equal(await journal.enqueueTelegramUpdate(9_001, telegramPayload, 1_000), "queued");
  assert.equal(await journal.enqueueTelegramUpdate(9_001, telegramPayload, 1_000), "queued");
  const claimedTelegram = await journal.claimTelegramUpdate(9_001, 1_000, 500);
  assert.equal(claimedTelegram?.attempts, 1);
  assert.equal(await journal.claimTelegramUpdate(9_001, 1_100, 500), undefined);
  await journal.completeTelegramUpdate(9_001, claimedTelegram!.claimToken, 1_200);
  assert.equal(await journal.enqueueTelegramUpdate(9_001, telegramPayload, 1_300), "done");
  assert.deepEqual(await journal.claimTelegramUpdates(10, 1_300, 500), []);
  await journal.enqueueTelegramUpdate(9_002, JSON.stringify({ update_id: 9_002 }), 2_000);
  const retriedTelegram = await journal.claimTelegramUpdates(10, 2_000, 500);
  assert.equal(retriedTelegram.length, 1);
  await journal.failTelegramUpdate(9_002, retriedTelegram[0].claimToken, "retry later", 2_000, 3_000, 2);
  assert.deepEqual(await journal.claimTelegramUpdates(10, 2_999, 500), []);
  assert.equal((await journal.claimTelegramUpdates(10, 3_000, 500)).length, 1);

  const lease = await journal.acquireLease(1_000, 100);
  assert.ok(lease);
  const second = new PostgresJournal(connectionString, { schema });
  try {
    assert.equal(await second.acquireLease(1_050, 100), undefined);
    await journal.renewLease(lease, 1_095, 100);
    assert.equal(await second.acquireLease(1_100, 100), undefined);
  } finally {
    await second.close();
  }
  await journal.releaseLease(lease);
  const replacement = await journal.acquireLease(1_200, 100);
  assert.ok(replacement);
  await journal.releaseLease(replacement);

  const confirmed: MarketData = { ...market, id: `confirmed-${randomUUID()}`, sourceTxHash: "45".repeat(32) };
  await journal.recordConfirmedMarket(confirmed);
  assert.ok(await journal.getTerms(termsHash));
  console.log("Postgres journal smoke test passed (7 transactional paths).");
} finally {
  await journal.close();
  const admin = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 15_000 });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.end();
  }
}
