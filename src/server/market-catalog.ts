import { categorizeMarket } from "../lib/categories.ts";
import type { PublicMarket } from "../lib/public.ts";
import { parseTerms } from "../lib/terms.ts";
import type { JournalStore } from "./journal-store.ts";

export function withCategory(market: PublicMarket): PublicMarket {
  if (!market.metadata || market.metadata.category) return market;
  const category = categorizeMarket({
    question: market.terms.question,
    eventTitle: market.metadata.eventTitle,
    slug: market.metadata.slug,
  });
  return { ...market, metadata: { ...market.metadata, category: category.slug, categoryLabel: category.label } };
}

export async function marketCatalogFromJournal(journal: JournalStore): Promise<PublicMarket[]> {
  const [rows, metadata] = await Promise.all([journal.listMarkets(), journal.listMarketMetadata()]);
  const terms = await journal.getTermsMany(rows.map(row => row.termsHash));
  const live = new Map(metadata.map(entry => [entry.marketId, entry]));
  return rows.map(row => {
    const canonical = terms.get(row.termsHash);
    if (!canonical) return undefined;
    try {
      const metadata = live.get(row.id);
      const market: PublicMarket = {
        ...row,
        terms: parseTerms(JSON.parse(canonical)),
        ...(metadata ? { metadata } : {}),
      };
      return market;
    } catch {
      console.warn("Market %s has invalid stored terms.", row.id);
      return undefined;
    }
  }).filter((value): value is PublicMarket => value !== undefined);
}
