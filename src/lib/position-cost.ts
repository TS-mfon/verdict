/**
 * Compatibility re-exports for the old browser-local cost book. Cost basis now
 * lives in the server portfolio ledger (`src/lib/portfolio.ts`).
 */
export { applyTradeToBook, costBookFromTrades, emptyCostBasis, emptyCostBook } from "./portfolio.ts";
export type { CostBasis, CostBook } from "./portfolio.ts";
