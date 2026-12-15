import { Address, Asset, Contract, Horizon, Networks, Operation, StrKey, Transaction, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import type { AppConfig } from "./config.ts";
import { USDC_ISSUER } from "./config.ts";
import { smartWalletOperation } from "./passkey.ts";
import { retryTransient } from "./retry.ts";
import { assertTestnet, newStellarRpc, prepareOperation, requireStellarReceiptHash, signedWindowEnded, submitStellar, toHex } from "./stellar.ts";

export type SignedWalletOperation = { txHash: string; envelope: string; expiresAt: number };
export type WalletStage = "preparing" | "approve" | "confirming";
export type WalletRecorder = (submission: SignedWalletOperation) => void | Promise<void>;

type WalletSdk = typeof import("@stellar/varial-sdk");
const TESTNET_HORIZON = "https://horizon-testnet.stellar.org";

export class WalletAccountChangedError extends Error {
  constructor(readonly address: string, message = "Your wallet account changed. Review your request again.") {
    super(message);
  }
}

async function checkNetwork(sdk: WalletSdk) {
  const result = await sdk.getNetwork();
  if (result.error) throw new Error(result.error.message);
  if (result.networkPassphrase !== Networks.TESTNET) throw new WalletAccountChangedError("", "Switch your wallet to Stellar Testnet.");
}

async function requireWalletAccount(sdk: WalletSdk, owner: string) {
  const { address, error } = await sdk.getAddress();
  if (error || !StrKey.isValidEd25519PublicKey(address)) {
    throw new WalletAccountChangedError("", "Reconnect your wallet to continue.");
  }
  await checkNetwork(sdk);
  if (address !== owner) throw new WalletAccountChangedError(address);
}

export async function connectWallet() {
  const sdk = await import("@stellar/varial-sdk");
  const { isConnected, error } = await sdk.isConnected();
  if (error || !isConnected) throw new Error("Open Freighter or Varial to connect your account.");
  await checkNetwork(sdk);
  const result = await sdk.requestAccess();
  if (result.error || !StrKey.isValidEd25519PublicKey(result.address)) throw new Error(result.error?.message ?? "Choose an account in your wallet.");
  return result.address;
}

export async function existingWallet() {
  const sdk = await import("@stellar/varial-sdk");
  const { address, error } = await sdk.getAddress();
  if (error || !StrKey.isValidEd25519PublicKey(address)) return "";
  await checkNetwork(sdk);
  return address;
}

export async function connectPayoutWallet() {
  const provider = (window as Window & { ethereum?: { request(args: { method: string }): Promise<unknown> } }).ethereum;
  if (!provider) throw new Error("Open your payout wallet or enter its address under Other options.");
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const address: unknown = Array.isArray(accounts) ? accounts[0] : undefined;
  if (typeof address !== "string" || !/^0x[0-9a-f]{40}$/i.test(address) || /^0x0{40}$/i.test(address)) {
    throw new Error("Choose a valid payout wallet.");
  }
  return address;
}

/**
 * A Testnet wallet created by Friendbot still needs a USDC trustline before it
 * can hold the faucet payment or deposit into the vault. The user approves this
 * classic Stellar transaction once; the server faucet then sends test USDC.
 */
export async function ensureUsdcTrustline(_config: AppConfig, owner: string) {
  if (!StrKey.isValidEd25519PublicKey(owner)) return false;
  const sdk = await import("@stellar/varial-sdk");
  await requireWalletAccount(sdk, owner);
  const server = new Horizon.Server(TESTNET_HORIZON);
  server.httpClient.defaults.timeout = 20_000;
  let account;
  try { account = await retryTransient(() => server.loadAccount(owner)); }
  catch { throw new Error("Your Testnet wallet is not active yet. Add test funds to create it first."); }
  const hasTrustline = account.balances.some(balance =>
    "asset_code" in balance && balance.asset_code === "USDC" && balance.asset_issuer === USDC_ISSUER);
  if (hasTrustline) return true;
  const fee = await retryTransient(() => server.fetchBaseFee());
  const changeTrust = new TransactionBuilder(account, { fee: String(fee), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER) }))
    .setTimeout(180)
    .build();
  const signed = await sdk.signTransaction(changeTrust.toXDR(), { address: owner, networkPassphrase: Networks.TESTNET });
  if (signed.error || !signed.signedTxXdr || signed.signerAddress !== owner) {
    throw new Error(signed.error?.message ?? "Approve the USDC trustline using the connected account.");
  }
  const envelope = TransactionBuilder.fromXDR(signed.signedTxXdr, Networks.TESTNET);
  if (!(envelope instanceof Transaction) || !envelope.signatures.length || toHex(envelope.hash()) !== toHex(changeTrust.hash())) {
    throw new Error("The wallet returned a different trustline transaction.");
  }
  const receipt = await retryTransient(() => server.submitTransaction(envelope));
  if (receipt.hash !== toHex(envelope.hash())) throw new Error("Stellar did not confirm the USDC trustline.");
  return true;
}

const invalidApproval = "The app could not verify your previous approval. Check your activity before retrying.";

function approvalArgs(method: string, args: xdr.ScVal[]) {
  // Price limits can change across reviews of the same trade or withdrawal.
  const priceBound = (method === "buy" || method === "sell") && args.length === 5;
  const feeBound = method === "withdraw_cctp" && args.length === 6;
  return priceBound || feeBound ? args.slice(0, -1) : args;
}

async function operationDigest(operation: xdr.Operation) {
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(operation.toXdr()));
  return toHex(new Uint8Array(hash))!;
}

