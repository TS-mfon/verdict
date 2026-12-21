import { publicConfig } from "../lib/server-config.ts";
import type { Side } from "../lib/stellar.ts";
import type { JournalStore } from "./journal-store.ts";

/**
 * After an operator trade is confirmed, persist the same verified ledger entry
 * a wallet or passkey trade would produce. A ledger outage must not undo a
 * confirmed on-chain trade, so this helper only logs failures.
 */
export async function recordOperatorTrade(journal: JournalStore, input: {
  owner: string; marketId: string; side: Side; action: "Buy" | "Sell";
  usdc: bigint; shares: bigint; txHash: string; observedAt?: number; ledger?: number;
}): Promise<void> {
  const { vault } = publicConfig();
  if (!vault) return;
  try {
    await journal.recordPortfolioTrade({
      txHash: input.txHash.replace(/^0x/i, "").toLowerCase(),
      owner: input.owner,
      marketId: input.marketId,
      side: input.side,
      action: input.action,
      usdc: input.usdc.toString(),
      shares: input.shares.toString(),
      ledger: input.ledger,
      observedAt: input.observedAt ?? Math.floor(Date.now() / 1_000),
      source: "telegram",
      vault,
    });
  } catch (error) {
    console.warn("Telegram trade ledger sync failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
  }
}
