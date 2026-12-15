import type { AppConfig } from "./config.ts";
import { ensureUsdcTrustline } from "./wallet.ts";

export type TestFundsResult = {
  owner: string;
  accountCreated: boolean;
  needsTrustline: boolean;
  funded: boolean;
  alreadyFunded: boolean;
  amount: string;
  balance: string;
};

async function request(owner: string) {
  const response = await fetch("/api/test-funds", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner }),
    signal: AbortSignal.timeout(35_000),
  });
  const body = await response.json().catch(() => null) as TestFundsResult & { error?: string } | null;
  if (!response.ok) throw new Error(body?.error || "Test funds are temporarily unavailable.");
  if (!body) throw new Error("The test-funds service returned an invalid response.");
  return body;
}

/** Create the Testnet account, add the USDC trustline, then deliver test USDC. */
export async function ensureTestWallet(config: AppConfig, owner: string) {
  let result = await request(owner);
  while (result.needsTrustline) {
    await ensureUsdcTrustline(config, owner);
    result = await request(owner);
  }
  return result;
}
