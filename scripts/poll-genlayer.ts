import type { Hex } from "viem";
import { GenLayer, genlayerNetwork, genlayerResolutionLookup } from "../src/server/genlayer.ts";
import { hash32 } from "../src/server/journal.ts";
async function main() {
  const [submission, marketKey, termsHash, attemptId] = process.argv.slice(2);
  if (!submission || !marketKey || !termsHash || !attemptId) throw new Error("usage: poll-genlayer <submission> <marketKey> <termsHash> <attemptId>");
  const genlayer = new GenLayer(
    genlayerNetwork(process.env.GENLAYER_NETWORK),
    process.env.GENLAYER_RPC_URL!,
    process.env.GENLAYER_CONTRACT_ADDRESS!,
    `0x${hash32(process.env.GENLAYER_SIGNER_KEY!)}` as Hex,
    genlayerResolutionLookup(process.env.GENLAYER_RESOLUTION_LOOKUP),
  );
  const protocolId = hash32(submission);
  const deadline = Date.now() + 10 * 60_000;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const result = await genlayer.resolution(protocolId, marketKey, termsHash, attemptId);
      console.log(JSON.stringify(result));
      if (result.state !== "pending") return;
    } catch (e) { lastError = e instanceof Error ? e.message : String(e); console.error("poll:", lastError.slice(0, 180)); }
    await new Promise(r => setTimeout(r, 5000));
  }
  throw new Error("still pending; last error: " + lastError);
}
main().catch(e => { console.error(e); process.exit(1); });
