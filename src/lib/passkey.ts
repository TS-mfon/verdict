import { StrKey, xdr } from "@stellar/stellar-sdk";
import type { SmartAccountKit } from "smart-account-kit";
import type { AppConfig } from "./config.ts";
import { newStellarRpc, requireStellarReceiptHash } from "./stellar.ts";
import type { SignedWalletOperation, WalletRecorder, WalletStage } from "./wallet.ts";

const preferenceKey = "verdict-wallet-mode";
const pendingPrefix = "verdict-passkey-operation";
let kitPromise: Promise<SmartAccountKit> | undefined;

type SmartConfig = NonNullable<AppConfig["smartAccount"]>;

export type PasskeySession = { owner: string; mode: "passkey" };

function smartConfig(config: AppConfig): SmartConfig {
  const smart = config.smartAccount;
  if (!smart?.enabled) throw new Error("Passkey accounts are not enabled for this deployment.");
  if (!smart.accountWasmHash || !smart.webauthnVerifier) throw new Error("Passkey account configuration is incomplete.");
  return smart;
}

export function passkeySupported(config: AppConfig) {
  return !!config.smartAccount?.enabled && typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined";
}

export function rememberWalletMode(mode: "extension" | "passkey") {
  localStorage.setItem(preferenceKey, mode);
}

export function storedWalletMode() {
  return localStorage.getItem(preferenceKey) === "passkey" ? "passkey" as const : "extension" as const;
}

export function forgetWalletMode() {
  localStorage.removeItem(preferenceKey);
}

async function getKit(config: AppConfig) {
  const smart = smartConfig(config);
  if (!kitPromise) {
    kitPromise = import("smart-account-kit").then(({ SmartAccountKit, IndexedDBStorage }) => new SmartAccountKit({
      rpcUrl: smart.rpcUrl,
      networkPassphrase: "Test SDF Network ; September 2015",
      accountWasmHash: smart.accountWasmHash,
      webauthnVerifierAddress: smart.webauthnVerifier,
      ed25519VerifierAddress: smart.ed25519Verifier,
      relayerUrl: smart.relayerUrl,
      rpName: "Verdict",
      storage: new IndexedDBStorage(),
    }));
  }
  return kitPromise;
}

export async function createPasskey(config: AppConfig, userName: string): Promise<PasskeySession> {
  if (!passkeySupported(config)) throw new Error("This browser does not support passkey accounts.");
  const smart = smartConfig(config);
  if (!smart.relayerUrl) throw new Error("Sponsored passkey accounts need a configured relayer.");
  const kit = await getKit(config);
  const result = await kit.createWallet("Verdict", userName.trim() || "Verdict trader", {
    autoSubmit: true,
    forceMethod: "relayer",
  });
  if (!StrKey.isValidContract(result.contractId)) throw new Error("The passkey account did not return a valid contract address.");
  if (!result.submitResult?.success) {
    const detail = result.submitResult && !result.submitResult.success ? result.submitResult.error.message : "";
    if (detail) console.error("Sponsored passkey deployment failed.", detail.slice(0, 200));
    throw new Error("We could not sponsor your passkey account. Try again in a moment.");
  }
  rememberWalletMode("passkey");
  return { owner: result.contractId, mode: "passkey" };
}

export async function connectPasskey(config: AppConfig): Promise<PasskeySession> {
  if (!passkeySupported(config)) throw new Error("This browser does not support passkey accounts.");
  const kit = await getKit(config);
  const result = await kit.connectWallet({ prompt: true });
  if (!result || !StrKey.isValidContract(result.contractId)) throw new Error("No passkey account was selected.");
  rememberWalletMode("passkey");
  return { owner: result.contractId, mode: "passkey" };
}

export async function existingPasskey(config: AppConfig, requireRemembered = true): Promise<string> {
  if (!passkeySupported(config) || (requireRemembered && storedWalletMode() !== "passkey")) return "";
  try {
    const kit = await getKit(config);
    const result = await kit.connectWallet();
    return result && StrKey.isValidContract(result.contractId) ? result.contractId : "";
  } catch {
    return "";
  }
}

/**
 * Mini Apps run in a fresh WebView, so the browser's wallet-mode preference
 * may be missing even though the passkey exists. Unlock the exact smart
 * account linked to the Telegram chat; a different passkey is never accepted
 * because withdrawals must remain owner-authorized.
 */
export async function unlockPasskeyForOwner(config: AppConfig, owner: string): Promise<string> {
  if (!passkeySupported(config)) throw new Error("This device does not support passkeys. Open Verdict in a browser to withdraw.");
  if (!StrKey.isValidContract(owner)) throw new Error("This account is not a passkey smart account.");
  const kit = await getKit(config);
  if (kit.contractId === owner) {
    rememberWalletMode("passkey");
    return owner;
  }
  let result = await kit.connectWallet();
  if (!result || result.contractId !== owner) {
    if (result) await kit.disconnect().catch(() => {});
    result = await kit.connectWallet({ prompt: true });
  }
  if (!result || !StrKey.isValidContract(result.contractId)) throw new Error("No passkey account was selected.");
  if (result.contractId !== owner) {
    await kit.disconnect().catch(() => {});
    throw new Error("That passkey belongs to a different Verdict account. Use the passkey linked to this Telegram chat.");
  }
  rememberWalletMode("passkey");
  return result.contractId;
}

