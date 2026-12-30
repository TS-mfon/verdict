import { StrKey, xdr } from "@stellar/stellar-sdk";
import type { SmartAccountKit } from "smart-account-kit";
import type { AppConfig } from "./config.ts";
import { newStellarRpc, requireStellarReceiptHash } from "./stellar.ts";
import type { SignedWalletOperation, WalletRecorder, WalletStage } from "./wallet.ts";

const preferenceKey = "verdict-wallet-mode";
const pendingPrefix = "verdict-passkey-operation";
const pendingCreateKey = "verdict-passkey-pending-create";
let kitPromise: Promise<SmartAccountKit> | undefined;

type SmartConfig = NonNullable<AppConfig["smartAccount"]>;
type PendingPasskeyCreate = { credentialId: string; contractId: string; createdAt: number };

export type PasskeySession = { owner: string; mode: "passkey" };

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = "cause" in error ? (error as Error & { cause?: unknown }).cause : undefined;
    return [error.name, error.message, cause ? errorText(cause) : ""].filter(Boolean).join(" ");
  }
  return typeof error === "string" ? error : "";
}

function passkeyCeremonyError(error: unknown, action: "create" | "connect") {
  const text = errorText(error).toLowerCase();
  if (/notallowederror|cancelled|canceled|timed out|timeout|abort/.test(text)) {
    return new Error(action === "create"
      ? "Passkey creation was cancelled or timed out. Nothing was deployed. Try again when you are ready."
      : "Passkey verification was cancelled or timed out. Try again.");
  }
  if (/not supported|webauthn_not_supported/.test(text)) {
    return new Error("This browser does not support passkey accounts.");
  }
  if (/invalid config|missing config|configuration|not configured/.test(text)) {
    return new Error("Passkey accounts are not configured correctly on this deployment.");
  }
  if (/not found on-chain|not been deployed|does not exist/.test(text)) {
    return new Error("That passkey does not have a deployed account yet. Create or retry account setup first.");
  }
  return new Error(action === "create"
    ? "We could not create a passkey. Try again."
    : "We could not verify that passkey. Try again.");
}

function sponsorshipError(error: unknown) {
  const text = errorText(error).toLowerCase();
  if (/origin is not allowed|cors|cross-origin/.test(text)) {
    return new Error("The sponsorship service rejected this website. Try again in a moment.");
  }
  if (/temporarily unavailable|unavailable|service unavailable/.test(text)) {
    return new Error("The sponsorship service is temporarily unavailable. Try again in a moment.");
  }
  if (/rate|too many|429|busy|limit/.test(text)) {
    return new Error("The sponsorship service is busy. Wait a moment and try again.");
  }
  if (/timed out|timeout|408|504/.test(text)) {
    return new Error("The sponsorship service took too long to respond. Try again.");
  }
  if (/failed to fetch|fetch failed|network|offline|econn|enotfound|502|503|500/.test(text)) {
    return new Error("Could not reach the sponsorship service. Check your connection and try again.");
  }
  if (/insufficient|balance|fund|pool/.test(text)) {
    return new Error("The sponsorship pool is temporarily unavailable. Try again shortly.");
  }
  return new Error("We could not sponsor your passkey account. Try again in a moment.");
}

function readPendingCreate(): PendingPasskeyCreate | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(pendingCreateKey) ?? "null") as Partial<PendingPasskeyCreate> | null;
    return typeof value?.credentialId === "string" && value.credentialId
      && typeof value.contractId === "string" && StrKey.isValidContract(value.contractId)
      && Number.isSafeInteger(value.createdAt)
      ? value as PendingPasskeyCreate : undefined;
  } catch {
    return undefined;
  }
}

function rememberPendingCreate(credentialId: string, contractId: string) {
  try {
    localStorage.setItem(pendingCreateKey, JSON.stringify({ credentialId, contractId, createdAt: Date.now() } satisfies PendingPasskeyCreate));
  } catch { /* Storage may be unavailable; the passkey still fails safely. */ }
}

