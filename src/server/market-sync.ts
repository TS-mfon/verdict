import { listPolymarketMarkets, readPolymarketMarket, type PolymarketSnapshot } from "../lib/imports.ts";
import { parseUsdc } from "../lib/amounts.ts";
import { parseTerms } from "../lib/terms.ts";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import { createMarketOnStellar } from "./market-creation.ts";
import type { JournalStore } from "./journal-store.ts";
import type { MarketData } from "./journal.ts";

export type MarketSyncSummary = {
  fetched: number;
  matched: number;
  created: number;
  updated: number;
  errors: { sourceId?: string; message: string }[];
  markets: { sourceId: string; marketId?: string; created: boolean }[];
};

export type MarketSyncDependencies = {
  list?: (limit: number, now: number) => Promise<PolymarketSnapshot[]>;
  read?: (id: string, now: number) => Promise<PolymarketSnapshot>;
  create?: (terms: PolymarketSnapshot["terms"], journal: JournalStore) => Promise<MarketData>;
  now?: () => number;
  log?: (message: string) => void;
};

export type MarketSyncOptions = {
  ids?: string[];
  limit?: number;
  createMissing?: boolean;
};

export function polymarketMarketOptions() {
  const configured = process.env.POLYMARKET_AMM_SEED_USDC?.trim() || "5";
  const seed = parseUsdc(configured);
  if (seed <= 0n) throw new Error("POLYMARKET_AMM_SEED_USDC must be a positive USDC amount.");
  return { kind: "Amm" as const, seed };
}

function safeMessage(error: unknown) {
  const detail = error && typeof error === "object" && "message" in error ? error.message : undefined;
  if (typeof detail !== "string") return "Unexpected market sync failure";
  return detail.split("\n", 1)[0]
    .replace(/https?:\/\/\S+/gi, "[source URL]")
    .replace(/(?:0x)?[\da-f]{64,}/gi, "[transaction data]")
    .slice(0, 220);
}

async function importedSourceIds(journal: JournalStore) {
  const sourceIds = new Map<string, string>();
  for (const market of await journal.markets()) {
    const canonical = await journal.getTerms(market.termsHash);
    if (!canonical) continue;
    try {
      const terms = parseTerms(JSON.parse(canonical));
      if (terms.source_kind === "polymarket") sourceIds.set(terms.source_event_id, market.id);
    } catch { /* An unrelated or corrupt journal row cannot block the sync. */ }
  }
  return sourceIds;
}

/**
 * Discover live Polymarket markets, create missing Stellar markets, and
 * refresh mutable source metadata. Terms are never rewritten: the on-chain
 * question and rules remain the immutable commitment users traded against.
 */
export async function syncPolymarketMarkets(
  journal: JournalStore, options: MarketSyncOptions = {}, dependencies: MarketSyncDependencies = {},
): Promise<MarketSyncSummary> {
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1_000));
  const list = dependencies.list ?? ((limit, at) => listPolymarketMarkets(limit, undefined, at));
  const read = dependencies.read ?? ((id, at) => readPolymarketMarket(id, undefined, at));
  const create = dependencies.create ?? ((terms, store) => createMarketOnStellar(terms, store, polymarketMarketOptions()));
  const log = dependencies.log ?? console.log;
  const createMissing = options.createMissing ?? true;
  const limit = Math.min(Math.max(options.limit ?? 8, 1), 40);
  const summary: MarketSyncSummary = { fetched: 0, matched: 0, created: 0, updated: 0, errors: [], markets: [] };
  const syncAt = now();
  const existing = await importedSourceIds(journal);

  let snapshots: PolymarketSnapshot[] = [];
  if (options.ids?.length) {
    for (const id of [...new Set(options.ids)]) {
      try { snapshots.push(await read(id, syncAt)); }
      catch (error) { summary.errors.push({ sourceId: id, message: safeMessage(error) }); }
    }
  } else {
    try { snapshots = await list(limit, syncAt); }
    catch (error) { summary.errors.push({ message: safeMessage(error) }); }
  }
  summary.fetched = snapshots.length;

  for (const snapshot of snapshots) {
    let marketId = existing.get(snapshot.id);
    let created = false;
    if (!marketId && createMissing) {
      try {
        const market = await create(snapshot.terms, journal);
        marketId = market.id;
        existing.set(snapshot.id, market.id);
        created = true;
        summary.created += 1;
        log(`Created Stellar market ${market.id} from Polymarket ${snapshot.id}.`);
      } catch (error) {
        summary.errors.push({ sourceId: snapshot.id, message: safeMessage(error) });
      }
    } else if (marketId) {
      summary.matched += 1;
    }
    if (!marketId) continue;
    const metadata: MarketMetadata = { ...snapshot.metadata, marketId, syncedAt: syncAt };
    try {
      await journal.upsertMarketMetadata(metadata);
      const yes = Number(metadata.yesPrice);
      const no = Number(metadata.noPrice);
      if (Number.isFinite(yes) && yes >= 0 && yes <= 1) {
        await journal.recordMarketPrice({
          marketId,
          observedAt: syncAt,
          yes,
          no: Number.isFinite(no) ? no : 1 - yes,
          volume: Number.isFinite(Number(metadata.volume)) ? Number(metadata.volume) : undefined,
          liquidity: Number.isFinite(Number(metadata.liquidity)) ? Number(metadata.liquidity) : undefined,
          source: "polymarket",
        }).catch(() => undefined);
      }
      summary.updated += 1;
      summary.markets.push({ sourceId: snapshot.id, marketId, created });
    } catch (error) {
      summary.errors.push({ sourceId: snapshot.id, message: safeMessage(error) });
    }
  }
  return summary;
}
