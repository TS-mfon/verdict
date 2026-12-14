import { importUrl, objectRecord, parseTerms, type MarketTerms, type SourceKind } from "./terms.ts";
import { gammaFeed } from "./gamma.ts";
import { kalshiFeed } from "./kalshi.ts";

type ExternalSource = Exclude<SourceKind, "official">;
export type PolymarketVersion = "v1" | "v2";
export type PolymarketListing = { id: string; question: string; closesAt: number };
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
