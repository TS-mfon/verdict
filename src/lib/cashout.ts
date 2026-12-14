import { cctpUnits } from "./amounts.ts";

const MAX_I128 = (1n << 127n) - 1n;
const STELLAR_UNITS_PER_CCTP_UNIT = 10n;
export const MIN_CROSS_CHAIN_WITHDRAWAL = 10_000_000n;
const INVALID_FEE = "The network provided an invalid transfer fee.";

export function withdrawalFeeRate(basisPoints: string) {
  if (basisPoints.length > 80) throw new Error(INVALID_FEE);
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(basisPoints);
  if (!match) throw new Error(INVALID_FEE);

  const [, whole, fraction = "", exponent = "0"] = match;
  const scale = fraction.length - Number(exponent);
  const numerator = BigInt(whole + fraction) * 10n ** BigInt(Math.max(-scale, 0));
  // One basis point is 1/10,000 of the withdrawal amount.
  const denominator = 10_000n * 10n ** BigInt(Math.max(scale, 0));
  if (numerator >= denominator) throw new Error(INVALID_FEE);
  return { numerator, denominator };
}

export function quoteCrossChainWithdrawal(amount: bigint, basisPoints: string) {
  if (amount <= 0n || amount > MAX_I128) throw new Error("Enter a valid withdrawal amount.");
  const { burn, remainder } = cctpUnits(amount);
  if (burn < MIN_CROSS_CHAIN_WITHDRAWAL) throw new Error("Enter at least 1 USDC to withdraw across chains.");

  const { numerator, denominator } = withdrawalFeeRate(basisPoints);
  const burnInCctpUnits = burn / STELLAR_UNITS_PER_CCTP_UNIT;
  const feeInCctpUnits = (burnInCctpUnits * numerator + denominator - 1n) / denominator;
  const maxFee = feeInCctpUnits * STELLAR_UNITS_PER_CCTP_UNIT;
  if (maxFee >= burn) throw new Error("The network fee is too high for this amount.");

  return { burn, remainder, maxFee, receiveAtLeast: burn - maxFee };
}
