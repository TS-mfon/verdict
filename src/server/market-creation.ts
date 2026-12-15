import { Contract, Keypair } from "@stellar/stellar-sdk";
import { canonicalTerms, hashTerms, type MarketTerms } from "../lib/terms.ts";
import { verifiedMarket } from "../lib/publication.ts";
import { publicConfig } from "../lib/server-config.ts";
import { bytes32, i128, newStellarRpc, prepareOperation, submitStellar, u64, variant } from "../lib/stellar.ts";
import type { JournalStore } from "./journal-store.ts";
import type { MarketData } from "./journal.ts";

export type CreateMarketOptions = {
  kind?: "Pooled" | "Amm";
  seed?: bigint;
  rpcUrl?: string;
};

/**
 * Create one market with the configured curator key, verify the emitted
 * `mkt_new` event, then publish its canonical terms and market row together.
 */
export async function createMarketOnStellar(
  terms: MarketTerms, journal: JournalStore, options: CreateMarketOptions = {},
): Promise<MarketData> {
  if (terms.closes_at <= Math.floor(Date.now() / 1_000)) throw new Error("The betting cutoff must be in the future.");
  const kind = options.kind ?? "Pooled";
  const seed = options.seed ?? 0n;
  if (kind === "Amm" && seed <= 0n) throw new Error("An AMM market needs a positive USDC seed.");
  if (kind === "Pooled" && seed !== 0n) throw new Error("A pooled market must not be seeded.");
  const config = publicConfig();
  const secret = process.env.STELLAR_CURATOR_SECRET;
  if (!config.vault || !config.curator || !secret) {
    throw new Error("Configure the vault, curator public account, and STELLAR_CURATOR_SECRET.");
  }
  const curator = Keypair.fromSecret(secret);
  if (curator.publicKey() !== config.curator) throw new Error("The curator secret does not match the configured curator account.");

  const commitment = await hashTerms(terms);
  await journal.putTerms(commitment, canonicalTerms(terms));
  const client = newStellarRpc(options.rpcUrl ?? process.env.STELLAR_RPC_URL ?? config.rpcUrl);
  const call = new Contract(config.vault).call("create_market", bytes32(commitment), u64(terms.closes_at),
    u64(terms.resolves_at), u64(terms.resolve_by), variant(kind), i128(seed));
  const envelope = await prepareOperation(client, curator.publicKey(), call);
  envelope.sign(curator);
  const receipt = await submitStellar(client, envelope);
  const market = verifiedMarket(receipt, Buffer.from(envelope.hash()).toString("hex"), config.vault, config.curator, terms, commitment);
  await journal.recordConfirmedMarket(market);
  return market;
}
