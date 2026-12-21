export type PortfolioSource = "wallet" | "passkey" | "telegram";

export type PortfolioTrade = {
  txHash: string;
  owner: string;
  marketId: string;
  side: "Yes" | "No";
  action: "Buy" | "Sell";
  usdc: string;
  shares: string;
  ledger?: number;
  observedAt: number;
  source: PortfolioSource;
  vault: string;
};

export type CostBasis = {
  yesCost: string;
  noCost: string;
  yesShares: string;
  noShares: string;
  updatedAt: number;
};

export type CostBook = Record<string, CostBasis>;

export function emptyCostBasis(): CostBasis {
  return { yesCost: "0", noCost: "0", yesShares: "0", noShares: "0", updatedAt: 0 };
}

export function emptyCostBook(): CostBook {
  return {};
}

function nonNegative(value: string): bigint {
  try {
    const parsed = BigInt(value);
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

function safeNumber(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/**
 * Applies one verified trade using average-cost accounting. The input book is
 * never mutated; a fresh book is returned so React state and request handlers
 * can compare references safely.
 */
export function applyTradeToBook(book: CostBook, trade: Pick<PortfolioTrade, "marketId" | "side" | "action" | "usdc" | "shares" | "observedAt">): CostBook {
  const current = book[trade.marketId] ?? emptyCostBasis();
  const sideName = trade.side === "Yes" ? "yes" : "no";
  const costKey = sideName + "Cost" as "yesCost" | "noCost";
  const sharesKey = sideName + "Shares" as "yesShares" | "noShares";
  const usdc = nonNegative(trade.usdc);
  const shares = nonNegative(trade.shares);
  let cost = BigInt(current[costKey]);
  let held = BigInt(current[sharesKey]);
  if (trade.action === "Buy") {
    cost += usdc;
    held += shares;
  } else if (held > 0n) {
    const sold = shares > held ? held : shares;
    const released = sold === held ? cost : cost * sold / held;
    cost = cost > released ? cost - released : 0n;
    held -= sold;
  }
  return {
    ...book,
    [trade.marketId]: {
      ...current,
      [costKey]: cost.toString(),
      [sharesKey]: held.toString(),
      updatedAt: Math.max(current.updatedAt, safeNumber(trade.observedAt) * 1_000),
    },
  };
}

/**
 * Rebuilds the complete cost book from a ledger. Trades are applied oldest
 * first so a sell always sees the buy that funded it.
 */
export function costBookFromTrades(trades: readonly PortfolioTrade[]): CostBook {
  const ordered = [...trades].sort((a, b) => {
    if (a.observedAt !== b.observedAt) return a.observedAt - b.observedAt;
    if ((a.ledger ?? 0) !== (b.ledger ?? 0)) return (a.ledger ?? 0) - (b.ledger ?? 0);
    return a.txHash.localeCompare(b.txHash);
  });
  return ordered.reduce<CostBook>((book, trade) => applyTradeToBook(book, trade), emptyCostBook());
}

export function sortTradesNewestFirst(trades: readonly PortfolioTrade[]): PortfolioTrade[] {
  return [...trades].sort((a, b) => {
    if (a.observedAt !== b.observedAt) return b.observedAt - a.observedAt;
    if ((a.ledger ?? 0) !== (b.ledger ?? 0)) return (b.ledger ?? 0) - (a.ledger ?? 0);
    return b.txHash.localeCompare(a.txHash);
  });
}

export function trackedMarketIds(book: CostBook): string[] {
  return Object.entries(book)
    .filter(([, value]) => {
      try {
        return BigInt(value.yesCost) > 0n || BigInt(value.noCost) > 0n || BigInt(value.yesShares) > 0n || BigInt(value.noShares) > 0n;
      } catch {
        return false;
      }
    })
    .map(([marketId]) => marketId);
}
