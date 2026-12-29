import { ammBuy, ammSell, parseUsdc, pooledReturn, withSlippage } from "./amounts.ts";
import type { PublicMarket } from "./public.ts";
import type { ChainMarket, Side } from "./stellar.ts";

export type TradeAction = "Buy" | "Sell";
type Pool = Pick<ChainMarket, "kind" | "yesReserve" | "noReserve" | "yesTotal" | "noTotal" | "collateral">;
export type MarketFilter = "All markets" | "Ending soon" | "Pooled" | "Tradable" | "Settled" | "Watching";

export function parseTradeInput(input: string) {
  let value = input.trim();
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(value)) value = value.replaceAll(",", "");
  if (value.startsWith(".")) value = "0" + value;
  if (value.endsWith(".")) value = value.slice(0, -1);
  try { return parseUsdc(value); } catch { return 0n; }
}

export function marketFigures(pool: Pool | null) {
  if (!pool) return null;
  const amm = pool.kind === "Amm";
  const total = amm ? pool.yesReserve + pool.noReserve : pool.yesTotal + pool.noTotal;
  if (total <= 0n) return null;
  const yes = Number((amm ? pool.noReserve : pool.yesTotal) * 100n / total);
  return { yes, no: 100 - yes };
}

/**
 * Dust in a fresh pool can otherwise print a misleading 0¢ / 100¢ quote.
 * An untraded AMM seed also sits at an artificial 50/50 until the first
 * order. Until the pool has real activity, collateral, and a non-extreme
 * price, the imported source quote is the better public figure.
 */
export function meaningfulMarketFigures(pool: Pool | null, minimumCollateral = 1_0000000n) {
  const figures = marketFigures(pool);
  if (!figures || !pool || pool.collateral < minimumCollateral) return null;
  if (pool.kind === "Amm" && pool.yesTotal === 0n && pool.noTotal === 0n) return null;
  return figures.yes > 0 && figures.yes < 100 ? figures : null;
}

export function quoteTrade(pool: Pool | null, side: Side, action: TradeAction, amount: bigint) {
  if (!pool || amount <= 0n) return null;
  if (pool.kind === "Pooled") {
    if (action === "Sell") return null;
    const payout = pooledReturn(side === "Yes" ? pool.yesTotal : pool.noTotal, pool.yesTotal + pool.noTotal, amount);
    return { pay: amount, receive: 0n, shares: 0n, payout, minimum: 0n };
  }
  const [selected, other] = side === "Yes" ? [pool.yesReserve, pool.noReserve] : [pool.noReserve, pool.yesReserve];
  const output = action === "Sell" ? ammSell(selected, other, amount) : ammBuy(selected, other, amount);
  if (output <= 0n) return null;
  const protectedAmount = withSlippage(output, 100);
  const minimum = protectedAmount > 0n ? protectedAmount : 1n;
  return action === "Sell"
    ? { pay: 0n, receive: output, shares: amount, payout: 0n, minimum }
    : { pay: amount, receive: 0n, shares: output, payout: output, minimum };
}

export function selectMarkets(markets: PublicMarket[], filter: MarketFilter, search: string, now: number) {
  const query = search.trim().toLocaleLowerCase();
  const matches = markets.filter(market => market.terms.question.toLocaleLowerCase().includes(query));
  if (filter === "All markets") return matches;
  if (filter === "Watching") return matches;
  if (filter === "Ending soon") return matches.filter(market => !market.outcome && market.closesAt > now)
    .sort((a, b) => a.closesAt - b.closesAt);
  if (filter === "Settled") return matches.filter(market => !!market.outcome);
  return matches.filter(market => market.kind === (filter === "Pooled" ? "Pooled" : "Amm"));
}
