import { createHash } from "node:crypto";
import type { Hex } from "viem";
import { GenLayer, genlayerNetwork, genlayerResolutionLookup } from "../src/server/genlayer.ts";
import { hash32 } from "../src/server/journal.ts";

const canonical = (value: unknown) => JSON.stringify(value, Object.keys(value as Record<string, unknown>).sort(), 0)
  .replace(/,"/g, ',"').replace(/:/g, ":");
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

async function main() {
  const vault = process.env.NEXT_PUBLIC_STELLAR_VAULT!;
  const resolver = process.env.GENLAYER_CONTRACT_ADDRESS!;
  const key = `0x${hash32(process.env.GENLAYER_SIGNER_KEY!)}` as Hex;
  const now = Math.floor(Date.now() / 1000);
  const terms = {
    version: 1,
    question: "Will Andrew Bailey be the next Attorney General?",
    source_kind: "polymarket",
    source_url: "https://gamma-api.polymarket.com/markets/3244610",
    source_event_id: "3244610",
    resolution_rule: "Use the source market's final binary settlement. YES if the Yes outcome settles at 1, NO if the No outcome settles at 1, VOID if both settle at 0.5.",
    void_rule: "Refund if the source market explicitly settles invalid or both outcomes settle at 0.5.",
    closes_at: now - 7200,
    resolves_at: now - 300,
    resolve_by: now + 7200,
  };
  const termsJson = JSON.stringify(terms, Object.keys(terms).sort());
  const termsHash = sha256(termsJson);
  const marketKey = `${termsHash}:${vault}:1`;
  const attemptId = "live-genlayer-1";
  const network = genlayerNetwork(process.env.GENLAYER_NETWORK);
  const lookup = genlayerResolutionLookup(process.env.GENLAYER_RESOLUTION_LOOKUP);
  const genlayer = new GenLayer(network, process.env.GENLAYER_RPC_URL!, resolver, key, lookup);
  const signed = await genlayer.prepareResolution(marketKey, termsJson, termsHash, attemptId);
  console.log(JSON.stringify({ submission: signed.hash, marketKey, termsHash, attemptId }, null, 2));
  await genlayer.send(signed);
  const protocolId = hash32(signed.hash);
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const result = await genlayer.resolution(protocolId, marketKey, termsHash, attemptId);
    if (result.state !== "pending") {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error("resolution is still pending");
}
main().catch(e => { console.error(e); process.exit(1); });
