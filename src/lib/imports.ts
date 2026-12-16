import { importUrl, objectRecord, parseTerms, type MarketTerms, type SourceKind } from "./terms.ts";
import type { MarketMetadata } from "./market-metadata.ts";
import { gammaFeed } from "./gamma.ts";
import { kalshiFeed } from "./kalshi.ts";
import { categorizeMarket } from "./categories.ts";

type ExternalSource = Exclude<SourceKind, "official">;
export type PolymarketVersion = "v1" | "v2";
export type PolymarketListing = { id: string; question: string; closesAt: number };
export type PolymarketSnapshot = {
  id: string;
  question: string;
  closesAt: number;
  terms: MarketTerms;
  metadata: Omit<MarketMetadata, "marketId" | "syncedAt">;
};
const REVIEW_WINDOW = 3 * 24 * 60 * 60;

function time(value: unknown) {
  return typeof value === "string" ? Math.floor(Date.parse(value) / 1_000) : NaN;
}

function choices(input: unknown): unknown[] {
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { return []; }
  }
  return Array.isArray(input) ? input : [];
}

function polymarketId(input: unknown) {
  const id = typeof input === "number" && Number.isSafeInteger(input) ? String(input) : input;
  return typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) ? id : undefined;
}

function openPolymarket(data: Record<string, unknown>, now: number) {
  const close = time(data.endDate);
  const binary = choices(data.outcomes).map(label => typeof label === "string" ? label.toLowerCase() : "").sort();
  return data.active === true && data.closed === false && Number.isSafeInteger(close) && close > now
    && binary.length === 2 && binary[0] === "no" && binary[1] === "yes" ? close : undefined;
}

