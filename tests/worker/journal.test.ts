import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Journal, type MarketData, type VaultEvent } from "../../src/server/journal";

const terms = JSON.stringify({ version: 1, question: "Did it rain?" });
const termsHash = createHash("sha256").update(terms).digest("hex");
const burn: VaultEvent = {
  kind: "withdrawal",
  data: {
    id: "a1".repeat(32), owner: "wallet", amount: "10000000", destinationDomain: 6,
    recipient: "00".repeat(12) + "12".repeat(20), maxFee: "10", sourceTxHash: "e2".repeat(32),
  },
};

test("terms are content-addressed and survive a worker restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "vault-journal-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const journal = new Journal(path);
    journal.putTerms(termsHash, terms);
    journal.putTerms(`0x${termsHash}`, terms);
    assert.throws(() => journal.putTerms(termsHash, terms + " "), /hash/i);
    journal.close();
    const reopened = new Journal(path);
    assert.equal(reopened.getTerms(termsHash), terms);
    reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("event replay preserves progress and conflicting events cannot advance the cursor", () => {
  const journal = new Journal(":memory:");
  const cursor = { ledger: 42, cursor: "a" };
  journal.ingest([burn], cursor);
  journal.updateWithdrawal(burn.data, { state: "ATTESTED", nonce: "0x" + "a2".repeat(32) });
  journal.ingest([burn], { ledger: 42, cursor: "b" });
  assert.equal(journal.listWithdrawals().length, 1);
  assert.equal(journal.listWithdrawals()[0].state, "ATTESTED");
  assert.throws(() => journal.ingest([{ ...burn, data: { ...burn.data, amount: "1" } }], { ledger: 43 }), /conflict/i);
  assert.deepEqual(journal.getCursor(), { ledger: 42, cursor: "b" });
  journal.close();
});

test("verified publication immediately indexes the market and preserves both its progress and the scanner cursor", (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const cursor = { ledger: 42, cursor: "reader-page" };
  const data: MarketData = {
    id: "17", creator: "curator", kind: "Amm", termsHash, closesAt: 500, resolvesAt: 510, resolveBy: 520, sourceTxHash: "cc".repeat(32),
  };
  journal.ingest([], cursor);
  journal.recordConfirmedMarket(data);
  assert.deepEqual(journal.listMarkets(), [{ ...data, state: "OPEN" }]);
  assert.deepEqual(journal.getCursor(), cursor);
  const { sourceTxHash: _creation, ...market } = data;
  journal.ingest([{ kind: "settlement", data: market, settlement: { outcome: "VOID", settlementTx: "11".repeat(32) } }], cursor);
  journal.recordConfirmedMarket(data);
  assert.equal(journal.listMarkets()[0].state, "SETTLED");
  assert.throws(() => journal.recordConfirmedMarket({ ...data, sourceTxHash: "dd".repeat(32) }), /conflict/i);
  assert.deepEqual(journal.getCursor(), cursor);
});

test("the vault allows different owners to use the same withdrawal ID", () => {
  const journal = new Journal(":memory:");
  const another: VaultEvent = { ...burn, data: { ...burn.data, owner: "another-wallet", sourceTxHash: "f2".repeat(32) } };
  journal.ingest([burn, another], { ledger: 42 });
  journal.updateWithdrawal(another.data, { state: "MINT_SUBMITTED" });
  assert.deepEqual(journal.listWithdrawals().map(({ owner, state }) => [owner, state]), [["wallet", "BURNED"], ["another-wallet", "MINT_SUBMITTED"]]);
  journal.close();
});

test("an app can bind the vault before the worker binds its resolver, and both reject a different deployment", (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  journal.bindVault("vault-a");
  assert.throws(() => journal.bindVault("vault-b"), /another deployment/i);
  journal.bindDeployment("vault-a", "resolver-a");
  journal.bindVault("vault-a");
  assert.throws(() => journal.bindDeployment("vault-a", "resolver-b"), /another deployment/i);
  assert.throws(() => journal.bindDeployment("vault-b", "resolver-a"), /another deployment/i);
});

test("vault migration clears vault-bound state while preserving profiles, links, and queued Telegram updates", (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  journal.bindDeployment("vault-a", "resolver-a");
  journal.saveProfile("owner-a", { username: "alice", displayName: "Alice" });
  journal.createTelegramLink("owner-a", "link-code", 9_999_999_999);
  journal.enqueueTelegramUpdate(41, JSON.stringify({ update_id: 41 }));
  journal.ingest([burn], { ledger: 42 });
  const data: MarketData = {
    id: "7", creator: "curator", kind: "Amm", termsHash, closesAt: 500, resolvesAt: 510, resolveBy: 520, sourceTxHash: "ab".repeat(32),
  };
  journal.ingest([{ kind: "market", data }], { ledger: 43 });
  journal.upsertMarketMetadata({
    marketId: "7", source: "polymarket", sourceId: "123", question: "Q", category: "Other", yesPrice: "0.5", noPrice: "0.5", syncedAt: 100,
  } as never);
  journal.recordMarketPrice({ marketId: "7", observedAt: 100, yes: 0.5, no: 0.5, source: "polymarket" });

  const summary = journal.migrateVault("vault-b");
  assert.equal(summary.changed, true);
  assert.equal(summary.previousVault, "vault-a");
  assert.deepEqual(summary.cleared, { markets: 1, withdrawals: 1, marketMetadata: 1, marketPriceHistory: 1, telegramIntents: 0 });
  assert.deepEqual(summary.preserved, { profiles: 1, telegramLinks: 1, telegramUpdates: 1 });
  assert.equal(journal.listMarkets().length, 0);
  assert.equal(journal.listWithdrawals().length, 0);
  assert.equal(journal.listMarketMetadata().length, 0);
  assert.equal(journal.getCursor(), undefined);
  assert.equal(journal.getProfile("owner-a")?.username, "alice");
  assert.equal(journal.consumeTelegramLink("link-code", "chat-1", "alice_tg"), "owner-a");
  assert.equal(journal.enqueueTelegramUpdate(41, JSON.stringify({ update_id: 41 })), "queued");
  journal.bindDeployment("vault-b", "resolver-b");
  assert.equal(journal.migrateVault("vault-b").changed, false);
});

test("owner-scoped history migrates legacy withdrawals and returns only the most recent public rows", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "vault-owner-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "history.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE withdrawals (id TEXT PRIMARY KEY, data TEXT NOT NULL, progress TEXT NOT NULL)");
  legacy.prepare("INSERT INTO withdrawals VALUES (?, ?, ?)").run(burn.data.id, JSON.stringify(burn.data), JSON.stringify({ state: "BURNED" }));
  legacy.close();

  const journal = new Journal(path);
  try {
    const recent = { ...burn.data, id: "b2".repeat(32) };
    const otherOwner = { ...burn.data, owner: "other-wallet" };
    journal.ingest([{ kind: "withdrawal", data: recent }, { kind: "withdrawal", data: otherOwner }], { ledger: 1 });
    journal.updateWithdrawal(burn.data, { state: "ATTESTED", attestation: "fixture", sourceMessage: "proof" });
    assert.deepEqual(journal.listWithdrawalsByOwner(burn.data.owner, 1), [{ ...recent, state: "BURNED" }]);
    assert.deepEqual(journal.listWithdrawalsByOwner(burn.data.owner, 2), [{ ...recent, state: "BURNED" }, { ...burn.data, state: "ATTESTED" }]);
    assert.deepEqual(journal.listWithdrawalsByOwner("unknown-wallet"), []);
  } finally {
    journal.close();
  }
});

