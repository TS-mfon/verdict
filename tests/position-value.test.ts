import assert from "node:assert/strict";
import test from "node:test";
import { markPosition } from "../src/lib/position-value.ts";
import type { PublicMarket } from "../src/lib/public.ts";
import type { ChainMarket } from "../src/lib/stellar.ts";

const market: PublicMarket = {
  id: "1", creator: "curator", kind: "Amm", termsHash: "a".repeat(64), closesAt: 2_000, resolvesAt: 2_100,
  resolveBy: 2_200, state: "OPEN",
  terms: { version: 1, question: "Will it pass?", source_kind: "official", source_url: "https://example.com",
    source_event_id: "1", resolution_rule: "yes", void_rule: "void", closes_at: 2_000, resolves_at: 2_100, resolve_by: 2_200 },
  metadata: { marketId: "1", source: "polymarket", sourceId: "1", question: "Will it pass?", active: true, closed: false,
    yesPrice: "0.6", noPrice: "0.4", syncedAt: 1_000 },
};

test("AMM positions mark to the live probability and compare against cost", () => {
  const mark = markPosition(market, null, { yes: 10_000_000n, no: 0n, claimed: false },
    { yesCost: "5000000", noCost: "0", yesShares: "10000000", noShares: "0", updatedAt: 1 });
  assert.equal(mark.value, 6_000_000n);
  assert.equal(mark.cost, 5_000_000n);
  assert.equal(mark.pnl, 1_000_000n);
  assert.equal(mark.status, "open");
});

test("settled positions use the winning payout and mark losers", () => {
  const chain: ChainMarket = { creator: "curator", kind: "Amm", termsHash: market.termsHash, closesAt: 2_000, resolvesAt: 2_100,
    resolveBy: 2_200, yesTotal: 10_000_000n, noTotal: 5_000_000n, yesReserve: 1n, noReserve: 1n, collateral: 15_000_000n,
    outcome: "Yes", genlayerTx: null, evidenceHash: null, lpClaimed: false };
  const winner = markPosition(market, chain, { yes: 10_000_000n, no: 0n, claimed: false });
  assert.equal(winner.value, 10_000_000n);
  assert.equal(winner.status, "won");
  const loser = markPosition(market, chain, { yes: 0n, no: 10_000_000n, claimed: false });
  assert.equal(loser.value, 0n);
  assert.equal(loser.status, "lost");
});

test("pooled positions return the pro-rata payout when settled", () => {
  const pooled: PublicMarket = { ...market, kind: "Pooled", metadata: undefined };
  const chain: ChainMarket = { creator: "curator", kind: "Pooled", termsHash: market.termsHash, closesAt: 2_000, resolvesAt: 2_100,
    resolveBy: 2_200, yesTotal: 10_000_000n, noTotal: 10_000_000n, yesReserve: 0n, noReserve: 0n, collateral: 20_000_000n,
    outcome: "Yes", genlayerTx: null, evidenceHash: null, lpClaimed: false };
  const mark = markPosition(pooled, chain, { yes: 5_000_000n, no: 0n, claimed: false });
  assert.equal(mark.value, 10_000_000n);
  assert.equal(mark.status, "won");
});
