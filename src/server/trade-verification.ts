import {
  Address, FeeBumpTransaction, Networks, StrKey, Transaction, TransactionBuilder, scValToNative, xdr,
  type rpc,
} from "@stellar/stellar-sdk";
import type { PortfolioSource, PortfolioTrade } from "../lib/portfolio.ts";
import { stellarReceiptMatchesHash } from "../lib/stellar.ts";

export type TradeVerificationErrorCode =
  | "invalid-hash"
  | "not-found"
  | "failed-transaction"
  | "hash-mismatch"
  | "malformed-transaction"
  | "unsupported-call"
  | "wrong-vault"
  | "wrong-owner"
  | "wrong-operator"
  | "invalid-arguments"
  | "missing-result"
  | "malformed-metadata";

export class TradeVerificationError extends Error {
  constructor(readonly code: TradeVerificationErrorCode, message: string) {
    super(message);
  }
}

export type TradeReceipt = Pick<
  rpc.Api.GetSuccessfulTransactionResponse,
  "status" | "envelopeXdr" | "resultMetaXdr" | "returnValue" | "ledger" | "createdAt"
>;

export type VerifyTradeInput = {
  txHash: string;
  owner: string;
  vault: string;
  operator?: string;
  receipt: TradeReceipt;
};

const MAX_I128 = (1n << 127n) - 1n;
const DIRECT_METHODS = new Set(["stake", "buy", "sell"]);
const OPERATOR_METHODS = new Set(["stake_for", "buy_for", "sell_for"]);
const TRADE_METHODS = new Set([...DIRECT_METHODS, ...OPERATOR_METHODS]);

type InvokeContract = {
  contractAddress: xdr.ScAddress;
  functionName: { toString(): string };
  args: xdr.ScVal[];
};

type ParsedTradeCall = {
  method: string;
  owner: string;
  marketId: string;
  side: "Yes" | "No";
  amount: bigint;
  shares?: bigint;
  source: PortfolioSource;
  smartOwner?: string;
};

function isAddress(value: unknown): value is string {
  return typeof value === "string" && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));
}

function positive(value: unknown, label: string): bigint {
  if (typeof value === "bigint") {
    if (value <= 0n || value > MAX_I128) throw new TradeVerificationError("invalid-arguments", `${label} must be a positive amount.`);
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= 0n || parsed > MAX_I128) throw new TradeVerificationError("invalid-arguments", `${label} must be a positive amount.`);
    return parsed;
  }
  throw new TradeVerificationError("invalid-arguments", `${label} is missing or malformed.`);
}

function sideOf(value: unknown): "Yes" | "No" {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === "Yes" || raw === "No") return raw;
  throw new TradeVerificationError("invalid-arguments", "The trade side is malformed.");
}

function marketIdOf(value: unknown): string {
  if (typeof value === "bigint" && value > 0n) return value.toString();
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value)) return value;
  throw new TradeVerificationError("invalid-arguments", "The market id is malformed.");
}

function addressOf(value: unknown, label: string): string {
  if (!isAddress(value)) throw new TradeVerificationError("invalid-arguments", `${label} is not a valid Stellar address.`);
  return value;
}

function invokeContractOf(operation: unknown): InvokeContract {
  const candidate = operation as { type?: string; func?: { type?: string; invokeContract?: InvokeContract; value?: InvokeContract } };
  if (candidate?.type !== "invokeHostFunction") {
    throw new TradeVerificationError("unsupported-call", "This transaction is not a vault contract call.");
  }
  const hostFunction = candidate.func;
  const invoke = hostFunction?.invokeContract
    ?? (hostFunction?.type === "hostFunctionTypeInvokeContract" ? hostFunction.value : undefined);
  if (!invoke?.contractAddress || !invoke.functionName || !Array.isArray(invoke.args)) {
    throw new TradeVerificationError("unsupported-call", "This transaction does not invoke a contract function.");
  }
  return invoke;
}

