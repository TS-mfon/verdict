import type { Side } from "./stellar.ts";

export type CostBasis = {
  yesCost: string;
  noCost: string;
  yesShares: string;
  noShares: string;
  updatedAt: number;
};
type Book = Record<string, CostBasis>;
const empty = (): CostBasis => ({ yesCost: "0", noCost: "0", yesShares: "0", noShares: "0", updatedAt: 0 });

function key(owner: string) {
  return "verdict:cost:" + owner;
}

export function readCostBook(owner: string): Book {
  if (!owner || typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(key(owner)) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Book : {};
  } catch { return {}; }
}

export function costBasisFor(owner: string, marketId: string): CostBasis | undefined {
  const value = readCostBook(owner)[marketId];
  if (!value) return undefined;
  try {
    return {
      yesCost: BigInt(value.yesCost).toString(), noCost: BigInt(value.noCost).toString(),
      yesShares: BigInt(value.yesShares).toString(), noShares: BigInt(value.noShares).toString(),
      updatedAt: Number(value.updatedAt) || 0,
    };
  } catch { return undefined; }
}

export function recordTradeCost(owner: string, marketId: string, side: Side, action: "Buy" | "Sell", usdc: bigint, shares: bigint) {
  if (!owner || typeof window === "undefined" || usdc < 0n || shares < 0n) return;
  const book = readCostBook(owner);
  const current = book[marketId] ?? empty();
  const next: CostBasis = { ...current, updatedAt: Date.now() };
  const sideName = side === "Yes" ? "yes" : "no";
  const costKey = sideName + "Cost" as "yesCost" | "noCost";
  const sharesKey = sideName + "Shares" as "yesShares" | "noShares";
  let cost = BigInt(current[costKey]);
  let held = BigInt(current[sharesKey]);
  if (action === "Buy") {
    cost += usdc;
    held += shares;
  } else if (held > 0n) {
    const sold = shares > held ? held : shares;
    const released = sold === held ? cost : cost * sold / held;
    cost = cost > released ? cost - released : 0n;
    held -= sold;
  }
  next[costKey] = cost.toString();
  next[sharesKey] = held.toString();
  book[marketId] = next;
  try { localStorage.setItem(key(owner), JSON.stringify(book)); } catch { /* Storage can be full or disabled. */ }
}

export function clearCostBasis(owner: string, marketId: string) {
  if (!owner || typeof window === "undefined") return;
  const book = readCostBook(owner);
  delete book[marketId];
  try { localStorage.setItem(key(owner), JSON.stringify(book)); } catch { /* Storage can be full or disabled. */ }
}
