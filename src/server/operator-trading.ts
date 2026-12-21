import { Contract, Keypair, scValToNative } from "@stellar/stellar-sdk";
import { ammBuy, ammSell, withSlippage } from "../lib/amounts.ts";
import { publicConfig } from "../lib/server-config.ts";
import {
  i128, newStellarRpc, prepareOperation, readMarket, readPosition, stellarAddress, submitStellar, toHex,
  u64, variant, type MarketKind, type Side,
} from "../lib/stellar.ts";

export type OperatorBuyResult = { kind: MarketKind; shares: bigint; txHash: string; observedAt?: number; ledger?: number };
export type OperatorSellResult = { amount: bigint; shares: bigint; txHash: string; observedAt?: number; ledger?: number };
export type OperatorClaimResult = { amount: bigint; txHash: string };

function operatorContext() {
  const config = publicConfig();
  const secret = process.env.STELLAR_OPERATOR_SECRET?.trim() ?? "";
  if (!config.vault || !config.operator || !secret) {
    throw new Error("Telegram trading is not configured.");
  }
  const operator = Keypair.fromSecret(secret);
  if (operator.publicKey() !== config.operator) {
    throw new Error("The operator secret does not match the configured operator address.");
  }
  return { config, operator };
}

function returnAmount(receipt: Awaited<ReturnType<typeof submitStellar>>, fallback: bigint) {
  if (!receipt.returnValue) return fallback;
  const value = scValToNative(receipt.returnValue) as unknown;
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") {
    return BigInt(value);
  }
  return fallback;
}

async function submitOperatorCall(method: string, args: ReturnType<typeof stellarAddress>[]) {
  const { config, operator } = operatorContext();
  const client = newStellarRpc(process.env.STELLAR_RPC_URL ?? config.rpcUrl);
  const call = new Contract(config.vault).call(method, ...args);
  const envelope = await prepareOperation(client, operator.publicKey(), call);
  envelope.sign(operator);
  const receipt = await submitStellar(client, envelope);
  return { config, operator, receipt, txHash: receipt.txHash || toHex(envelope.hash()) || "" };
}

export async function operatorBuy(input: {
  owner: string; marketId: string; side: Side; amount: bigint;
}): Promise<OperatorBuyResult> {
  const { config, operator } = operatorContext();
  const chain = await readMarket(config, input.marketId);
  if (!chain) throw new Error("That market is not available on Stellar.");
  if (chain.outcome || Date.now() / 1_000 >= chain.closesAt) throw new Error("This market is closed.");
  const operatorAddress = stellarAddress(operator.publicKey());
  const ownerAddress = stellarAddress(input.owner);
  const side = variant(input.side);
  if (chain.kind === "Pooled") {
    const { receipt, txHash } = await submitOperatorCall("stake_for", [
      operatorAddress, ownerAddress, u64(input.marketId), side, i128(input.amount),
    ]);
    return { kind: "Pooled", shares: input.amount, txHash, observedAt: receipt.createdAt, ledger: receipt.ledger };
  }
  const [selected, other] = input.side === "Yes"
    ? [chain.yesReserve, chain.noReserve] : [chain.noReserve, chain.yesReserve];
  const quoted = ammBuy(selected, other, input.amount);
  if (quoted <= 0n) throw new Error("There is not enough liquidity for that trade.");
  const minimum = withSlippage(quoted, 100) || 1n;
  const { receipt, txHash } = await submitOperatorCall("buy_for", [
    operatorAddress, ownerAddress, u64(input.marketId), side, i128(input.amount), i128(minimum),
  ]);
  return { kind: "Amm", shares: returnAmount(receipt, quoted), txHash, observedAt: receipt.createdAt, ledger: receipt.ledger };
}

export async function operatorSellAll(input: {
  owner: string; marketId: string; side: Side;
}): Promise<OperatorSellResult> {
  const { config, operator } = operatorContext();
  const chain = await readMarket(config, input.marketId);
  if (!chain) throw new Error("That market is not available on Stellar.");
  if (chain.outcome || Date.now() / 1_000 >= chain.closesAt) throw new Error("This market is closed.");
  if (chain.kind !== "Amm") throw new Error("This market uses pooled stakes and cannot be sold.");
  const position = await readPosition(config, input.owner, input.marketId);
  const shares = input.side === "Yes" ? position.yes : position.no;
  if (shares <= 0n) throw new Error(`You have no ${input.side} shares to sell.`);
  const [selected, other] = input.side === "Yes"
    ? [chain.yesReserve, chain.noReserve] : [chain.noReserve, chain.yesReserve];
  const quoted = ammSell(selected, other, shares);
  if (quoted <= 0n) throw new Error("This position is too small to sell.");
  const minimum = withSlippage(quoted, 100) || 1n;
  const { receipt, txHash } = await submitOperatorCall("sell_for", [
    stellarAddress(operator.publicKey()), stellarAddress(input.owner), u64(input.marketId),
    variant(input.side), i128(shares), i128(minimum),
  ]);
  return { amount: returnAmount(receipt, quoted), shares, txHash, observedAt: receipt.createdAt, ledger: receipt.ledger };
}

export async function operatorClaim(input: { owner: string; marketId: string }): Promise<OperatorClaimResult> {
  const { config, operator } = operatorContext();
  const chain = await readMarket(config, input.marketId);
  if (!chain) throw new Error("That market is not available on Stellar.");
  if (!chain.outcome) throw new Error("This market has not been settled yet.");
  const { receipt, txHash } = await submitOperatorCall("claim_for", [
    stellarAddress(operator.publicKey()), stellarAddress(input.owner), u64(input.marketId),
  ]);
  return { amount: returnAmount(receipt, 0n), txHash };
}