function clearPendingCreate() {
  try { localStorage.removeItem(pendingCreateKey); } catch { /* Ignore disabled storage. */ }
}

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

  const pending = readPendingCreate();
  if (pending) {
    const stored = await kit.credentials.getAll().catch(() => []);
    if (stored.some(credential => credential.credentialId === pending.credentialId)) {
      let deployment: Awaited<ReturnType<typeof kit.credentials.deploy>> | undefined;
      try {
        deployment = await kit.credentials.deploy(pending.credentialId, { autoSubmit: true, forceMethod: "relayer" });
      } catch (error) {
        const detail = errorText(error);
        if (/not found in storage/i.test(detail)) {
          clearPendingCreate();
        } else {
          const existing = await kit.connectWallet({ credentialId: pending.credentialId, contractId: pending.contractId }).catch(() => null);
          if (existing && existing.contractId === pending.contractId) {
            clearPendingCreate();
            rememberWalletMode("passkey");
            return { owner: existing.contractId, mode: "passkey" };
          }
          console.error("Pending passkey deployment retry failed.", detail.slice(0, 300));
          throw sponsorshipError(error);
        }
      }
      if (deployment?.submitResult?.success) {
        const connected = await kit.connectWallet({ credentialId: pending.credentialId, contractId: deployment.contractId }).catch(() => null);
        if (!connected || connected.contractId !== deployment.contractId) {
          throw new Error("Your passkey account deployed, but its session could not be restored. Reload and unlock it with your passkey.");
        }
        clearPendingCreate();
        rememberWalletMode("passkey");
        return { owner: connected.contractId, mode: "passkey" };
      }
      if (deployment) {
        const detail = deployment.submitResult && !deployment.submitResult.success ? deployment.submitResult.error : undefined;
        console.error("Sponsored passkey deployment retry failed.", errorText(detail).slice(0, 300));
        const alreadyDeployed = await kit.connectWallet({ credentialId: pending.credentialId, contractId: pending.contractId }).catch(() => null);
        if (alreadyDeployed && alreadyDeployed.contractId === pending.contractId) {
          clearPendingCreate();
          rememberWalletMode("passkey");
          return { owner: alreadyDeployed.contractId, mode: "passkey" };
        }
        throw sponsorshipError(detail);
      }
    } else {
      clearPendingCreate();
    }
  }

  let result;
  try {
    result = await kit.createWallet("Verdict", userName.trim() || "Verdict trader", {
      autoSubmit: true,
      forceMethod: "relayer",
    });
  } catch (error) {
    console.error("Passkey creation failed.", errorText(error).slice(0, 300));
    throw passkeyCeremonyError(error, "create");
  }
  if (!StrKey.isValidContract(result.contractId)) throw new Error("The passkey account did not return a valid contract address.");
  if (!result.submitResult?.success) {
    const detail = result.submitResult && !result.submitResult.success ? result.submitResult.error : undefined;
    console.error("Sponsored passkey deployment failed.", errorText(detail).slice(0, 300));
    rememberPendingCreate(result.credentialId, result.contractId);
    throw sponsorshipError(detail);
  }
  clearPendingCreate();
  rememberWalletMode("passkey");
  return { owner: result.contractId, mode: "passkey" };
}

export async function connectPasskey(config: AppConfig): Promise<PasskeySession> {
  if (!passkeySupported(config)) throw new Error("This browser does not support passkey accounts.");
  const kit = await getKit(config);
  let result;
  try {
    result = await kit.connectWallet({ prompt: true });
  } catch (error) {
    console.error("Passkey connection failed.", errorText(error).slice(0, 300));
    throw passkeyCeremonyError(error, "connect");
  }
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
  } catch (error) {
    console.warn("Passkey session restore failed.", errorText(error).slice(0, 300));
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
  let result;
  try {
    result = await kit.connectWallet();
    if (!result || result.contractId !== owner) {
      if (result) await kit.disconnect().catch(() => {});
      result = await kit.connectWallet({ prompt: true });
    }
  } catch (error) {
    console.error("Passkey unlock failed.", errorText(error).slice(0, 300));
    throw passkeyCeremonyError(error, "connect");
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
