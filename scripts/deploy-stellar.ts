import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Address, Keypair, Operation, StrKey, hash, scValToNative, xdr } from "@stellar/stellar-sdk";
import { CCTP_ROUTES, CCTP_TOKEN_MESSENGER_MINTER, USDC_SAC } from "../src/lib/config.ts";
import { newStellarRpc, prepareOperation, stellarAddress, submitStellar } from "../src/lib/stellar.ts";

function option(name: string) {
  const prefix = `--${name}=`;
  return process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  const secret = process.env.STELLAR_CURATOR_SECRET;
  const relayer = process.env.NEXT_PUBLIC_RELAYER_ADDRESS;
  if (!secret || !relayer || !StrKey.isValidEd25519PublicKey(relayer)) {
    throw new Error("Set the testnet curator secret and the relayer public address.");
  }
  const curator = Keypair.fromSecret(secret);
  if (process.env.NEXT_PUBLIC_CURATOR_ADDRESS && process.env.NEXT_PUBLIC_CURATOR_ADDRESS !== curator.publicKey()) {
    throw new Error("The curator secret does not match NEXT_PUBLIC_CURATOR_ADDRESS.");
  }
  const positional = process.argv.slice(2).filter(argument => !argument.startsWith("--"));
  const wasmPath = option("wasm") || positional[0] || "contracts/stellar/target/wasm32v1-none/release/stellar_prediction_market.wasm";
  const manifestPath = option("manifest") || positional[1] || "artifacts/deployments/stellar-testnet-v2.json";
  const wasm = await readFile(wasmPath);
  if (!wasm.length) throw new Error("The contract WASM is empty. Rebuild it before deploying.");
  const rpc = newStellarRpc(process.env.STELLAR_RPC_URL);
  async function execute(operation: xdr.Operation) {
    const envelope = await prepareOperation(rpc, curator.publicKey(), operation);
    envelope.sign(curator);
    return submitStellar(rpc, envelope);
  }
  const upload = await execute(Operation.uploadContractWasm({ wasm }));
  const wasmHashBytes = hash(wasm);
  const wasmHash = Buffer.from(wasmHashBytes).toString("hex");
  const created = await execute(Operation.createCustomContract({
    address: new Address(curator.publicKey()),
    wasmHash: wasmHashBytes,
    salt: randomBytes(32),
    constructorArgs: [
      stellarAddress(curator.publicKey()), stellarAddress(relayer),
      stellarAddress(USDC_SAC), stellarAddress(CCTP_TOKEN_MESSENGER_MINTER),
      xdr.ScVal.scvVec(CCTP_ROUTES.map(route => xdr.ScVal.scvU32(route.domain))),
    ],
  }));
  const vault = created.returnValue && scValToNative(created.returnValue);
  if (typeof vault !== "string" || !StrKey.isValidContract(vault)) throw new Error("Deployment confirmed. Resolve the vault address from " + created.txHash);
  const operator = process.env.NEXT_PUBLIC_OPERATOR_ADDRESS?.trim();
  if (operator && !StrKey.isValidEd25519PublicKey(operator)) throw new Error("NEXT_PUBLIC_OPERATOR_ADDRESS is not a valid Stellar account.");
  const manifest = {
    network: "stellar-testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
    rpcUrl: process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    contract: "PredictionMarket",
    version: "v2",
    vault,
    curator: curator.publicKey(),
    relayer,
    operator: operator || null,
    usdcSac: USDC_SAC,
    cctpTokenMessengerMinter: CCTP_TOKEN_MESSENGER_MINTER,
    cctpRoutes: CCTP_ROUTES.map(route => ({ domain: route.domain, chainId: route.chainId, label: route.label })),
    wasmHash,
    uploadTransaction: upload.txHash,
    uploadLedger: upload.ledger,
    deployTransaction: created.txHash,
    deployLedger: created.ledger,
    startLedger: created.ledger,
    explorer: `https://stellar.expert/explorer/testnet/contract/${vault}`,
    verifiedAt: new Date().toISOString().slice(0, 10),
  };
  if (manifestPath) {
    const output = resolve(manifestPath);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(manifest, null, 2) + "\n");
  }
  console.log(JSON.stringify(manifest, null, 2));
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Stellar deployment failed."); process.exitCode = 1; });
