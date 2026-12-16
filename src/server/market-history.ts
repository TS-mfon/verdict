import { historyInterval, historyStart, mergeHistory, parseExternalHistory, type HistoryRange, type PricePoint } from "../lib/history.ts";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import type { PublicMarket } from "../lib/public.ts";
import type { JournalStore } from "./journal-store.ts";
import catalogSnapshot from "../data/catalog-snapshot.json";

export type HistoryResult = { points: PricePoint[]; source: "source" | "stored" | "mixed" };

function storedPoints(rows: Awaited<ReturnType<JournalStore["listMarketPrices"]>>) {
  return rows
    .filter(row => Number.isFinite(row.yes) && row.yes! >= 0 && row.yes! <= 1)
    .map(row => ({ t: row.observedAt, yes: row.yes! }));
}

const snapshotCatalog = (catalogSnapshot as unknown as PublicMarket[])
  .filter(market => market && typeof market.id === "string" && market.terms);
const tokenCache = new Map<string, string>();

export function snapshotMarket(id: string): PublicMarket | undefined {
  return snapshotCatalog.find(market => market.id === id);
}

function stringArray(value: unknown): string[] {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return []; }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

async function sourceTokenId(metadata: MarketMetadata): Promise<string | undefined> {
  if (metadata.yesTokenId) return metadata.yesTokenId;
  if (!metadata.sourceId) return undefined;
  const cached = tokenCache.get(metadata.sourceId);
  if (cached) return cached;
  try {
    const response = await fetch("https://gamma-api.polymarket.com/markets/" + encodeURIComponent(metadata.sourceId), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3_500),
      cache: "no-store",
    });
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    const data = await response.json() as Record<string, unknown>;
    const tokens = stringArray(data.clobTokenIds);
    const outcomes = stringArray(data.outcomes);
    const yes = outcomes.findIndex(outcome => outcome.toLowerCase() === "yes");
    const token = tokens[yes >= 0 ? yes : 0];
    if (!token) return undefined;
    tokenCache.set(metadata.sourceId, token);
    return token;
  } catch {
    return undefined;
  }
}

async function externalHistory(metadata: MarketMetadata, range: HistoryRange): Promise<PricePoint[]> {
  const tokenId = await sourceTokenId(metadata);
  if (!tokenId) return [];
  const url = new URL("https://data-api.polymarket.com/v2/prices-history");
  url.search = new URLSearchParams({ tokenId, interval: historyInterval(range), limit: "320" }).toString();
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4_500),
      cache: "no-store",
    });
    if (!response.ok) { await response.body?.cancel(); return []; }
    return parseExternalHistory(await response.json());
  } catch {
    return [];
  }
}

export async function loadMarketHistory(journal: JournalStore | null, metadata: MarketMetadata, range: HistoryRange, now = Math.floor(Date.now() / 1_000)): Promise<HistoryResult> {
  const since = historyStart(range, now);
  const stored = journal ? storedPoints(await journal.listMarketPrices(metadata.marketId, since, 2_000)) : [];
  const external = metadata.source === "polymarket" && metadata.yesTokenId
    ? await externalHistory(metadata, range)
    : metadata.source === "polymarket" && metadata.sourceId
      ? await externalHistory(metadata, range)
    : [];
  const current = Number(metadata.yesPrice);
  const metadataPoint = Number.isFinite(current) && current >= 0 && current <= 1
    ? [{ t: metadata.syncedAt, yes: current }] : [];
  const points = mergeHistory(stored, external, metadataPoint).filter(point => point.t >= since);
  const source = external.length && stored.length ? "mixed" : external.length ? "source" : "stored";
  return { points, source };
}

export async function loadMarketHistoryMap(journal: JournalStore | null, metadata: MarketMetadata[], ids: string[], range: HistoryRange) {
  const selected = new Set(ids);
  const byId = new Map(metadata.map(row => [row.marketId, row]));
  const rows = [...selected].slice(0, 8)
    .map(id => byId.get(id) ?? snapshotMarket(id)?.metadata)
    .filter((row): row is MarketMetadata => !!row && !!row.marketId);
  const entries = await Promise.all(rows.map(async row => [row.marketId, await loadMarketHistory(journal, row, range)] as const));
  return Object.fromEntries(entries);
}
