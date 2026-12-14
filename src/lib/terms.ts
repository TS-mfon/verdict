import { isPublicHttpsUrl } from "./url-safety.ts";

export type SourceKind = "polymarket" | "kalshi" | "official";

export type MarketTerms = {
  version: 1;
  question: string;
  source_kind: SourceKind;
  source_url: string;
  source_event_id: string;
  resolution_rule: string;
  void_rule: string;
  closes_at: number;
  resolves_at: number;
  resolve_by: number;
};

// The latest UTC second representable by the resolver and market date inputs.
export const MAX_MARKET_TIMESTAMP = 253_402_300_799;

const termFields = [
  "closes_at", "question", "resolution_rule", "resolve_by", "resolves_at",
  "source_event_id", "source_kind", "source_url", "version", "void_rule",
] as const;

export function objectRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Expected an object.");
  return input as Record<string, unknown>;
}

export function importUrl(source: Exclude<SourceKind, "official">, id: string) {
  if (source === "polymarket" && /^[1-9][0-9]{0,19}$/.test(id)) return "https://gamma-api.polymarket.com/markets/" + id;
  if (source === "kalshi" && /^[A-Z0-9][A-Z0-9._-]{0,95}$/.test(id)) return "https://api.elections.kalshi.com/trade-api/v2/markets/" + id;
  throw new Error("Enter a valid " + (source === "kalshi" ? "Kalshi ticker" : "Polymarket market ID") + ".");
}

function checkedText(input: unknown, label: string, size: number) {
  if (typeof input !== "string" || /^[\p{White_Space}]*$/u.test(input)
    || /[\uD800-\uDFFF]/u.test(input) || new TextEncoder().encode(input).byteLength > size) {
    throw new Error(label + " must contain 1 to " + size + " UTF-8 bytes.");
  }
  return input;
}

function timestamp(input: unknown) {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input <= 0 || input > MAX_MARKET_TIMESTAMP) {
    throw new Error("Use valid UTC timestamps through year 9999.");
  }
  return input;
}

export function parseTerms(input: unknown): MarketTerms {
  const raw = objectRecord(input);
  if (raw.version !== 1 || Object.keys(raw).length !== termFields.length || !termFields.every(key => Object.hasOwn(raw, key))) {
    throw new Error("Use version 1 market terms.");
  }
  const source = raw.source_kind;
  if (source !== "official" && source !== "polymarket" && source !== "kalshi") throw new Error("Choose a supported source.");
  const id = checkedText(raw.source_event_id, "Source event ID", 128);
  const sourceUrl = checkedText(raw.source_url, "Source URL", 650);
  if (!isPublicHttpsUrl(sourceUrl)) {
    throw new Error("Use a public HTTPS evidence URL.");
  }
  if (source !== "official" && sourceUrl !== importUrl(source, id)) throw new Error("The source URL must match the imported market.");
  const closesAt = timestamp(raw.closes_at);
  const resolvesAt = timestamp(raw.resolves_at);
  const resolveBy = timestamp(raw.resolve_by);
  if (closesAt > resolvesAt || resolvesAt >= resolveBy) {
    throw new Error("Set the review time at or after the betting cutoff and before the refund deadline.");
  }
  return {
    version: 1,
    question: checkedText(raw.question, "Question", 300),
    source_kind: source,
    source_url: sourceUrl,
    source_event_id: id,
    resolution_rule: checkedText(raw.resolution_rule, "Resolution rules", 8_000),
    void_rule: checkedText(raw.void_rule, "Void rules", 1_000),
    closes_at: closesAt,
    resolves_at: resolvesAt,
    resolve_by: resolveBy,
  };
}

export function canonicalTerms(terms: MarketTerms) {
  const valid = parseTerms(terms);
  return JSON.stringify(Object.fromEntries(termFields.map(key => [key, valid[key]])));
}

export async function hashTerms(terms: MarketTerms) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalTerms(terms)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