export async function disconnectPasskey(config: AppConfig) {
  if (!config.smartAccount?.enabled) return;
  try {
    const kit = await getKit(config);
    await kit.disconnect();
  } finally {
    forgetWalletMode();
  }
}

function operationKey(owner: string, method: string, args: xdr.ScVal[]) {
  const payload = [owner, method, ...args.map((arg) => arg.toXDR("base64"))].join("|");
  let hash = 2166136261;
  for (let index = 0; index < payload.length; index++) {
    hash ^= payload.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return pendingPrefix + ":" + (hash >>> 0).toString(16);
}

type PendingPasskeyOperation = { hash: string; expiresAt: number };

function readPending(key: string): PendingPasskeyOperation | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<PendingPasskeyOperation> | null;
    return typeof value?.hash === "string" && /^[a-f0-9]{64}$/.test(value.hash) && Number.isSafeInteger(value.expiresAt)
      ? value as PendingPasskeyOperation : undefined;
  } catch {
    return undefined;
  }
}

async function confirmPasskeyReceipt(config: AppConfig, hash: string) {
  const client = newStellarRpc(config.rpcUrl);
  for (let attempt = 0; attempt < 20; attempt++) {
    const receipt = await client.getTransaction(hash).catch(() => undefined);
    if (receipt && receipt.status !== "NOT_FOUND") requireStellarReceiptHash(receipt, hash);
    if (receipt?.status === "SUCCESS") return receipt;
    if (receipt?.status === "FAILED") {
      throw new Error("The Stellar transaction failed. Review its receipt " + hash + ".");
    }
    await new Promise(resolve => setTimeout(resolve, 1_500));
  }
  throw new Error("Confirmation is pending. Check Stellar transaction " + hash + " before retrying.");
}

/**
 * Smart-account transactions are submitted through the passkey relayer. The
 * relayer supplies the Stellar source account and fees, so the source-account
 * envelope checks used by extension wallets do not apply. We persist the final
 * hash to make a dropped receipt recoverable without asking for a second
 * signature while the network still recognises the first submission.
 */
export async function smartWalletOperation(
  config: AppConfig,
  owner: string,
  method: string,
  args: xdr.ScVal[],
  record?: WalletRecorder,
  stage?: (status: WalletStage) => void,
) {
  const smart = smartConfig(config);
  if (!config.vault) throw new Error("Trading is unavailable right now.");
  if (!StrKey.isValidContract(owner)) throw new Error("Reconnect your passkey account.");
  if (!smart.relayerUrl) throw new Error("Sponsored transactions are not configured for this deployment.");

  const key = operationKey(owner, method, args);
  const pending = readPending(key);
  if (pending) {
    stage?.("confirming");
    if (Date.now() < pending.expiresAt * 1000) {
      let receipt: Awaited<ReturnType<typeof confirmPasskeyReceipt>>;
      try {
        receipt = await confirmPasskeyReceipt(config, pending.hash);
      } catch (error) {
        if (error instanceof Error && /The Stellar transaction failed/.test(error.message)) localStorage.removeItem(key);
        throw error;
      }
      localStorage.removeItem(key);
      const submission: SignedWalletOperation = { txHash: pending.hash, envelope: "", expiresAt: pending.expiresAt };
      await record?.(submission);
      return { ...receipt, txHash: pending.hash };
    } else {
      const receipt = await newStellarRpc(config.rpcUrl).getTransaction(pending.hash).catch(() => undefined);
      if (receipt?.status === "SUCCESS") {
        requireStellarReceiptHash(receipt, pending.hash);
        localStorage.removeItem(key);
        const submission: SignedWalletOperation = { txHash: pending.hash, envelope: "", expiresAt: pending.expiresAt };
        await record?.(submission);
        return { ...receipt, txHash: pending.hash };
      }
      if (receipt && receipt.status !== "NOT_FOUND") {
        localStorage.removeItem(key);
        throw new Error("Your previous passkey request did not go through. Try again.");
      }
      localStorage.removeItem(key);
    }
  }

  const kit = await getKit(config);
  if (kit.contractId !== owner) await unlockPasskeyForOwner(config, owner);

  stage?.("approve");
  const result = await kit.executeAndSubmit(config.vault, method, args, { forceMethod: "relayer" });
  if (!result.success) throw new Error(result.error.message || "The passkey account could not complete this request.");
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  localStorage.setItem(key, JSON.stringify({ hash: result.hash, expiresAt } satisfies PendingPasskeyOperation));
  await record?.({ txHash: result.hash, envelope: "", expiresAt });
  stage?.("confirming");
  const receipt = await confirmPasskeyReceipt(config, result.hash);
  localStorage.removeItem(key);
  return { ...receipt, txHash: result.hash };
}
