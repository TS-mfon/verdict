import assert from "node:assert/strict";
import { type Page } from "@playwright/test";
import {
  Keypair, Networks, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { bytes32, i128, stellarAddress, variant } from "../../src/lib/stellar.ts";
import { ammBuy, ammSell } from "../../src/lib/amounts.ts";
import { costBookFromTrades, sortTradesNewestFirst, type PortfolioTrade } from "../../src/lib/portfolio.ts";
import type { PublicMarket } from "../../src/lib/public.ts";

const rpcUrl = "https://rpc.stellar-markets.test";
const vault = StrKey.encodeContract(new Uint8Array(32).fill(7));
const evmAddress = "0x" + "12".repeat(20);
const START_BALANCE = 100_000_000n;
const end = Math.floor(Date.now() / 1000) + 3600;
const digest = "62".repeat(32);
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
  .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));

function invoke(envelope: string) {
  const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
  assert.ok(tx instanceof Transaction);
  const operation = tx.operations[0];
  assert.equal(operation.type, "invokeHostFunction");
  assert.equal(operation.func.type, "hostFunctionTypeInvokeContract");
  return { tx, method: operation.func.value.functionName.toString(), args: operation.func.value.args.map(scValToNative) };
}

export async function connectFixture(page: Page, kind: "Amm" | "Pooled", registered = true) {
  const signer = Keypair.random();
  const owner = signer.publicKey();
  const sent: string[] = [];
  const approvals: string[] = [];
  const withdrawalFees: bigint[] = [];
  let walletAddress = owner;
  let switchWhenPreparing = "";
  let readFailure = "";
  let receiptsHeld = false;
  let basisPoints = "1";
  let balance = registered ? START_BALANCE : 0n;
  let id = registered ? 1n : 0n;
  let seq = 60n;
  let yes = 0n;
  let no = 0n;
  let yesReserve = 20_000_000n;
  let noReserve = 20_000_000n;
  let outcome: "YES" | "NO" | undefined;
  let claimed = false;
  let decline = false;
  let delivered = false;
  let newMarket = false;
  let failConfirmationRelay = false;
  let lastWithdrawalHash = "";
  const trades: PortfolioTrade[] = [];
  const ledger = new Map<string, { envelope: string; returnValue: xdr.ScVal }>();

  function market(): PublicMarket {
    return {
      id: "1", creator: owner, kind, termsHash: digest, closesAt: end, resolvesAt: end + 60, resolveBy: end + 1000,
      state: outcome ? "SETTLED" : "OPEN", outcome,
      terms: { version: 1, source_kind: "official", source_url: "https://example.org/results", source_event_id: "1",
        question: "Will Cedar win the final?", resolution_rule: "Use the league result.", void_rule: "Refund if cancelled.",
        closes_at: end, resolves_at: end + 60, resolve_by: end + 1000 },
    };
  }

  function marketValue() {
    return map({
      creator: stellarAddress(owner), kind: variant(kind), terms_hash: bytes32(digest),
      closes_at: xdr.ScVal.scvU64(BigInt(end)), resolves_at: xdr.ScVal.scvU64(BigInt(end + 60)), resolve_by: xdr.ScVal.scvU64(BigInt(end + 1000)),
      yes_total: i128(30_000_000n + yes), no_total: i128(10_000_000n + no), yes_reserve: i128(yesReserve), no_reserve: i128(noReserve),
      collateral: i128(40_000_000n + yes + no), outcome: outcome ? variant(outcome === "YES" ? "Yes" : "No") : xdr.ScVal.scvVoid(),
      genlayer_tx: xdr.ScVal.scvVoid(), evidence_hash: xdr.ScVal.scvVoid(), lp_claimed: xdr.ScVal.scvBool(false),
    });
  }

  function simulated(method: string) {
    switch (method) {
      case "market": return marketValue();
      case "position": return map({ yes: i128(yes), no: i128(no), claimed: xdr.ScVal.scvBool(claimed) });
      case "account_id": return id ? xdr.ScVal.scvU64(id) : xdr.ScVal.scvVoid();
      case "balance": return i128(balance);
      default: return xdr.ScVal.scvVoid();
    }
  }

  function recordTrade(method: string, args: unknown[], txHash: string, usdc: bigint, shares: bigint) {
    if (!["stake", "buy", "sell"].includes(method)) return;
    const side = (args[2] as [string])[0] === "No" ? "No" : "Yes";
    trades.push({
      txHash, owner, marketId: String(args[1]), side, action: method === "sell" ? "Sell" : "Buy",
      usdc: usdc.toString(), shares: shares.toString(), ledger: 100 + trades.length,
      observedAt: Math.floor(Date.now() / 1_000), source: "wallet", vault,
    });
  }

  function apply(method: string, args: unknown[], txHash: string) {
    if (method === "register") { id = 1n; return xdr.ScVal.scvU64(id); }
    if (method === "create_market") { newMarket = true; return xdr.ScVal.scvU64(2n); }
    if (method === "deposit") balance += BigInt(args[2] as bigint);
    if (method === "stake" || method === "buy" || method === "sell") {
      const quantity = BigInt(args[3] as bigint);
      const side = (args[2] as [string])[0];
      if (method === "stake") {
        balance -= quantity;
        if (side === "Yes") yes += quantity;
        else no += quantity;
        recordTrade(method, args, txHash, quantity, quantity);
      }
      if (method === "buy") {
        const shares = ammBuy(yesReserve, noReserve, quantity);
        yesReserve += quantity - shares;
        noReserve += quantity;
        balance -= quantity;
        yes += shares;
        recordTrade(method, args, txHash, quantity, shares);
      }
      if (method === "sell") {
        const amount = ammSell(yesReserve, noReserve, quantity);
        yesReserve += quantity - amount;
        noReserve -= amount;
        balance += amount;
        yes -= quantity;
        recordTrade(method, args, txHash, amount, quantity);
      }
    }
    if (method === "claim") { claimed = true; balance += yes; }
    if (method === "withdraw_stellar" || method === "withdraw_cctp") balance -= BigInt(args[2] as bigint);
    return xdr.ScVal.scvVoid();
  }

  await page.exposeFunction("testnetAddress", () => walletAddress);
  await page.exposeFunction("testnetApprove", (envelope: string, account: string, passphrase: string) => {
    const { tx, method } = invoke(envelope);
    assert.equal(account, owner);
    assert.equal(passphrase, Networks.TESTNET);
    approvals.push(method);
    if (decline) { decline = false; return { apiError: { code: -4, message: "You declined the request." } }; }
    tx.sign(signer);
    return { signedTransaction: tx.toXDR(), signerAddress: owner };
  });
  await page.addInitScript({ content: `(() => {
    const passphrase = ${JSON.stringify(Networks.TESTNET)};
    const evm = ${JSON.stringify(evmAddress)};
    const wallet = window;
    Object.defineProperty(wallet, "ethereum", { value: { request: async ({ method }) => {
      if (method !== "eth_requestAccounts") throw new Error("Unexpected payout wallet method " + method);
      return [evm];
    } } });
    window.addEventListener("message", async event => {
      const request = event.data;
      if (event.source !== window || request?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
      let data;
      switch (request.type) {
        case "REQUEST_CONNECTION_STATUS": data = { isConnected: true }; break;
        case "REQUEST_ACCESS":
        case "REQUEST_PUBLIC_KEY": data = { publicKey: await wallet.testnetAddress() }; break;
        case "REQUEST_NETWORK_DETAILS": data = { networkDetails: { network: "TESTNET", networkPassphrase: passphrase } }; break;
        case "SUBMIT_TRANSACTION":
          data = await wallet.testnetApprove(request.transactionXdr, request.accountToSign, request.networkPassphrase);
          break;
        default: throw new Error("Unexpected Stellar wallet message " + request.type);
      }
      window.postMessage({ ...data, source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: request.messageId }, window.location.origin);
    });
  })()` });

  await page.route("**/api/config", route => route.fulfill({ json: { vault, curator: owner, relay: "", rpcUrl, genlayerExplorer: "" } }));
  await page.route("**/api/markets", route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: [market()] });
    const body = route.request().postDataJSON() as { staged?: boolean };
    if (body?.staged === true) return route.fulfill({ json: { staged: true, relayed: true } });
    const relayed = failConfirmationRelay ? (failConfirmationRelay = false, false) : true;
    return route.fulfill({ json: newMarket ? { id: "2", relayed } : { error: "Market creation has not reached Stellar." } });
  });
  await page.route("**/api/payout-fee?destination=6", route => route.fulfill({ json: { basisPoints } }));
  const now = Math.floor(Date.now() / 1_000);
  const history = [
    { t: now - 4 * 86_400, yes: 0.44 }, { t: now - 3 * 86_400, yes: 0.46 },
    { t: now - 2 * 86_400, yes: 0.49 }, { t: now - 86_400, yes: 0.51 }, { t: now - 3_600, yes: 0.53 },
  ];
  await page.route("**/api/markets/history?*", route => route.fulfill({ json: { histories: { "1": history }, range: "1W" } }));
  await page.route("**/api/markets/1/history?*", route => route.fulfill({ json: { points: history, source: "stored", range: "1W" } }));
  await page.route("**/api/withdrawals?*", route => route.fulfill({ json: lastWithdrawalHash ? [{
    id: "transfer", amount: "20000000", destinationDomain: 6, sourceTxHash: lastWithdrawalHash,
    state: delivered ? "MINTED" : "BURNED", destinationTxHash: delivered ? "0x" + "19".repeat(32) : undefined,
  }] : [] }));
  await page.route("**/api/portfolio*", route => {
    const request = route.request();
    const body = request.method() === "POST" ? request.postDataJSON() as { owner?: string; txHash?: string } | null : null;
    const requested = body?.owner ?? new URL(request.url()).searchParams.get("owner") ?? "";
    const owned = trades.filter(trade => trade.owner === requested);
    const payload = { owner: requested, vault, trades: sortTradesNewestFirst(owned), costBook: costBookFromTrades(owned) };
    if (request.method() === "POST") {
      const trade = owned.find(item => item.txHash === body?.txHash);
      if (!trade) return route.fulfill({ status: 404, json: { error: "We could not find that trade." } });
      return route.fulfill({ json: { ...payload, trade, created: false } });
    }
    return route.fulfill({ json: payload });
  });
  await page.route(rpcUrl + "/**", async route => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
    const { method, params, id: requestId } = request.postDataJSON();
    const ext = xdr.ExtensionPoint.v0();
    let result;
    switch (method) {
      case "getNetwork": result = { passphrase: Networks.TESTNET }; break;
      case "getLedgerEntries": {
        const account = new xdr.AccountEntry({
          accountId: signer.xdrPublicKey(), balance: 1_000_000_000n, seqNum: seq, numSubEntries: 0, inflationDest: null,
          flags: 0, homeDomain: "", thresholds: Uint8Array.of(1, 0, 0, 0), signers: [], ext: xdr.AccountEntryExt.v0(),
        });
        result = { latestLedger: 100, entries: [{ key: params.keys[0], xdr: xdr.LedgerEntryData.account(account).toXdr("base64") }] };
        break;
      }
      case "simulateTransaction": {
        const call = invoke(params.transaction);
        if (readFailure === call.method) {
          readFailure = "";
          result = { latestLedger: 100, error: "Fixture could not read this state" };
          break;
        }
        if (switchWhenPreparing === call.method) {
          switchWhenPreparing = "";
          walletAddress = Keypair.random().publicKey();
        }
        result = { latestLedger: 100, minResourceFee: "100", transactionData: new SorobanDataBuilder().build().toXdr("base64"),
          results: [{ xdr: simulated(call.method).toXdr("base64"), auth: [] }] };
        break;
      }
      case "sendTransaction": {
        const call = invoke(params.transaction);
        assert.equal(call.tx.source, owner);
        assert.equal(call.tx.signatures.length, 1);
        const hash = Buffer.from(call.tx.hash()).toString("hex");
        if (!ledger.has(hash)) {
          sent.push(call.method);
          const returnValue = apply(call.method, call.args, hash);
          seq += 1n;
          ledger.set(hash, { envelope: params.transaction, returnValue });
          if (call.method === "withdraw_cctp") {
            assert.equal(call.args[3], 6);
            withdrawalFees.push(BigInt(call.args[5] as bigint));
            lastWithdrawalHash = hash;
          }
        }
        result = { status: "PENDING", hash, latestLedger: 100, latestLedgerCloseTime: String(end - 3600) };
        break;
      }
      case "getTransaction": {
        const item = ledger.get(params.hash);
        result = { status: "NOT_FOUND", latestLedger: 100, latestLedgerCloseTime: end - 3600, oldestLedger: 1, oldestLedgerCloseTime: end - 7200 };
        if (!item || receiptsHeld) break;
        const meta = xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({
          ext, operations: [], txChangesBefore: [], txChangesAfter: [],
          sorobanMeta: new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events: [],
            returnValue: item.returnValue, diagnosticEvents: [] }),
        }));
        result = { ...result, status: "SUCCESS", ledger: 100, createdAt: end - 3600, applicationOrder: 1, feeBump: false,
          envelopeXdr: item.envelope, resultMetaXdr: meta.toXdr("base64"),
          resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]),
            ext: xdr.TransactionResultExt.v0() }).toXdr("base64") };
        break;
      }
      default: throw new Error("Unexpected Stellar method " + method);
    }
    await route.fulfill({ json: { jsonrpc: "2.0", id: requestId, result }, headers: { "access-control-allow-origin": "*" } });
  });
  return {
    sent, approvals, withdrawalFees, vault, rpcUrl,
    settle: (value: "YES" | "NO") => { outcome = value; },
    declineNext: () => { decline = true; },
    deliver: () => { delivered = true; },
    failNextRead: (method: string) => { readFailure = method; },
    holdReceipts: () => { receiptsHeld = true; },
    releaseReceipts: () => { receiptsHeld = false; },
    reprice: (no: bigint) => { noReserve = no; },
    setFee: (value: string) => { basisPoints = value; },
    switchWalletWhenPreparing: (method: string) => { switchWhenPreparing = method; },
    failConfirmationRelayOnce: () => { failConfirmationRelay = true; },
  };
}
