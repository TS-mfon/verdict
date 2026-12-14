export const STROOPS = 10_000_000n;
const MAX_I128 = (1n << 127n) - 1n;

export function parseUsdc(input: string): bigint {
  const value = input.trim();
  if (!/^\d{1,39}(?:\.\d{1,7})?$/.test(value)) throw new Error("Enter a USDC amount with up to seven decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole) * STROOPS + BigInt(fraction.padEnd(7, "0"));
  if (amount <= 0n || amount > MAX_I128) throw new Error("Enter a positive USDC amount within the supported range.");
  return amount;
}

export function formatUsdc(amount: bigint | string): string {
  const value = BigInt(amount);
  const magnitude = value < 0n ? -value : value;
  const fraction = String(magnitude % STROOPS).padStart(7, "0").replace(/0+$/, "");
  return [value < 0n ? "-" : "", String(magnitude / STROOPS), fraction ? "." + fraction : ""].join("");
}

export function cctpUnits(amount: bigint) {
  const remainder = amount % 10n;
  return { burn: amount - remainder, remainder };
}

export function ammBuy(selected: bigint, other: bigint, amount: bigint) {
  if (selected <= 0n || other <= 0n || amount <= 0n) return 0n;
  const expanded = other + amount;
  const nextSelected = (selected * other + expanded - 1n) / expanded;
  return selected + amount - nextSelected;
}

export function ammSell(selected: bigint, other: bigint, shares: bigint) {
  if (selected <= 0n || other <= 0n || shares <= 0n) return 0n;
  const expanded = selected + shares;
  const product = selected * other;
  let low = 0n;
  let high = (expanded < other ? expanded : other) - 1n;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if ((expanded - middle) * (other - middle) >= product) low = middle;
    else high = middle - 1n;
  }
  return low;
}

export function pooledReturn(selected: bigint, total: bigint, stake: bigint) {
  if (stake <= 0n) return 0n;
  return stake * (total + stake) / (selected + stake);
}

export function canClaim(
  kind: "Pooled" | "Amm",
  outcome: string | undefined,
  position: { yes: bigint; no: bigint; claimed: boolean },
  market: { yesTotal: bigint; noTotal: bigint } | null,
) {
  if (!outcome || position.claimed || position.yes + position.no === 0n) return false;
  if (outcome === "VOID") return true;
  if (outcome !== "YES" && outcome !== "NO") return false;
  const yes = outcome === "YES";
  const winningTotal = yes ? market?.yesTotal : market?.noTotal;
  return (yes ? position.yes : position.no) > 0n || (kind === "Pooled" && winningTotal === 0n);
}

export function withSlippage(quote: bigint, basisPoints: number) {
  if (!Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) throw new Error("Invalid slippage.");
  return quote * BigInt(10_000 - basisPoints) / 10_000n;
}