function contractAddressOf(address: xdr.ScAddress): string {
  try {
    return Address.fromScAddress(address).toString();
  } catch {
    throw new TradeVerificationError("malformed-transaction", "The contract address could not be decoded.");
  }
}

function parseTradeArgs(method: string, args: unknown[], operator?: string): { owner: string; marketId: string; side: "Yes" | "No"; amount: bigint; shares?: bigint } {
  if (DIRECT_METHODS.has(method)) {
    if (args.length !== (method === "stake" ? 4 : 5)) {
      throw new TradeVerificationError("invalid-arguments", "The trade call has the wrong number of arguments.");
    }
    const owner = addressOf(args[0], "Owner");
    const marketId = marketIdOf(args[1]);
    const side = sideOf(args[2]);
    const amount = positive(args[3], method === "sell" ? "Shares" : "Amount");
    return { owner, marketId, side, amount, shares: method === "sell" ? amount : undefined };
  }
  if (OPERATOR_METHODS.has(method)) {
    if (args.length !== (method === "stake_for" ? 5 : 6)) {
      throw new TradeVerificationError("invalid-arguments", "The operator trade call has the wrong number of arguments.");
    }
    const operatorArg = addressOf(args[0], "Operator");
    if (!operator || operatorArg !== operator) {
      throw new TradeVerificationError("wrong-operator", "The transaction was not signed by the configured operator.");
    }
    const owner = addressOf(args[1], "Owner");
    const marketId = marketIdOf(args[2]);
    const side = sideOf(args[3]);
    const amount = positive(args[4], method === "sell_for" ? "Shares" : "Amount");
    return { owner, marketId, side, amount, shares: method === "sell_for" ? amount : undefined };
  }
  throw new TradeVerificationError("unsupported-call", "This function does not create a trade entry.");
}

function parseDirectCall(method: string, args: unknown[], source: string, owner: string, operator?: string): ParsedTradeCall {
  const parsed = parseTradeArgs(method, args, operator);
  if (OPERATOR_METHODS.has(method)) {
    if (!operator || source !== operator) throw new TradeVerificationError("wrong-operator", "The operator transaction source does not match.");
    if (parsed.owner !== owner) throw new TradeVerificationError("wrong-owner", "This trade belongs to another account.");
    return { ...parsed, method, source: "telegram" };
  }
  if (!StrKey.isValidEd25519PublicKey(owner)) {
    throw new TradeVerificationError("wrong-owner", "A direct vault trade must come from a Stellar wallet.");
  }
  if (source !== owner) throw new TradeVerificationError("wrong-owner", "This trade belongs to another account.");
  if (parsed.owner !== owner) throw new TradeVerificationError("wrong-owner", "This trade belongs to another account.");
  return { ...parsed, method, source: "wallet" };
}

function parseSmartCall(invoke: InvokeContract, vault: string, owner: string, operator?: string): ParsedTradeCall {
  if (contractAddressOf(invoke.contractAddress) !== owner) {
    throw new TradeVerificationError("wrong-owner", "This smart-account call belongs to another account.");
  }
  if (invoke.functionName.toString() !== "execute") {
    throw new TradeVerificationError("unsupported-call", "The smart-account transaction did not call execute.");
  }
  if (invoke.args.length !== 3) {
    throw new TradeVerificationError("invalid-arguments", "The smart-account execute call has the wrong shape.");
  }
  const target = addressOf(scValToNative(invoke.args[0]), "Target contract");
  if (target !== vault) throw new TradeVerificationError("wrong-vault", "The smart account called another contract.");
  const method = scValToNative(invoke.args[1]);
  if (typeof method !== "string" || !TRADE_METHODS.has(method)) {
    throw new TradeVerificationError("unsupported-call", "The smart-account call is not a trade.");
  }
  const nested = invoke.args[2];
  const nestedArgs = nested.type === "scvVec" ? (nested.vec ?? []).map((arg) => scValToNative(arg)) : undefined;
  if (!nestedArgs) throw new TradeVerificationError("invalid-arguments", "The smart-account arguments are malformed.");
  const parsed = parseTradeArgs(method, nestedArgs, operator);
  if (parsed.owner !== owner) throw new TradeVerificationError("wrong-owner", "The nested trade belongs to another account.");
  return { ...parsed, method, source: "passkey", smartOwner: owner };
}

