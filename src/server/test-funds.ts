import { Asset, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { USDC_ISSUER } from "../lib/config.ts";
import { retryTransient } from "../lib/retry.ts";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const FUND_AMOUNT = "50";
const COOLDOWN_MS = 10 * 60 * 1_000;
const recentFunding = new Map<string, number>();

export type TestFundsResult = {
  owner: string;
  accountCreated: boolean;
  needsTrustline: boolean;
  funded: boolean;
  alreadyFunded: boolean;
  amount: string;
  balance: string;
};

function usdcBalance(account: Awaited<ReturnType<Horizon.Server["loadAccount"]>>) {
  return account.balances.find(balance =>
    "asset_code" in balance && balance.asset_code === "USDC" && balance.asset_issuer === USDC_ISSUER);
}

async function loadAccount(server: Horizon.Server, owner: string) {
  try {
    return await retryTransient(() => server.loadAccount(owner));
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response?.status;
    if (status === 404) return undefined;
    throw error;
  }
}

async function createAccount(owner: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response | undefined;
    try {
      response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(owner)}`, {
        method: "POST",
        signal: AbortSignal.timeout(25_000),
      });
      if (response.ok) {
        await response.body?.cancel();
        return;
      }
      if (response.status < 500) {
        await response.body?.cancel();
        throw new Error("Stellar Friendbot rejected this test account. Try a different wallet.");
      }
    } catch (error) {
      if (error instanceof Error && /Friendbot rejected/.test(error.message)) throw error;
      if (attempt === 2) break;
    } finally {
      if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {});
    }
    await new Promise(resolve => setTimeout(resolve, 900 * (attempt + 1)));
  }
  throw new Error("Stellar Friendbot is temporarily unreachable. Try again in a minute.");
}

function treasuryKey() {
  const secret = process.env.STELLAR_TEST_USER_SECRET?.trim();
  if (!secret || !secret.startsWith("S")) return undefined;
  try {
    const key = Keypair.fromSecret(secret);
    return key.publicKey().startsWith("G") ? key : undefined;
  } catch {
    return undefined;
  }
}

export function testFundsAvailable() {
  return !!treasuryKey();
}

/**
 * Testnet onboarding only. The endpoint creates a missing account through
 * Friendbot, then sends a small amount of Circle Testnet USDC from the
 * explicitly configured test treasury. It never handles real funds.
 */
export async function requestTestFunds(owner: string, now = Date.now()): Promise<TestFundsResult> {
  if (!StrKey.isValidEd25519PublicKey(owner)) {
    throw new Error("Test funds support Stellar wallet accounts. Passkey accounts are funded through the vault.");
  }
  const treasury = treasuryKey();
  if (!treasury) throw new Error("Test funds are not configured on this deployment.");
  const server = new Horizon.Server(HORIZON_URL);
  server.httpClient.defaults.timeout = 20_000;
  let account = await loadAccount(server, owner);
  let accountCreated = false;
  if (!account) {
    await createAccount(owner);
    accountCreated = true;
    for (let attempt = 0; attempt < 12 && !account; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 1_500));
      account = await loadAccount(server, owner);
    }
    if (!account) throw new Error("The new test account is still activating. Try again in a few seconds.");
  }

  const trustline = usdcBalance(account);
  if (!trustline) {
    return { owner, accountCreated, needsTrustline: true, funded: false, alreadyFunded: false, amount: FUND_AMOUNT, balance: "0" };
  }
  const balance = "balance" in trustline ? trustline.balance : "0";
  if (Number(balance) >= 1) {
    return { owner, accountCreated, needsTrustline: false, funded: false, alreadyFunded: true, amount: FUND_AMOUNT, balance };
  }

  const last = recentFunding.get(owner);
  if (last !== undefined && now - last < COOLDOWN_MS) {
    throw new Error("Test funds were requested recently. Wait a few minutes, then try again.");
  }

  if (treasury.publicKey() === owner) throw new Error("The test treasury cannot fund itself.");
  const source = await retryTransient(() => server.loadAccount(treasury.publicKey()));
  const fee = await retryTransient(() => server.fetchBaseFee());
  const payment = new TransactionBuilder(source, { fee: String(fee), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({
      destination: owner,
      asset: new Asset("USDC", USDC_ISSUER),
      amount: FUND_AMOUNT,
    }))
    .setTimeout(180)
    .build();
  payment.sign(treasury);
  const receipt = await retryTransient(() => server.submitTransaction(payment));
  if (receipt.hash !== Buffer.from(payment.hash()).toString("hex")) throw new Error("Stellar did not confirm the test funding payment.");
  recentFunding.set(owner, now);
  return { owner, accountCreated, needsTrustline: false, funded: true, alreadyFunded: false, amount: FUND_AMOUNT, balance: FUND_AMOUNT };
}

export function resetTestFundingForTests() {
  recentFunding.clear();
}