test("one worker holds the journal lease until expiry and cannot remove its successor's lease", () => {
  const directory = mkdtempSync(join(tmpdir(), "vault-lease-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const first = new Journal(path);
    const second = new Journal(path);
    const token = first.acquireLease(100, 50);
    assert.ok(token);
    assert.equal(second.acquireLease(140, 50), undefined);
    first.renewLease(token, 145, 50);
    assert.equal(second.acquireLease(150, 50), undefined);
    const replacement = second.acquireLease(195, 50);
    assert.ok(replacement);
    assert.notEqual(replacement, token);
    assert.throws(() => first.renewLease(token, 200, 50), /expired/i);
    first.releaseLease(token);
    assert.equal(first.acquireLease(200, 50), undefined);
    second.releaseLease(replacement);
    assert.ok(first.acquireLease(200, 50));
    first.close();
    second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("undefined progress patches clear stale attempts and settlements", (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const data: MarketData = {
    id: "9", creator: "curator", kind: "Amm", termsHash, closesAt: 500, resolvesAt: 510, resolveBy: 520, sourceTxHash: "ab".repeat(32),
  };
  journal.ingest([{ kind: "market", data }], { ledger: 1 });
  const signed = { raw: "raw", hash: "cd".repeat(32), expiresAt: 600 };
  journal.updateMarket(data.id, {
    state: "AWAITING_SETTLEMENT", attempt: { id: "attempt", tx: signed }, settlement: signed,
    error: "stale error", retryAt: 42, resolution: { outcome: "YES", genlayerTx: "ef".repeat(32), evidenceHash: "12".repeat(32), evidence: "proof" },
  });
  journal.updateMarket(data.id, { attempt: undefined, settlement: undefined, error: undefined, retryAt: undefined, resolution: undefined });
  const [market] = journal.markets();
  assert.equal(market.attempt, undefined);
  assert.equal(market.settlement, undefined);
  assert.equal(market.resolution, undefined);
  assert.equal(market.error, undefined);
  assert.equal(market.retryAt, undefined);
  assert.equal(market.state, "AWAITING_SETTLEMENT");
});