type PositionState = { yes: bigint; no: bigint };
type MarketState = { collateral: bigint; yesTotal: bigint; noTotal: bigint };

type LedgerSnapshot = {
  positions: Map<string, PositionState>;
  markets: Map<string, MarketState>;
  balances: Map<string, bigint>;
};

function emptySnapshot(): LedgerSnapshot {
  return { positions: new Map(), markets: new Map(), balances: new Map() };
}

function toBigInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?[0-9]+$/.test(value)) return BigInt(value);
  return undefined;
}

function readEntry(entry: xdr.LedgerEntry): { key: unknown; value: unknown } | undefined {
  const data = entry.data;
  if (!data || data.type !== "contractData") return undefined;
  const contractData = data.contractData;
  if (!contractData) return undefined;
  try {
    return { key: scValToNative(contractData.key), value: scValToNative(contractData.val) };
  } catch {
    return undefined;
  }
}

function applyEntry(snapshot: LedgerSnapshot, key: unknown, value: unknown) {
  if (!Array.isArray(key) || key.length < 2) return;
  const kind = key[0];
  if (kind === "Position" && key.length >= 3) {
    const owner = key[1];
    const marketId = String(key[2]);
    const record = value as { yes?: unknown; no?: unknown } | undefined;
    if (typeof owner !== "string" || !record) return;
    snapshot.positions.set(owner + ":" + marketId, {
      yes: toBigInt(record.yes) ?? 0n,
      no: toBigInt(record.no) ?? 0n,
    });
    return;
  }
  if (kind === "Market" && key.length >= 2) {
    const marketId = String(key[1]);
    const raw = value as { market?: Record<string, unknown> } | undefined;
    const market = raw?.market;
    if (!market) return;
    snapshot.markets.set(marketId, {
      collateral: toBigInt(market.collateral) ?? 0n,
      yesTotal: toBigInt(market.yes_total) ?? 0n,
      noTotal: toBigInt(market.no_total) ?? 0n,
    });
    return;
  }
  if (kind === "Balance" && key.length >= 2) {
    const owner = key[1];
    const amount = toBigInt(value);
    if (typeof owner === "string" && amount !== undefined) snapshot.balances.set(owner, amount);
  }
}

function collectChanges(meta: xdr.TransactionMeta): xdr.LedgerEntryChange[] {
  type MetaValue = {
    txChangesBefore?: xdr.LedgerEntryChange[];
    operations?: { changes?: xdr.LedgerEntryChange[] }[];
    txChangesAfter?: xdr.LedgerEntryChange[];
  };
  const record = meta as unknown as { value?: MetaValue; v3?: MetaValue; v4?: MetaValue };
  const value = record.value ?? record.v3 ?? record.v4;
  if (!value) return [];
  const changes: xdr.LedgerEntryChange[] = [];
  if (Array.isArray(value.txChangesBefore)) changes.push(...value.txChangesBefore);
  for (const operation of value.operations ?? []) {
    if (Array.isArray(operation.changes)) changes.push(...operation.changes);
  }
  if (Array.isArray(value.txChangesAfter)) changes.push(...value.txChangesAfter);
  return changes;
}

