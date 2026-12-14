import { readFile } from "node:fs/promises";
import { createAccount, createClient, isSuccessful } from "genlayer-js";
import { studioDevnet, studionet, testnetBradbury } from "genlayer-js/chains";
import { TransactionHashVariant, type Hash as ProtocolHash } from "genlayer-js/types";
import { createPublicClient, getAddress, http, parseAbiItem, parseEventLogs, zeroAddress, type Hex } from "viem";
import { GenLayer } from "../src/server/genlayer.ts";

const networks = { bradbury: testnetBradbury, studionet, "studio-dev": studioDevnet } as const;
const bradburyGenesis = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
const admitted = parseAbiItem("event NewTransaction(bytes32 indexed txId, address indexed recipient, address indexed activator)");
const created = parseAbiItem("event CreatedTransaction(bytes32 indexed txId, uint256 txSlot)");

async function retry<T>(operation: () => Promise<T>, attempts = 8): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await operation(); } catch (error) {
      last = error;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  throw last;
}

async function main() {
  const name = process.env.GENLAYER_NETWORK || "studio-dev";
  if (name !== "bradbury" && name !== "studionet" && name !== "studio-dev") throw new Error("Choose a configured GenLayer test network.");
  const chain = networks[name];
  const endpoint = process.env.GENLAYER_RPC_URL;
  const key = process.env.GENLAYER_SIGNER_KEY;
  if (!endpoint || !key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("Configure a GenLayer testnet RPC and funded deployment signer.");
  const account = createAccount(key as Hex);
  const client = createClient({ chain, endpoint, account });
  const ledger = createPublicClient({ chain, transport: http(endpoint, { timeout: 12_000, retryCount: 0 }) });
  if (await ledger.getChainId() !== chain.id) throw new Error("The configured RPC returned a different GenLayer chain ID.");
  if (name === "bradbury" && (await ledger.getBlock({ blockNumber: 0n })).hash !== bradburyGenesis) throw new Error("The RPC returned an unexpected Bradbury genesis.");

  const args = process.argv.slice(2);
  const [flag, resume] = args;
  if (args.length && (args.length !== 2 || flag !== "--resume" || !/^0x[0-9a-fA-F]{64}$/.test(resume))) {
    throw new Error("Use --resume <submission hash> to continue a deployment.");
  }
  let submission: Hex;
  if (resume) {
    submission = resume.toLowerCase() as Hex;
  } else {
    const deployment = new GenLayer(name, endpoint, zeroAddress, key as Hex);
    const signed = await deployment.prepareDeployment(new Uint8Array(await readFile("contracts/genlayer/market_resolution.py")));
    submission = signed.hash as Hex;
    console.log(JSON.stringify({ network: name, submission, operator: account.address }));
    await deployment.send(signed);
  }
  if (resume) console.log(JSON.stringify({ network: name, submission, operator: account.address }));
  const entry = await retry(() => ledger.waitForTransactionReceipt({ hash: submission, timeout: 90_000 }));
  const consensus = chain.consensusMainContract?.address;
  if (entry.status !== "success" || entry.transactionHash.toLowerCase() !== submission || entry.from.toLowerCase() !== account.address.toLowerCase()
    || !consensus || entry.to?.toLowerCase() !== consensus.toLowerCase()) {
    throw new Error("The submission receipt was unsuccessful or conflicts with the configured signer and consensus contract.");
  }
  let protocol = submission;
  let observedRecipient: string | undefined;
  if (!chain.isStudio) {
    const records = parseEventLogs({ abi: [admitted], logs: entry.logs.filter(log => log.address.toLowerCase() === consensus.toLowerCase()) });
    const fallback = parseEventLogs({ abi: [created], logs: entry.logs });
    if (records.length === 1) {
      protocol = records[0].args.txId;
      observedRecipient = records[0].args.recipient;
    } else if (records.length === 0 && fallback.length === 1) protocol = fallback[0].args.txId;
    else throw new Error("Could not identify one GenLayer admission.");
  }
  const deadline = Date.now() + 15 * 60_000;
  let finalization: Hex | undefined;
  while (Date.now() < deadline) {
    const receipt = await retry(() => client.getTransaction({ hash: protocol as ProtocolHash }));
    if (receipt.lifecycle.state === "canceled") throw new Error("GenLayer canceled this deployment.");
    if (receipt.lifecycle.state === "finalized") {
      if (!isSuccessful(receipt)) throw new Error("The GenLayer deployment finalized with an execution error.");
      const candidate = receipt.recipient ?? receipt.to_address;
      if (!candidate) throw new Error("The final receipt omitted the contract address.");
      const address = getAddress(candidate);
      if (observedRecipient && address.toLowerCase() !== observedRecipient.toLowerCase()) throw new Error("GenLayer returned two deployment addresses.");
      const probe = await retry(() => client.readContract({
        address, functionName: "get_resolution", args: [""], transactionHashVariant: TransactionHashVariant.LATEST_FINAL,
      }));
      if (probe !== "") throw new Error("The finalized contract returned an unexpected result.");
      console.log(JSON.stringify({ network: name, resolver: address, protocolTransaction: protocol, submission, operator: account.address }, null, 2));
      return;
    }
    if (!chain.isStudio && !finalization) {
      const fact = await client.advanced.getTransactionLifecycle({ hash: protocol as ProtocolHash });
      if (fact.decisionActive && fact.resolutionAction === "Finalize") finalization = await retry(() => client.finalizeTransaction({ account, txId: protocol as ProtocolHash }));
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error("GenLayer deployment is pending. Resume with " + submission);
}

main().catch(error => { console.error(error instanceof Error ? error.message : "GenLayer deployment failed."); process.exitCode = 1; });
