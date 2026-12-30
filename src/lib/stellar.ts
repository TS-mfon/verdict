import {
  Account, Address, BASE_FEE, Contract, FeeBumpTransaction, Networks, StrKey, Transaction, TransactionBuilder,
  encodeMuxedContractAddress, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { TESTNET_RPC, USDC_ISSUER } from "./config.ts";
import type { AppConfig } from "./config.ts";
import { retryTransient } from "./retry.ts";

export type Side = "Yes" | "No";
export type MarketKind = "Pooled" | "Amm";
export type Outcome = "Yes" | "No" | "Void";
export type ChainMarket = {
  creator: string;
  kind: MarketKind;
  termsHash: string;
  closesAt: number;
  resolvesAt: number;
  resolveBy: number;
  yesTotal: bigint;
  noTotal: bigint;
  yesReserve: bigint;
  noReserve: bigint;
  collateral: bigint;
  outcome: Outcome | null;
  genlayerTx: string | null;
  evidenceHash: string | null;
  lpClaimed: boolean;
};

export function toHex(bytes: Uint8Array | null | undefined) {
  return bytes ? Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("") : null;
}

export function stellarReceiptMatchesHash(receipt: Pick<rpc.Api.GetSuccessfulTransactionResponse, "envelopeXdr">, hash: string): boolean {
  const expected = hash.replace(/^0x/i, "").toLowerCase();
  const envelope = TransactionBuilder.fromXDR(receipt.envelopeXdr, Networks.TESTNET);
  return toHex(envelope.hash()) === expected || (envelope instanceof FeeBumpTransaction && toHex(envelope.innerTransaction.hash()) === expected);
}

export function requireStellarReceiptHash(receipt: Pick<rpc.Api.GetSuccessfulTransactionResponse, "envelopeXdr">, hash: string) {
  if (!stellarReceiptMatchesHash(receipt, hash)) throw new Error("Confirmation is pending. Check Stellar transaction " + hash + " before retrying.");
}

export function bytes32(value: string) {
  const hex = value.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("Expected a 32-byte value.");
  return nativeToScVal(Uint8Array.from(hex.match(/.{2}/g)!, pair => Number.parseInt(pair, 16)));
}

export function stellarAddress(value: string) {
  return Address.fromString(value).toScVal();
}

export function i128(value: bigint) {
  return nativeToScVal(value, { type: "i128" });
}

export function u64(value: bigint | string | number) {
  return nativeToScVal(BigInt(value), { type: "u64" });
}

export function variant(value: string) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(value)]);
}

export function remoteEvmRecipient(value: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) throw new Error("Enter a valid nonzero EVM wallet address.");
  return bytes32(value.slice(2).padStart(64, "0"));
}

export function muxedDepositAddress(vault: string, id: bigint) {
  if (!StrKey.isValidContract(vault) || id < 1n || id >= 1n << 64n) throw new Error("Invalid deposit address.");
  return encodeMuxedContractAddress(vault, id.toString());
}

export function verifyMuxedDeposit(value: string, vault: string) {
  const address = Address.fromString(value);
  if (address.type !== "muxedContract" || !StrKey.isValidContract(vault)
    || Address.contract(address.toBuffer().subarray(0, 32)).toString() !== vault
    || address.toBuffer().subarray(32).every(byte => byte === 0)) {
    throw new Error("Use a deposit address issued by this vault.");
  }
  return address.toScVal();
}

function server(url: string) {
  return new rpc.Server(url, { timeout: 25_000, allowHttp: new URL(url).protocol === "http:" });
}

export async function assertTestnet(client: rpc.Server) {
  if ((await retryTransient(() => client.getNetwork())).passphrase !== Networks.TESTNET) throw new Error("Use a Stellar Testnet RPC.");
}

export function newStellarRpc(url = TESTNET_RPC) {
  return server(url);
}

function transaction(account: Account, operation: xdr.Operation) {
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(180).build();
}

export async function prepareOperation(client: rpc.Server, source: string, operation: xdr.Operation) {
  await assertTestnet(client);
  let sourceAccount: Account;
  try {
    sourceAccount = await retryTransient(() => client.getAccount(source));
  } catch (error) {
    if (error instanceof Error && /Account not found/i.test(error.message)) {
      throw new Error("This wallet is not active on Stellar Testnet yet. Add test funds first, then try again.");
    }
    throw error;
  }
  const draft = transaction(sourceAccount, operation);
  const simulation = await retryTransient(() => client.simulateTransaction(draft));
  if (rpc.Api.isSimulationRestore(simulation)) throw new Error("This operation needs archived Stellar state restored.");
  if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error("Stellar could not prepare this transaction. Check the market, balance, and wallet trustline.");
  if (simulation.result?.auth.some(entry => entry.credentials.type !== "sorobanCredentialsSourceAccount")) {
    throw new Error("The operation requires an additional authorization.");
  }
  return rpc.assembleTransaction(draft, simulation).build();
}

