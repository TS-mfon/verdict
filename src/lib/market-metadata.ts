/**
 * Live source metadata for an imported market. Terms are immutable and hashed
 * on Stellar, so mutable source facts (volume, liquidity, quoted prices) live
 * beside the market rather than inside its terms.
 */
export type MarketMetadata = {
  marketId: string;
  source: "polymarket";
  sourceId: string;
  question: string;
  slug?: string;
  eventTitle?: string;
  image?: string;
  category?: string;
  categoryLabel?: string;
  eventSlug?: string;
  yesTokenId?: string;
  noTokenId?: string;
  endDate?: string;
  active: boolean;
  closed: boolean;
  acceptingOrders?: boolean;
  volume?: string;
  volume24hr?: string;
  liquidity?: string;
  lastTradePrice?: string;
  bestBid?: string;
  bestAsk?: string;
  oneDayPriceChange?: string;
  yesPrice?: string;
  noPrice?: string;
  syncedAt: number;
};