function readApproval(raw: string, key: string, owner: string, contract: Contract, method: string, identity: string, requested: string) {
  const submission = JSON.parse(raw) as SignedWalletOperation | null;
  if (typeof submission?.envelope !== "string" || typeof submission.txHash !== "string") throw new Error(invalidApproval);
  const tx = TransactionBuilder.fromXDR(submission.envelope, Networks.TESTNET);
  if (!(tx instanceof Transaction) || tx.source !== owner || tx.operations.length !== 1 ||
      !tx.signatures.length || toHex(tx.hash()) !== submission.txHash ||
      !Number.isSafeInteger(submission.expiresAt) || submission.expiresAt <= 0 || Number(tx.timeBounds?.maxTime) !== submission.expiresAt) {
    throw new Error(invalidApproval);
  }
  const operation = tx.operations[0];
  if (operation.type !== "invokeHostFunction" || operation.source && operation.source !== owner ||
      operation.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const call = operation.func.value;
  if (Address.fromScAddress(call.contractAddress).toString() !== contract.contractId() ||
      call.functionName.toString() !== method || contract.call(method, ...approvalArgs(method, call.args)).toXdr("base64") !== identity) {
    return undefined;
  }
  return { key, submission, tx, exact: contract.call(method, ...call.args).toXdr("base64") === requested };
}

async function findApproval(contract: Contract, owner: string, method: string, args: xdr.ScVal[], operation: xdr.Operation) {
  const prefix = ["stellar-markets-approval", contract.contractId(), owner, ""].join(":");
  const stableArgs = approvalArgs(method, args);
  const stableOperation = stableArgs === args ? operation : contract.call(method, ...stableArgs);
  const key = prefix + await operationDigest(stableOperation);
  const identity = stableOperation.toXdr("base64");
  const requested = operation.toXdr("base64");
  const current = localStorage.getItem(key);
  if (current !== null) {
    try {
      const saved = readApproval(current, key, owner, contract, method, identity, requested);
      if (saved) return { key, saved };
    } catch { throw new Error(invalidApproval); }
    throw new Error(invalidApproval);
  }
  if (stableArgs === args) return { key };

  // Older releases used the full operation, including the price limit, as the storage key.
  const legacyKey = prefix + await operationDigest(operation);
  let saved: ReturnType<typeof readApproval>;
  for (let i = 0; i < localStorage.length; i++) {
    const candidate = localStorage.key(i);
    if (!candidate?.startsWith(prefix)) continue;
    const raw = localStorage.getItem(candidate);
    if (raw === null) continue;
    let approval: ReturnType<typeof readApproval>;
    try { approval = readApproval(raw, candidate, owner, contract, method, identity, requested); }
    catch { if (candidate === legacyKey) throw new Error(invalidApproval); }
    if (!approval) continue;
    if (saved) throw new Error(invalidApproval);
    saved = approval;
  }
  return { key, saved };
}

export async function walletOperation(
  config: AppConfig, owner: string, method: string, args: xdr.ScVal[],
  record?: WalletRecorder,
  stage?: (status: WalletStage) => void,
) {
  if (!config.vault) throw new Error("Trading is unavailable right now.");
  if (StrKey.isValidContract(owner)) return smartWalletOperation(config, owner, method, args, record, stage);
  stage?.("preparing");
  const sdk = await import("@stellar/varial-sdk");
  await requireWalletAccount(sdk, owner);
  const client = newStellarRpc(config.rpcUrl);
  const contract = new Contract(config.vault);
  const operation = contract.call(method, ...args);
  const { key, saved } = await findApproval(contract, owner, method, args, operation);
  if (saved) {
    const pending = saved.submission;
    await assertTestnet(client);
    const receipt = await client.getTransaction(pending.txHash);
    if (receipt.status !== "NOT_FOUND") requireStellarReceiptHash(receipt, pending.txHash);
    if (receipt.status === "SUCCESS") {
      await record?.(pending);
      localStorage.removeItem(saved.key);
      return receipt;
    }
    if (receipt.status === "FAILED") {
      localStorage.removeItem(saved.key);
      throw new Error("Your previous request did not go through. Try again to make a new request.");
    }
    if (signedWindowEnded(receipt, pending.expiresAt)) localStorage.removeItem(saved.key);
    else {
      if (!saved.exact) {
        throw new Error("Confirmation is pending. Check Stellar transaction " + pending.txHash + " before retrying.");
      }
      await record?.(pending);
      await requireWalletAccount(sdk, owner);
      stage?.("confirming");
      const confirmed = await submitStellar(client, saved.tx);
      localStorage.removeItem(saved.key);
      return confirmed;
    }
  }

  const draft = await prepareOperation(client, owner, operation);
  await requireWalletAccount(sdk, owner);
  stage?.("approve");
  const signed = await sdk.signTransaction(draft.toXDR(), { address: owner, networkPassphrase: Networks.TESTNET });
  if (signed.error || !signed.signedTxXdr || signed.signerAddress !== owner) {
    throw new Error(signed.error?.message ?? "Approve the transaction using the connected account.");
  }
  const envelope = TransactionBuilder.fromXDR(signed.signedTxXdr, Networks.TESTNET);
  if (!(envelope instanceof Transaction) || !envelope.signatures.length || toHex(envelope.hash()) !== toHex(draft.hash())) {
    throw new Error("The wallet returned a different transaction.");
  }
  const submission = { txHash: toHex(envelope.hash())!, envelope: envelope.toXDR(), expiresAt: Number(envelope.timeBounds?.maxTime) };
  localStorage.setItem(key, JSON.stringify(submission));
  await record?.(submission);
  await requireWalletAccount(sdk, owner);
  stage?.("confirming");
  const confirmed = await submitStellar(client, envelope);
  localStorage.removeItem(key);
  return confirmed;
}
