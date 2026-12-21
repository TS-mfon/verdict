import { publicConfig } from "../lib/server-config.ts";
import { costBookFromTrades, sortTradesNewestFirst, type CostBook, type PortfolioTrade } from "../lib/portfolio.ts";
import { assertTestnet, newStellarRpc } from "../lib/stellar.ts";
import type { JournalStore } from "./journal-store.ts";
import { TradeVerificationError, verifyTradeReceipt, type TradeReceipt } from "./trade-verification.ts";

export class TradeLookupError extends Error {
  constructor(readonly kind: "not-found" | "unavailable", message: string) {
    super(message);
  }
}

function rpcUrls() {
  const { rpcUrl } = publicConfig();
  const primary = process.env.STELLAR_RPC_URL?.trim() || rpcUrl;
  const archive = process.env.STELLAR_ARCHIVE_RPC_URL?.trim() || "";
  return archive && archive !== primary ? [primary, archive] : [primary];
}

async function lookupReceipt(txHash: string): Promise<TradeReceipt> {
  let lastError: unknown;
  for (const url of rpcUrls()) {
    try {
      const client = newStellarRpc(url);
      await assertTestnet(client);
      const receipt = await client.getTransaction(txHash);
      if (receipt.status === "NOT_FOUND") continue;
      return receipt as TradeReceipt;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) {
    throw new TradeLookupError("unavailable", "Stellar could not confirm this transaction right now. Try again shortly.");
  }
  throw new TradeLookupError("not-found", "That Stellar transaction was not found.");
}

export async function syncPortfolioTrade(journal: JournalStore, input: {
  owner: string; txHash: string; vault: string; operator?: string;
}): Promise<{ trade: PortfolioTrade; created: boolean; trades: PortfolioTrade[]; costBook: CostBook }> {
  const normalizedHash = input.txHash.replace(/^0x/i, "").toLowerCase();
  const receipt = await lookupReceipt(normalizedHash);
  const trade = verifyTradeReceipt({
    txHash: normalizedHash,
    owner: input.owner,
    vault: input.vault,
    operator: input.operator,
    receipt,
  });
  const created = await journal.recordPortfolioTrade(trade);
  const trades = await journal.listPortfolioTrades(input.owner);
  return { trade, created, trades, costBook: costBookFromTrades(trades) };
}

export async function readPortfolio(journal: JournalStore, owner: string): Promise<{
  trades: PortfolioTrade[]; costBook: CostBook;
}> {
  const trades = sortTradesNewestFirst(await journal.listPortfolioTrades(owner));
  return { trades, costBook: costBookFromTrades(trades) };
}
