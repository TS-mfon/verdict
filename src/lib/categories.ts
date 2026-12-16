export const MARKET_CATEGORIES = [
  {
    slug: "sports",
    label: "Sports",
    keywords: ["nba", "nfl", "mlb", "nhl", "mls", "ucl", "premier league", "la liga", "serie a", "bundesliga", "vs",
      "game", "match", "championship", "champions", "finals", "final", "super bowl", "world cup", "olympics",
      "tennis", "grand slam", "f1", "formula 1", "ufc", "boxing", "cricket", "football", "soccer", "basketball",
      "baseball", "hockey", "playoffs", "league", "tournament", "us open", "wimbledon", "pga", "golf", "masters",
      "trail blazers", "nuggets", "bulls"],
  },
  {
    slug: "crypto",
    label: "Crypto",
    keywords: ["bitcoin", "btc", "ethereum", "eth", "solana", "sol", "xrp", "ripple", "dogecoin", "doge", "crypto",
      "stablecoin", "usdc", "usdt", "blockchain", "coinbase", "binance", "defi", "nft", "memecoin", "satoshi", "halving"],
  },
  {
    slug: "tech",
    label: "Tech",
    keywords: ["ai", "artificial intelligence", "openai", "anthropic", "chatgpt", "gpt", "gemini", "llm", "apple",
      "google", "microsoft", "nvidia", "tesla", "spacex", "starship", "launch", "model", "software", "chip",
      "semiconductor", "quantum", "robot", "robotaxi", "meta", "amazon", "tiktok", "twitter", "x.com"],
  },
  {
    slug: "culture",
    label: "Culture",
    keywords: ["movie", "film", "oscar", "academy award", "grammy", "album", "music", "celebrity", "box office",
      "tv", "television", "netflix", "streaming", "avengers", "marvel", "disney", "game award", "video game",
      "song", "artist", "concert", "tour", "ticket", "broadway", "eurovision"],
  },
  {
    slug: "economy",
    label: "Economy",
    keywords: ["fed", "federal reserve", "interest rate", "rate cut", "rate hike", "inflation", "cpi", "gdp",
      "recession", "stock", "s&p", "nasdaq", "dow", "oil", "gas", "treasury", "bond", "unemployment", "jobs report",
      "tariff", "trade deal", "earnings", "ipo", "gold", "silver", "commodity", "housing", "mortgage"],
  },
  {
    slug: "politics",
    label: "Politics",
    keywords: ["election", "president", "presidential", "senate", "congress", "parliament", "prime minister",
      "minister", "trump", "biden", "democrat", "republican", "governor", "mayor", "vote", "impeach", "cabinet",
      "poll", "primary", "nominee", "white house", "supreme court", "law", "bill", "shutdown"],
  },
  {
    slug: "world",
    label: "World",
    keywords: ["war", "ceasefire", "ukraine", "russia", "israel", "gaza", "iran", "china", "taiwan", "venezuela",
      "nato", "united nations", "sanction", "military", "invasion", "peace deal", "border", "refugee", "coup"],
  },
] as const;

export type MarketCategory = (typeof MARKET_CATEGORIES)[number]["slug"] | "other";
export const MARKET_CATEGORY_SLUGS = [...MARKET_CATEGORIES.map(category => category.slug), "other"] as const;
export const categoryLabel = (slug: string | undefined) =>
  MARKET_CATEGORIES.find(category => category.slug === slug)?.label ?? "Other";

type CategoryInput = {
  question?: string;
  eventTitle?: string;
  slug?: string;
  description?: string;
  tags?: string[];
};

function normalize(value: string) {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

function padded(values: Array<string | undefined>) {
  const text = values
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map(normalize)
    .filter(Boolean)
    .join(" ");
  return text ? ` ${text} ` : "";
}

function fromText(text: string) {
  if (!text) return undefined;
  for (const category of MARKET_CATEGORIES) {
    if (category.keywords.some(keyword => {
      const normalized = normalize(keyword);
      return normalized.length > 0 && text.includes(` ${normalized} `);
    })) return { slug: category.slug, label: category.label };
  }
  return undefined;
}

/**
 * Polymarket's list endpoint does not always include a category. Classify from
 * the same public fields users see so imported markets are stable across
 * syncs, including older rows that predate stored categories.
 */
export function categorizeMarket(input: CategoryInput): { slug: MarketCategory; label: string } {
  for (const tag of input.tags ?? []) {
    const exact = normalize(tag);
    const category = MARKET_CATEGORIES.find(item => item.slug === exact || normalize(item.label) === exact);
    if (category) return { slug: category.slug, label: category.label };
  }
  const primary = fromText(padded([input.question, input.eventTitle]));
  if (primary) return primary;
  const structured = fromText(padded([input.slug, ...(input.tags ?? [])]));
  if (structured) return structured;
  const description = fromText(padded([input.description]));
  if (description) return description;
  return { slug: "other", label: "Other" };
}

export function marketCategory(slug: string | undefined) {
  const known = MARKET_CATEGORIES.find(category => category.slug === slug);
  return known ? { slug: known.slug, label: known.label } : { slug: "other" as const, label: "Other" };
}
