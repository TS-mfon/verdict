import type { PublicMarket } from "./public.ts";
import type { ChainMarket, MarketPosition } from "./stellar.ts";
import type { CostBasis } from "./position-cost.ts";

export type PositionMark = {
  value: bigint;
  cost?: bigint;
  pnl?: bigint;
  pnlPercent?: number;
  yesValue: bigint;
  noValue: bigint;
  yesPrice: number;
  noPrice: number;
  status: "open" | "won" | "lost" | "void" | "claimed";
};

function sourcePrice(market: PublicMarket, side: "yes" | "no") {
  const value = Number(side === "yes" ? market.metadata?.yesPrice : market.metadata?.noPrice);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

export function markPosition(market: PublicMarket, chain: ChainMarket | null, position: MarketPosition, cost?: CostBasis): PositionMark {
  const outcome = chain?.outcome?.toUpperCase() ?? market.outcome;
  const yesPrice = chain ? Number((chain.kind === "Amm" ? chain.noReserve : chain.yesTotal) * 10_000n
    / ((chain.kind === "Amm" ? chain.yesReserve + chain.noReserve : chain.yesTotal + chain.noTotal) || 1n)) / 10_000
    : sourcePrice(market, "yes") ?? 0.5;
  const noPrice = 1 - yesPrice;
  let yesValue = 0n;
  let noValue = 0n;
  let status: PositionMark["status"] = "open";
  if (position.claimed) status = "claimed";
  if (outcome === "VOID") {
    status = position.claimed ? "claimed" : "void";
    if (!position.claimed) {
      if (market.kind === "Amm") {
        yesValue = position.yes / 2n;
        noValue = position.no / 2n;
      } else {
        yesValue = position.yes;
        noValue = position.no;
      }
    }
  } else if (outcome === "YES" || outcome === "NO") {
    status = position.claimed ? "claimed" : "won";
    if (!position.claimed) {
      if (market.kind === "Amm") {
        yesValue = outcome === "YES" ? position.yes : 0n;
        noValue = outcome === "NO" ? position.no : 0n;
      } else if (outcome === "YES") {
        yesValue = chain?.yesTotal ? position.yes * (chain.yesTotal + chain.noTotal) / chain.yesTotal : position.yes;
      } else {
        noValue = chain?.noTotal ? position.no * (chain.noTotal + chain.yesTotal) / chain.noTotal : position.no;
      }
    }
  } else if (market.kind === "Amm") {
    yesValue = BigInt(Math.round(Number(position.yes) * yesPrice));
    noValue = BigInt(Math.round(Number(position.no) * noPrice));
  } else {
    yesValue = position.yes;
    noValue = position.no;
    status = "open";
  }
  const value = yesValue + noValue;
  if ((outcome === "YES" || outcome === "NO") && !position.claimed && value === 0n && position.yes + position.no > 0n) {
    status = "lost";
  }
  const totalCost = cost ? BigInt(cost.yesCost) + BigInt(cost.noCost) : undefined;
  const pnl = totalCost !== undefined && !position.claimed ? value - totalCost : undefined;
  return {
    value, cost: totalCost, pnl,
    pnlPercent: totalCost && totalCost > 0n && pnl !== undefined ? Number(pnl * 10_000n / totalCost) / 100 : undefined,
    yesValue, noValue, yesPrice, noPrice, status,
  };
}
