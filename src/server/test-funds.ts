import { Address, Asset, BASE_FEE, Contract, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { STROOPS } from "../lib/amounts.ts";
import { USDC_ISSUER } from "../lib/config.ts";
import { retryTransient } from "../lib/retry.ts";
import { i128, muxedDepositAddress, newStellarRpc, readContract, stellarAddress } from "../lib/stellar.ts";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const FUND_AMOUNT = "50";
export const TEST_FUND_UNITS = 50n * STROOPS;
const FUND_UNITS = TEST_FUND_UNITS;
const COOLDOWN_MS = 10 * 60 * 1_000;
const recentFunding = new Map<string, number>();
const fundingInFlight = new Set<string>();

export type TestFundsResult = {
  owner: string;
  accountCreated: boolean;
  needsTrustline: boolean;
  funded: boolean;
  alreadyFunded: boolean;
  amount: string;
  balance: string;
};

function displayBalance(units: bigint) {
  const fraction = (units % STROOPS) / (STROOPS / 100n);
  return `${units / STROOPS}.${fraction.toString().padStart(2, "0")}`;
}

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

type RecentPayment = {
  type?: string;
  source_account?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  created_at?: string;
};

/**
 * Serverless instances do not share the in-memory cooldown. Horizon is the
 * durable ledger, so check the recipient's recent payments before sending
 * another faucet grant. Returning undefined means the check was unavailable
 * and the in-memory guard remains the only protection.
 */
async function fundedRecently(server: Horizon.Server, treasury: string, owner: string, now: number) {
  try {
    const page = await retryTransient(() => server.payments()
      .forAccount(owner)
      .order("desc")
      .limit(20)
      .call());
    for (const record of page.records as unknown as RecentPayment[]) {
      if (record.type !== "payment" || record.source_account !== treasury) continue;
      if (record.asset_type === "native" || record.asset_code !== "USDC" || record.asset_issuer !== USDC_ISSUER) continue;
      const createdAt = Date.parse(record.created_at ?? "");
      if (Number.isFinite(createdAt) && now >= createdAt && now - createdAt < COOLDOWN_MS) return true;
    }
    return false;
  } catch {
    return undefined;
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
      const detail = await response.text().catch(() => "");
      if (response.status === 400 && /already|exists|funded/i.test(detail)) return;
      if (response.status < 500) {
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

function testConfig() {
  return {
    vault: process.env.NEXT_PUBLIC_STELLAR_VAULT ?? "",
    curator: "",
    relay: "",
    rpcUrl: process.env.NEXT_PUBLIC_STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    genlayerExplorer: "",
  };
}

async function requestVaultTestFunds(owner: string, treasury: Keypair, now: number): Promise<TestFundsResult> {
  const config = testConfig();
  if (!StrKey.isValidContract(config.vault)) throw new Error("The Stellar Testnet vault is not configured.");
  if (fundingInFlight.has(owner)) {
    throw new Error("Test funds are already being prepared for this wallet. Wait a moment, then try again.");
  }
  let rawId: unknown;
  try {
    rawId = await readContract(config, "account_id", stellarAddress(owner));
  } catch {
    throw new Error("We could not check your passkey account on Stellar. Try again in a moment.");
  }
  if (rawId === null || rawId === undefined) {
    throw new Error("Register your passkey account before requesting test funds.");
  }
  let accountId: bigint;
  try {
    accountId = BigInt(rawId as bigint | number | string);
  } catch {
    throw new Error("Register your passkey account before requesting test funds.");
  }
  if (accountId < 1n || accountId >= 1n << 64n) {
    throw new Error("Register your passkey account before requesting test funds.");
  }
  const current = BigInt(await readContract(config, "balance", stellarAddress(owner)) as bigint | number | string);
  if (current >= FUND_UNITS) {
    return { owner, accountCreated: false, needsTrustline: false, funded: false, alreadyFunded: true,
      amount: FUND_AMOUNT, balance: displayBalance(current) };
  }
  const last = recentFunding.get(owner);
  if (last !== undefined && now - last < COOLDOWN_MS) {
    throw new Error("Test funds were requested recently. Wait a few minutes, then try again.");
  }

  fundingInFlight.add(owner);
  try {
    const client = newStellarRpc(config.rpcUrl);
    const muxed = muxedDepositAddress(config.vault, accountId);
    const source = await retryTransient(() => client.getAccount(treasury.publicKey()));
    const operation = new Contract(config.vault).call(
      "deposit",
      Address.fromString(treasury.publicKey()).toScVal(),
      Address.fromString(muxed).toScVal(),
      i128(FUND_UNITS),
    );
    const draft = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(operation).setTimeout(180).build();
    const simulation = await retryTransient(() => client.simulateTransaction(draft));
    if (rpc.Api.isSimulationRestore(simulation)) throw new Error("The test treasury needs archived state restored.");
    if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error("The test treasury could not fund this account. Try again shortly.");
    const assembled = rpc.assembleTransaction(draft, simulation).build();
    assembled.sign(treasury);
    const hash = Buffer.from(assembled.hash()).toString("hex");
    const submitted = await retryTransient(() => client.sendTransaction(assembled));
    if (submitted.status === "ERROR") throw new Error("Stellar rejected the test-funds deposit.");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const receipt = await client.getTransaction(hash).catch(() => undefined);
      if (receipt?.status === "SUCCESS") {
        recentFunding.set(owner, now);
        return { owner, accountCreated: false, needsTrustline: false, funded: true, alreadyFunded: false,
          amount: FUND_AMOUNT, balance: displayBalance(current + FUND_UNITS) };
      }
      if (receipt?.status === "FAILED") throw new Error("The test-funds deposit failed on Stellar.");
      await new Promise(resolve => setTimeout(resolve, 1_500));
    }
    throw new Error("The test-funds deposit is still confirming. Try again in a moment.");
  } finally {
    fundingInFlight.delete(owner);
  }
}

/**
 * Testnet onboarding only. The endpoint creates a missing account through
 * Friendbot, then sends a small amount of Circle Testnet USDC from the
 * explicitly configured test treasury. It never handles real funds.
 */
export async function requestTestFunds(owner: string, now = Date.now()): Promise<TestFundsResult> {
  const treasury = treasuryKey();
  if (!treasury) throw new Error("Test funds are not configured on this deployment.");
  if (StrKey.isValidContract(owner)) return requestVaultTestFunds(owner, treasury, now);
  if (!StrKey.isValidEd25519PublicKey(owner)) {
    throw new Error("Test funds support Stellar wallet accounts. Passkey accounts are funded through the vault.");
  }
  if (fundingInFlight.has(owner)) {
    throw new Error("Test funds are already being prepared for this wallet. Wait a moment, then try again.");
  }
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
  const ledgerRecent = await fundedRecently(server, treasury.publicKey(), owner, now);
  if (ledgerRecent) {
    recentFunding.set(owner, now);
    throw new Error("Test funds were requested recently. Wait a few minutes, then try again.");
  }

  if (treasury.publicKey() === owner) throw new Error("The test treasury cannot fund itself.");
  fundingInFlight.add(owner);
  try {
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
  } finally {
    fundingInFlight.delete(owner);
  }
}

export function resetTestFundingForTests() {
  recentFunding.clear();
  fundingInFlight.clear();
}