export function importPolymarket(input: unknown, id: string, now = Math.floor(Date.now() / 1000)): MarketTerms {
  const data = objectRecord(input);
  const close = openPolymarket(data, now);
  if (polymarketId(data.id) !== id || close === undefined) {
    throw new Error("Choose an open Polymarket listing with YES and NO outcomes.");
  }
  return parseTerms({
    version: 1,
    question: data.question,
    source_kind: "polymarket",
    source_url: importUrl("polymarket", id),
    source_event_id: id,
    resolution_rule: data.description,
    void_rule: "Use Polymarket’s finalized YES or NO result. A finalized 50/50 result or an expired review window voids this market.",
    closes_at: close,
    resolves_at: close,
    resolve_by: close + REVIEW_WINDOW,
  });
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function decimal(value: unknown) {
  if (typeof value === "string" && value.trim() && !Number.isNaN(Number(value))) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function outcomePrices(data: Record<string, unknown>) {
  const labels = choices(data.outcomes).map(label => typeof label === "string" ? label.toLowerCase() : "");
  const prices = choices(data.outcomePrices);
  const quote = (label: "yes" | "no") => {
    const index = labels.indexOf(label);
    return index === -1 ? undefined : decimal(prices[index]);
  };
  return { yesPrice: quote("yes"), noPrice: quote("no") };
}

export function polymarketSnapshot(input: unknown, id: string, now = Math.floor(Date.now() / 1_000)): PolymarketSnapshot {
  const data = objectRecord(input);
  const closesAt = openPolymarket(data, now);
  const terms = importPolymarket(data, id, now);
  if (closesAt === undefined) throw new Error("Choose an open Polymarket listing with YES and NO outcomes.");
  const events = Array.isArray(data.events) ? data.events : [];
  const event = events[0] && typeof events[0] === "object" ? events[0] as Record<string, unknown> : undefined;
  const tags = [...(Array.isArray(data.tags) ? data.tags : []), ...(Array.isArray(event?.tags) ? event.tags : [])]
    .map(tag => typeof tag === "string" ? tag : tag && typeof tag === "object" && "label" in tag ? String(tag.label) : "")
    .filter(Boolean);
  const { yesPrice, noPrice } = outcomePrices(data);
  const labels = choices(data.outcomes).map(label => typeof label === "string" ? label.toLowerCase() : "");
  const tokenIds = choices(data.clobTokenIds).map(token => typeof token === "string" ? token : "");
  const category = categorizeMarket({
    question: String(data.question), eventTitle: text(event?.title), slug: text(data.slug),
    description: text(data.description), tags,
  });
  return {
    id,
    question: String(data.question),
    closesAt,
    terms,
    metadata: {
      source: "polymarket",
      sourceId: id,
      question: String(data.question),
      slug: text(data.slug),
      eventTitle: text(event?.title),
      image: text(data.image) ?? text(data.icon),
      category: category.slug,
      categoryLabel: category.label,
      eventSlug: text(event?.slug),
      yesTokenId: tokenIds[labels.indexOf("yes")] || undefined,
      noTokenId: tokenIds[labels.indexOf("no")] || undefined,
      endDate: text(data.endDate),
      active: data.active === true,
      closed: data.closed === true,
      acceptingOrders: typeof data.acceptingOrders === "boolean" ? data.acceptingOrders : undefined,
      volume: decimal(data.volume),
      volume24hr: decimal(data.volume24hr),
      liquidity: decimal(data.liquidity),
      lastTradePrice: decimal(data.lastTradePrice),
      bestBid: decimal(data.bestBid),
      bestAsk: decimal(data.bestAsk),
      oneDayPriceChange: decimal(data.oneDayPriceChange),
      yesPrice,
      noPrice,
    },
  };
}

/** One Gamma request returns both immutable terms and mutable live metadata. */
export async function listPolymarketMarkets(
  limit = 8, feed = gammaFeed, now = Math.floor(Date.now() / 1_000),
): Promise<PolymarketSnapshot[]> {
  const url = new URL("https://gamma-api.polymarket.com/markets");
  url.search = new URLSearchParams({
    active: "true", closed: "false", limit: String(Math.min(Math.max(limit * 4, 12), 80)),
    order: "volume24hr", ascending: "false",
  }).toString();
  const payload = await feed.read(url.toString());
  if (!Array.isArray(payload)) throw new Error("Polymarket returned an invalid market list.");
  const snapshots = new Map<string, PolymarketSnapshot>();
  for (const candidate of payload) {
    if (!candidate || typeof candidate !== "object") continue;
    const data = candidate as Record<string, unknown>;
    const id = polymarketId(data.id);
    if (id === undefined || openPolymarket(data, now) === undefined) continue;
    try { snapshots.set(id, polymarketSnapshot(data, id, now)); }
    catch { continue; }
    if (snapshots.size >= limit) break;
  }
  return [...snapshots.values()];
}

export async function readPolymarketMarket(
  id: string, feed = gammaFeed, now = Math.floor(Date.now() / 1_000),
): Promise<PolymarketSnapshot> {
  return polymarketSnapshot(await feed.read(importUrl("polymarket", id)), id, now);
}

export async function listPolymarketImports(
  version: PolymarketVersion, feed = gammaFeed, now = Math.floor(Date.now() / 1_000),
): Promise<PolymarketListing[]> {
  const url = new URL("https://gamma-api.polymarket.com/events");
  url.search = new URLSearchParams({ version, active: "true", closed: "false", limit: "5", order: "volume24hr", ascending: "false" }).toString();
  const payload = await feed.read(url.toString());
  if (!Array.isArray(payload)) throw new Error("Polymarket returned an invalid event list.");
  const listings = new Map<string, PolymarketListing>();
  for (const event of payload) {
    const markets: unknown = event?.markets;
    if (!Array.isArray(markets)) continue;
    for (const candidate of markets) {
      if (!candidate || candidate.version !== version || typeof candidate.question !== "string"
        || !candidate.question.trim() || typeof candidate.description !== "string" || !candidate.description.trim()) continue;
      const id = polymarketId(candidate.id);
      const closesAt = openPolymarket(candidate, now);
      if (id !== undefined && closesAt !== undefined) listings.set(id, { id, question: candidate.question, closesAt });
      if (listings.size >= 20) return [...listings.values()];
    }
  }
  return [...listings.values()];
}

export function importKalshi(input: unknown, ticker: string, now = Math.floor(Date.now() / 1000)): MarketTerms {
  const data = objectRecord(objectRecord(input).market);
  const close = time(data.close_time);
  const expiration = time(data.expected_expiration_time);
  if (data.ticker !== ticker || data.market_type !== "binary" || !["active", "open"].includes(String(data.status))
    || !Number.isSafeInteger(close) || close <= now) {
    throw new Error("Choose an open binary Kalshi market.");
  }
  const rules = [data.rules_primary, data.rules_secondary].filter(rule => typeof rule === "string" && rule.trim());
  const review = Number.isSafeInteger(expiration) ? Math.max(close, expiration) : close;
  return parseTerms({
    version: 1,
    question: data.title,
    source_kind: "kalshi",
    source_url: importUrl("kalshi", ticker),
    source_event_id: ticker,
    resolution_rule: ["Use Kalshi’s finalized YES or NO result for this exact ticker.", ...rules].join("\n\n"),
    void_rule: "Use Kalshi’s finalized YES or NO result. If the review window expires without one, refund the market.",
    closes_at: close,
    resolves_at: review,
    resolve_by: review + REVIEW_WINDOW,
  });
}

export async function fetchMarketImport(source: ExternalSource, id: string): Promise<MarketTerms> {
  const url = importUrl(source, id);
  if (source === "polymarket") return importPolymarket(await gammaFeed.read(url), id);
  return importKalshi(await kalshiFeed.read(url), id);
}