function snapshotsFromMeta(meta: xdr.TransactionMeta, vault: string): { before: LedgerSnapshot; after: LedgerSnapshot } {
  const before = emptySnapshot();
  const after = emptySnapshot();
  let found = false;
  for (const change of collectChanges(meta)) {
    const candidate = change as unknown as {
      type?: string;
      state?: xdr.LedgerEntry;
      created?: xdr.LedgerEntry;
      updated?: xdr.LedgerEntry;
      restored?: xdr.LedgerEntry;
    };
    if (candidate.type === "ledgerEntryState" && candidate.state) {
      const data = candidate.state.data;
      if (data?.type === "contractData" && contractAddressOf(data.contractData.contract) === vault) {
        const entry = readEntry(candidate.state);
        if (entry) { applyEntry(before, entry.key, entry.value); found = true; }
      }
    } else if (candidate.created || candidate.updated || candidate.restored) {
      const entry = candidate.created ?? candidate.updated ?? candidate.restored;
      if (!entry) continue;
      const data = entry.data;
      if (data?.type === "contractData" && contractAddressOf(data.contractData.contract) === vault) {
        const decoded = readEntry(entry);
        if (decoded) { applyEntry(after, decoded.key, decoded.value); found = true; }
      }
    }
  }
  if (!found) throw new TradeVerificationError("malformed-metadata", "The transaction metadata has no vault state changes.");
  return { before, after };
}

function deriveSmartAmounts(call: ParsedTradeCall, meta: xdr.TransactionMeta, vault: string): { usdc: bigint; shares: bigint } {
  const { before, after } = snapshotsFromMeta(meta, vault);
  if (call.method === "stake" || call.method === "stake_for") {
    return { usdc: call.amount, shares: call.amount };
  }
  const ownerKey = call.owner + ":" + call.marketId;
  const oldPosition = before.positions.get(ownerKey);
  const newPosition = after.positions.get(ownerKey);
  const oldMarket = before.markets.get(call.marketId);
  const newMarket = after.markets.get(call.marketId);
  if (call.method === "buy" || call.method === "buy_for") {
    const oldShares = call.side === "Yes" ? oldPosition?.yes ?? 0n : oldPosition?.no ?? 0n;
    const newShares = call.side === "Yes" ? newPosition?.yes ?? oldShares : newPosition?.no ?? oldShares;
    let shares = newShares - oldShares;
    if (shares <= 0n && oldMarket && newMarket) {
      const oldTotal = call.side === "Yes" ? oldMarket.yesTotal : oldMarket.noTotal;
      const newTotal = call.side === "Yes" ? newMarket.yesTotal : newMarket.noTotal;
      shares = newTotal - oldTotal;
    }
    if (shares <= 0n) throw new TradeVerificationError("missing-result", "The purchase shares could not be verified.");
    return { usdc: call.amount, shares };
  }
  let proceeds = 0n;
  if (oldMarket && newMarket) proceeds = oldMarket.collateral - newMarket.collateral;
  if (proceeds <= 0n) {
    const oldBalance = before.balances.get(call.owner) ?? 0n;
    const newBalance = after.balances.get(call.owner) ?? oldBalance;
    proceeds = newBalance - oldBalance;
  }
  if (proceeds <= 0n) throw new TradeVerificationError("missing-result", "The sale proceeds could not be verified.");
  return { usdc: proceeds, shares: call.amount };
}

function receiptResult(receipt: TradeReceipt, label: string): bigint {
  if (!receipt.returnValue) throw new TradeVerificationError("missing-result", `The ${label} result is missing.`);
  let native: unknown;
  try {
    native = scValToNative(receipt.returnValue);
  } catch {
    throw new TradeVerificationError("missing-result", `The ${label} result is malformed.`);
  }
  return positive(native, label);
}

/**
 * Verifies a confirmed Stellar transaction against the vault and derives a
 * canonical trade entry. The client never supplies amounts, sides, or actions;
 * every field comes from the signed envelope and the execution metadata.
 */
