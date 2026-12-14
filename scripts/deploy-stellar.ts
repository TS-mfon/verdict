import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Address, Keypair, Operation, StrKey, hash, scValToNative, xdr } from "@stellar/stellar-sdk";
import { CCTP_ROUTES, CCTP_TOKEN_MESSENGER_MINTER, USDC_SAC } from "../src/lib/config.ts";
import { newStellarRpc, prepareOperation, stellarAddress, submitStellar } from "../src/lib/stellar.ts";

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
  const wasm = await readFile(process.argv[2] || "contracts/stellar/target/wasm32v1-none/release/stellar_prediction_market.wasm");
  const rpc = newStellarRpc(process.env.STELLAR_RPC_URL);
  async function execute(operation: xdr.Operation) {
    const envelope = await prepareOperation(rpc, curator.publicKey(), operation);
    envelope.sign(curator);
    return submitStellar(rpc, envelope);
  }
  const upload = await execute(Operation.uploadContractWasm({ wasm }));
  const created = await execute(Operation.createCustomContract({
    address: new Address(curator.publicKey()),
    wasmHash: hash(wasm),
    salt: randomBytes(32),
    constructorArgs: [
      stellarAddress(curator.publicKey()), stellarAddress(relayer),
      stellarAddress(USDC_SAC), stellarAddress(CCTP_TOKEN_MESSENGER_MINTER),
      xdr.ScVal.scvVec(CCTP_ROUTES.map(route => xdr.ScVal.scvU32(route.domain))),
    ],
  }));
  const vault = created.returnValue && scValToNative(created.returnValue);
  if (typeof vault !== "string" || !StrKey.isValidContract(vault)) throw new Error("Deployment confirmed. Resolve the vault address from " + created.txHash);
  console.log(JSON.stringify({ vault, curator: curator.publicKey(), relayer, uploadTx: upload.txHash, deployTx: created.txHash }, null, 2));
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Stellar deployment failed."); process.exitCode = 1; });
