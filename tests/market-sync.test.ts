import assert from "node:assert/strict";
import test from "node:test";
import { canonicalTerms, hashTerms, type MarketTerms } from "../src/lib/terms.ts";
import type { PolymarketSnapshot } from "../src/lib/imports.ts";
import { Journal, type MarketData } from "../src/server/journal.ts";
import { LocalJournal, type JournalStore } from "../src/server/journal-store.ts";
import { polymarketMarketOptions, syncPolymarketMarkets } from "../src/server/market-sync.ts";

const vault = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const now = 1_800_000_000;

function terms(id: string): MarketTerms {
  return {
    version: 1, question: `Will source ${id} resolve yes?`, source_kind: "polymarket",
    source_url: `https://gamma-api.polymarket.com/markets/${id}`, source_event_id: id,
    resolution_rule: "Use the finalized published result.", void_rule: "Void if the source never finalizes.",
    closes_at: now + 86_400, resolves_at: now + 86_400, resolve_by: now + 86_400 + 3 * 86_400,
  };
}

function snapshot(id: string): PolymarketSnapshot {
  return {
    id, question: `Will source ${id} resolve yes?`, closesAt: now + 86_400, terms: terms(id),
    metadata: {
      source: "polymarket", sourceId: id, question: `Will source ${id} resolve yes?`,
      active: true, closed: false, volume: "1000000", volume24hr: "250000", liquidity: "500000",
      yesPrice: "0.61", noPrice: "0.39",
    },
  };
}

async function seed(journal: JournalStore, source: string, index: number) {
  const published = terms(source);
  const hash = await hashTerms(published);
  await journal.putTerms(hash, canonicalTerms(published));
  const market: MarketData = {
    id: String(index), creator: "curator", kind: "Pooled", termsHash: hash,
    closesAt: published.closes_at, resolvesAt: published.resolves_at, resolveBy: published.resolve_by,
    sourceTxHash: String(index).padStart(64, "0"),
  };
  await journal.recordConfirmedMarket(market);
  return market;
}

test("metadata is upserted per Stellar market and survives reopening", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  await journal.bindVault(vault);
  const market = await seed(journal, "101", 1);
  await journal.upsertMarketMetadata({
    source: "polymarket", sourceId: "101", marketId: market.id, question: "Q", active: true, closed: false,
    volume: "100", volume24hr: "50", liquidity: "25", yesPrice: "0.6", noPrice: "0.4", syncedAt: now,
  });
  await journal.upsertMarketMetadata({
    source: "polymarket", sourceId: "101", marketId: market.id, question: "Q", active: true, closed: false,
    volume: "200", volume24hr: "75", liquidity: "30", yesPrice: "0.7", noPrice: "0.3", syncedAt: now + 3_600,
  });
  const [metadata] = await journal.listMarketMetadata();
  assert.equal(metadata.marketId, "1");
  assert.equal(metadata.volume24hr, "75");
  assert.equal(metadata.syncedAt, now + 3_600);
});

test("hourly sync creates each source market once, then refreshes metadata only", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  await journal.bindVault(vault);
  const snapshots = [snapshot("201"), snapshot("202")];
  let sequence = 0;
  const create = async (published: MarketTerms, store: JournalStore) => {
    sequence += 1;
    return seed(store, published.source_event_id, sequence);
  };
  const first = await syncPolymarketMarkets(journal, { limit: 2, createMissing: true }, {
    list: async () => snapshots, create, now: () => now, log: () => undefined,
  });
  assert.equal(first.fetched, 2);
  assert.equal(first.created, 2);
  assert.equal(first.updated, 2);
  assert.deepEqual(first.errors, []);
  assert.equal((await journal.markets()).length, 2);
  assert.equal((await journal.listMarketMetadata()).length, 2);
  assert.equal((await journal.listMarketPrices("1")).length, 1);

  const second = await syncPolymarketMarkets(journal, { limit: 2, createMissing: true }, {
    list: async () => snapshots, create, now: () => now + 3_600, log: () => undefined,
  });
  assert.equal(second.created, 0);
  assert.equal(second.matched, 2);
  assert.equal(second.updated, 2);
  assert.equal((await journal.markets()).length, 2);
  assert.equal((await journal.listMarketMetadata())[0].syncedAt, now + 3_600);
  assert.equal((await journal.listMarketPrices("1")).length, 2);
});

test("a later poll adds new markets without clearing previously imported ones", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  await journal.bindVault(vault);
  let sequence = 0;
  const create = async (published: MarketTerms, store: JournalStore) => {
    sequence += 1;
    return seed(store, published.source_event_id, sequence);
  };
  const first = await syncPolymarketMarkets(journal, { limit: 3, createMissing: true }, {
    list: async () => [snapshot("401"), snapshot("402")], create, now: () => now, log: () => undefined,
  });
  assert.equal(first.created, 2);
  const second = await syncPolymarketMarkets(journal, { limit: 3, createMissing: true }, {
    list: async () => [snapshot("403")], create, now: () => now + 3_600, log: () => undefined,
  });
  assert.equal(second.created, 1);
  assert.equal((await journal.markets()).length, 3);
  assert.deepEqual((await journal.listMarketMetadata()).map(row => row.sourceId).sort(), ["401", "402", "403"]);
});

test("a failed creation is reported without losing metadata refreshes for other markets", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  await journal.bindVault(vault);
  const existing = await seed(journal, "301", 7);
  const create = async () => { throw new Error("curator is out of funds at https://rpc.example/secret"); };
  const summary = await syncPolymarketMarkets(journal, { limit: 2, createMissing: true }, {
    list: async () => [snapshot("301"), snapshot("302")], create, now: () => now, log: () => undefined,
  });
  assert.equal(summary.created, 0);
  assert.equal(summary.matched, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.errors.length, 1);
  assert.match(summary.errors[0].message, /\[source URL\]/);
  assert.equal((await journal.listMarketMetadata())[0].marketId, existing.id);
});

test("imported Polymarket markets default to a seeded AMM", () => {
  const previous = process.env.POLYMARKET_AMM_SEED_USDC;
  delete process.env.POLYMARKET_AMM_SEED_USDC;
  try {
    assert.deepEqual(polymarketMarketOptions(), { kind: "Amm", seed: 50_000_000n });
    process.env.POLYMARKET_AMM_SEED_USDC = "7.5";
    assert.deepEqual(polymarketMarketOptions(), { kind: "Amm", seed: 75_000_000n });
  } finally {
    if (previous === undefined) delete process.env.POLYMARKET_AMM_SEED_USDC;
    else process.env.POLYMARKET_AMM_SEED_USDC = previous;
  }
});