export function verifyTradeReceipt(input: VerifyTradeInput): PortfolioTrade {
  const hash = input.txHash.replace(/^0x/i, "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new TradeVerificationError("invalid-hash", "The transaction hash is malformed.");
  if (!isAddress(input.owner)) throw new TradeVerificationError("wrong-owner", "Provide a valid Stellar account or smart account.");
  if (!StrKey.isValidContract(input.vault)) throw new TradeVerificationError("wrong-vault", "The Stellar vault is not configured.");
  const receipt = input.receipt;
  if (!receipt || receipt.status !== "SUCCESS") {
    const status = (receipt as { status?: string } | undefined)?.status;
    throw new TradeVerificationError(status === "FAILED" ? "failed-transaction" : "not-found",
      "The Stellar transaction is not confirmed as successful.");
  }
  if (!receipt.envelopeXdr || !stellarReceiptMatchesHash(receipt, hash)) {
    throw new TradeVerificationError("hash-mismatch", "The Stellar receipt does not match this transaction hash.");
  }
  let envelope: Transaction | FeeBumpTransaction;
  try {
    envelope = TransactionBuilder.fromXDR(receipt.envelopeXdr, Networks.TESTNET);
  } catch {
    throw new TradeVerificationError("malformed-transaction", "The Stellar transaction envelope could not be decoded.");
  }
  const transaction = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
  const operations = transaction.operations as unknown[];
  if (operations.length !== 1) {
    throw new TradeVerificationError("unsupported-call", "A trade transaction must contain exactly one contract call.");
  }
  const invoke = invokeContractOf(operations[0]);
  const invokedContract = contractAddressOf(invoke.contractAddress);
  const functionName = invoke.functionName.toString();
  const source = transaction.source;
  const nativeArgs = invoke.args.map((arg) => scValToNative(arg));

  let call: ParsedTradeCall;
  let usdc: bigint;
  let shares: bigint;
  if (StrKey.isValidContract(input.owner)) {
    if (invokedContract !== input.owner) {
      throw new TradeVerificationError("wrong-owner", "This transaction does not belong to the smart account.");
    }
    call = parseSmartCall(invoke, input.vault, input.owner, input.operator);
    if (call.method === "stake" || call.method === "stake_for") {
      const derived = deriveSmartAmounts(call, receipt.resultMetaXdr, input.vault);
      usdc = derived.usdc;
      shares = derived.shares;
    } else if (call.method === "buy" || call.method === "buy_for") {
      const derived = deriveSmartAmounts(call, receipt.resultMetaXdr, input.vault);
      usdc = derived.usdc;
      shares = derived.shares;
    } else {
      const derived = deriveSmartAmounts(call, receipt.resultMetaXdr, input.vault);
      usdc = derived.usdc;
      shares = derived.shares;
    }
  } else {
    if (invokedContract !== input.vault) {
      throw new TradeVerificationError("wrong-vault", "This transaction did not call the configured vault.");
    }
    call = parseDirectCall(functionName, nativeArgs, source, input.owner, input.operator);
    if (call.method === "stake" || call.method === "stake_for") {
      usdc = call.amount;
      shares = call.amount;
    } else if (call.method === "buy" || call.method === "buy_for") {
      usdc = call.amount;
      shares = receiptResult(receipt, "purchase shares");
    } else {
      shares = call.amount;
      usdc = receiptResult(receipt, "sale proceeds");
    }
  }

  if (usdc <= 0n || shares <= 0n) {
    throw new TradeVerificationError("invalid-arguments", "The verified trade has a zero amount.");
  }
  return {
    txHash: hash,
    owner: input.owner,
    marketId: call.marketId,
    side: call.side,
    action: call.method === "sell" || call.method === "sell_for" ? "Sell" : "Buy",
    usdc: usdc.toString(),
    shares: shares.toString(),
    ledger: typeof receipt.ledger === "number" ? receipt.ledger : undefined,
    observedAt: typeof receipt.createdAt === "number" && receipt.createdAt > 0 ? receipt.createdAt : Math.floor(Date.now() / 1_000),
    source: call.source,
    vault: input.vault,
  };
}