export async function submitStellar(client: rpc.Server, signed: Transaction) {
  const hash = toHex(signed.hash())!;
  const submitted = await retryTransient(() => client.sendTransaction(signed)).catch(() => undefined);
  if (submitted?.status === "ERROR") throw new Error("Stellar rejected the transaction.");
  for (let attempt = 0; attempt < 20; attempt++) {
    const receipt = await client.getTransaction(hash).catch(() => undefined);
    if (receipt && receipt.status !== "NOT_FOUND") requireStellarReceiptHash(receipt, hash);
    if (receipt?.status === "SUCCESS") return receipt;
    if (receipt?.status === "FAILED") throw new Error("The Stellar transaction failed. Review its receipt " + hash + ".");
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error("Confirmation is pending. Check Stellar transaction " + hash + " before retrying.");
}

export async function readContract(config: AppConfig, method: string, ...args: xdr.ScVal[]) {
  if (!config.vault) throw new Error("The Stellar Testnet vault is not configured.");
  const reader = new Account(config.curator || USDC_ISSUER, "0");
  const operation = new Contract(config.vault).call(method, ...args);
  const response = await retryTransient(
    () => server(config.rpcUrl).simulateTransaction(transaction(reader, operation)),
    4,
    900,
  );
  if (!rpc.Api.isSimulationSuccess(response) || !response.result) throw new Error("Stellar could not return the vault state.");
  return scValToNative(response.result.retval) as unknown;
}

/** Read a fresh ledger value without waiting for an archived simulation snapshot. */
export async function readContractFresh(config: AppConfig, method: string, ...args: xdr.ScVal[]) {
  if (!config.vault) throw new Error("The Stellar Testnet vault is not configured.");
  const client = server(config.rpcUrl);
  const reader = new Account(config.curator || USDC_ISSUER, "0");
  const operation = new Contract(config.vault).call(method, ...args);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await retryTransient(() => client.simulateTransaction(transaction(reader, operation)), 3, 500);
    if (!rpc.Api.isSimulationSuccess(response) || !response.result) {
      throw new Error("Stellar could not return the vault state.");
    }
    const value = scValToNative(response.result.retval) as unknown;
    if (value !== null && value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 1_100));
  }
  return null;
}

export type VaultAccount = { id: bigint; balance: bigint };
export type MarketPosition = { yes: bigint; no: bigint; claimed: boolean };
export type OperatorGrant = {
  operator: string;
  perTradeLimit: bigint;
  dailyLimit: bigint;
  expiresAt: number;
  windowStart: number;
  spent: bigint;
};
export const emptyPosition: MarketPosition = { yes: 0n, no: 0n, claimed: false };

export async function readVaultAccount(config: AppConfig, owner: string): Promise<VaultAccount> {
  const account = stellarAddress(owner);
  const [id, balance] = await Promise.all([
    readContract(config, "account_id", account),
    readContract(config, "balance", account),
  ]);
  return { id: BigInt((id as bigint | null) ?? 0n), balance: BigInt(balance as bigint) };
}

export async function readPosition(config: AppConfig, owner: string, id: string): Promise<MarketPosition> {
  const raw = await readContract(config, "position", stellarAddress(owner), u64(id)) as MarketPosition | null;
  return raw ? { yes: BigInt(raw.yes), no: BigInt(raw.no), claimed: !!raw.claimed } : emptyPosition;
}

export async function readOperatorGrant(config: AppConfig, owner: string): Promise<OperatorGrant | null> {
  const raw = await readContract(config, "operator_grant", stellarAddress(owner)) as Record<string, unknown> | null;
  if (!raw) return null;
  return {
    operator: String(raw.operator),
    perTradeLimit: BigInt(raw.per_trade_limit as bigint | number | string),
    dailyLimit: BigInt(raw.daily_limit as bigint | number | string),
    expiresAt: Number(raw.expires_at),
    windowStart: Number(raw.window_start),
    spent: BigInt(raw.spent as bigint | number | string),
  };
}

export function signedWindowEnded(receipt: Pick<rpc.Api.GetMissingTransactionResponse, "latestLedgerCloseTime" | "oldestLedgerCloseTime">, expiresAt: number) {
  return receipt.latestLedgerCloseTime > expiresAt && receipt.oldestLedgerCloseTime < expiresAt - 180;
}

export async function readMarket(config: AppConfig, marketId: string): Promise<ChainMarket | null> {
  const row = await readContract(config, "market", u64(marketId)) as Record<string, unknown> | null;
  if (!row) return null;
  const val = (field: string) => BigInt(row[field] as bigint | number | string);
  return {
    creator: String(row.creator),
    kind: (row.kind as [MarketKind])[0],
    termsHash: toHex(row.terms_hash as Uint8Array)!,
    closesAt: Number(row.closes_at),
    resolvesAt: Number(row.resolves_at),
    resolveBy: Number(row.resolve_by),
    yesTotal: val("yes_total"),
    noTotal: val("no_total"),
    yesReserve: val("yes_reserve"),
    noReserve: val("no_reserve"),
    collateral: val("collateral"),
    outcome: (row.outcome as [Outcome] | null)?.[0] ?? null,
    genlayerTx: toHex(row.genlayer_tx as Uint8Array | null),
    evidenceHash: toHex(row.evidence_hash as Uint8Array | null),
    lpClaimed: Boolean(row.lp_claimed),
  };
}
