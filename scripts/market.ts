import { readFile } from "node:fs/promises";
import { Contract, Keypair } from "@stellar/stellar-sdk";
import { parseUsdc } from "../src/lib/amounts.ts";
import { fetchMarketImport } from "../src/lib/imports.ts";
import { verifiedMarket } from "../src/lib/publication.ts";
import { publicConfig } from "../src/lib/server-config.ts";
import { canonicalTerms, hashTerms, parseTerms } from "../src/lib/terms.ts";
import { bytes32, i128, newStellarRpc, prepareOperation, submitStellar, u64, variant } from "../src/lib/stellar.ts";
import { openJournal } from "../src/server/journal-store.ts";

async function main() {
  const [command, first, second, third] = process.argv.slice(2);
  if (command === "import" && second && (first === "polymarket" || first === "kalshi")) {
    const terms = await fetchMarketImport(first, second);
    console.log(JSON.stringify(terms, null, 2));
    return;
  }
  if (command !== "create" || !second || (first !== "pooled" && first !== "amm")) {
    throw new Error("Use import <polymarket|kalshi> <id>, or create <pooled|amm> <terms.json> [seed USDC].");
  }
  const terms = parseTerms(JSON.parse(await readFile(second, "utf-8")));
  if (terms.closes_at <= Math.floor(Date.now() / 1000)) throw new Error("The betting cutoff must be in the future.");
  if (first === "amm" && !third) throw new Error("Specify an AMM seed in USDC.");
  const seed = third && first === "amm" ? parseUsdc(third) : 0n;
  const config = publicConfig();
  const secret = process.env.STELLAR_CURATOR_SECRET;
  if (!config.vault || !config.curator || !secret) throw new Error("Configure the vault, curator public account, and STELLAR_CURATOR_SECRET.");
  const curator = Keypair.fromSecret(secret);
  if (curator.publicKey() !== config.curator) throw new Error("The curator secret does not match the configured curator account.");
  const commitment = await hashTerms(terms);
  const journal = openJournal();
  try {
    await journal.bindVault(config.vault);
    await journal.putTerms(commitment, canonicalTerms(terms));
  } finally { await journal.close(); }

  const client = newStellarRpc(process.env.STELLAR_RPC_URL || config.rpcUrl);
  const call = new Contract(config.vault).call("create_market", bytes32(commitment), u64(terms.closes_at),
    u64(terms.resolves_at), u64(terms.resolve_by), variant(first === "amm" ? "Amm" : "Pooled"), i128(seed));
  const envelope = await prepareOperation(client, curator.publicKey(), call);
  envelope.sign(curator);
  const receipt = await submitStellar(client, envelope);
  const market = verifiedMarket(receipt, Buffer.from(envelope.hash()).toString("hex"), config.vault, config.curator, terms, commitment);
  const published = openJournal();
  try {
    await published.bindVault(config.vault);
    await published.recordConfirmedMarket(market);
  } finally { await published.close(); }
  console.log(JSON.stringify({ marketId: market.id, termsHash: commitment, transaction: receipt.txHash }));
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Market command failed."); process.exitCode = 1; });
