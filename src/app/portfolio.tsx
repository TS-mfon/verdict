"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Fingerprint, Link2, Wallet } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { formatUsdc } from "../lib/amounts.ts";
import { quoteCrossChainWithdrawal } from "../lib/cashout.ts";
import { CCTP_ROUTES, stellarExplorer } from "../lib/config.ts";
import { type PublicMarket, type PublicWithdrawal } from "../lib/public.ts";
import { bytes32, i128, muxedDepositAddress, readContract, readPosition, remoteEvmRecipient, stellarAddress, toHex, verifyMuxedDeposit, type MarketPosition } from "../lib/stellar.ts";
import { parseTradeInput } from "../lib/trading.ts";
import { connectPayoutWallet } from "../lib/wallet.ts";
import { ensureTestWallet } from "../lib/test-funds.ts";
import { shortAddress, useResource, useSession } from "./shell.tsx";

type CashoutQuote = ReturnType<typeof quoteCrossChainWithdrawal>;
type FundingView = "overview" | "add" | "withdraw";

function usePaymentAddress() {
  const { account, config, transact } = useSession();
  return async (address: string) => {
    if (!config.vault) throw new Error("Adding funds is temporarily unavailable.");
    if (account?.id) return muxedDepositAddress(config.vault, account.id);
    const owner = stellarAddress(address);
    const existing = await readContract(config, "account_id", owner) as bigint | null;
    if (existing) return muxedDepositAddress(config.vault, BigInt(existing));
    if (config.testFunds) await ensureTestWallet(config, address);
    const receipt = await transact("register", "Account setup", owner);
    const value = receipt.returnValue ? scValToNative(receipt.returnValue) : await readContract(config, "account_id", owner);
    if (typeof value !== "bigint" || value <= 0n) throw new Error("Your account is being set up. Try again shortly.");
    return muxedDepositAddress(config.vault, value);
  };
}

function DepositForm({ recipient }: { recipient?: string }) {
  const { config, owner, connect, transact, busy, reportError, publishNotice } = useSession();
  const ensureAddress = usePaymentAddress();
  const [amount, setAmount] = useState("");
  const [working, setWorking] = useState(false);
  const [funding, setFunding] = useState(false);
  const request = useRef(false);
  const units = parseTradeInput(amount);

  async function fund() {
    if (request.current) return;
    if (!owner) { await connect(); return; }
    if (!units) return;
    request.current = true;
    setWorking(true);
    try {
      if (!recipient && config.testFunds) await ensureTestWallet(config, owner);
      const address = recipient ?? await ensureAddress(owner);
      const target = verifyMuxedDeposit(address, config.vault);
      await transact("deposit", recipient ? "Payment" : "Deposit", stellarAddress(owner), target, i128(units));
      setAmount("");
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      reportError(error, /Account not found/i.test(message)
        ? "This wallet is not active on Testnet yet. Use Get test USDC to create it, then try again."
        : recipient ? "We could not send this payment." : "We could not add funds.");
    } finally { request.current = false; setWorking(false); }
  }

  async function addTestUsdc() {
    if (!owner) { await connect(); return; }
    if (funding) return;
    setFunding(true);
    try {
      const result = await ensureTestWallet(config, owner);
      publishNotice({ message: result.funded
        ? `${result.amount} test USDC added to your wallet. You can deposit now.`
        : result.alreadyFunded ? "Your wallet already has test USDC." : "Your test wallet is ready." });
    } catch (error) {
      reportError(error, "We could not prepare your test wallet.");
    } finally { setFunding(false); }
  }

  return <div className="form-grid">
    <label>Amount in USDC<input value={amount} inputMode="decimal" placeholder="0.00" disabled={working || !!busy}
      onChange={event => setAmount(event.target.value)} /></label>
    <div className="presets" aria-label="Common amounts">{[5, 10, 25].map(value => <button className="button" key={value}
      disabled={working || !!busy} onClick={() => setAmount(String(value))}>{value} USDC</button>)}</div>
    {!recipient && config.testFunds && <button type="button" className="button test-usdc-button" disabled={!!busy || funding}
      onClick={() => void addTestUsdc()}>{funding ? "Preparing test wallet…" : "Get 50 test USDC"}</button>}
    <button className="button primary full" disabled={!!busy || working || funding || (!!owner && units === 0n)}
      onClick={() => void fund()}>{owner ? recipient ? "Send payment" : "Add funds" : "Connect account"}</button>
    {!recipient && <details><summary>Need test USDC?</summary>
      <p>Use the button above for a one-click Testnet wallet, USDC trustline, and 50 test USDC. You can also use Circle’s faucet.</p>
      <a className="text-link" href="https://faucet.circle.com/" target="_blank" rel="noreferrer">Open test funds faucet <ArrowUpRight size={14} /></a>
    </details>}
  </div>;
}

function PayoutForm({ balance }: { balance: bigint }) {
  const { config, owner, isActiveOwner, transact, busy, publishNotice, reportError } = useSession();
  const [domain, setDomain] = useState(27);
  const [recipient, setRecipient] = useState("");
  const [manual, setManual] = useState(false);
  const [amount, setAmount] = useState("");
  const [review, setReview] = useState<{ address: string; quote: CashoutQuote }>();
  const [working, setWorking] = useState(false);
  const request = useRef(false);
  const local = domain === 27;
  const fee = useResource<{ basisPoints: string }>(local ? "" : "/api/payout-fee?destination=" + domain, 30_000);
  const units = parseTradeInput(amount);
  const target = local && !recipient.trim() ? owner : recipient.trim();
  const route = CCTP_ROUTES.find(item => item.domain === domain);
  const routeName = local ? "Stellar" : route?.label.replace(" Sepolia", "") ?? "";
  let quote: CashoutQuote | undefined;
  let quoteError = "";
  if (units > 0n) {
    try {
      if (local) quote = { burn: units, remainder: 0n, maxFee: 0n, receiveAtLeast: units };
      else if (fee.data && !fee.error) quote = quoteCrossChainWithdrawal(units, fee.data.basisPoints);
    } catch (error) { quoteError = error instanceof Error ? error.message : "This amount is too small to send."; }
  }

  async function linkWallet() {
    if (request.current) return;
    request.current = true;
    setWorking(true);
    try {
      const address = await connectPayoutWallet();
      if (!isActiveOwner(owner)) return;
      setRecipient(address);
      setManual(false);
      setReview(undefined);
    } catch (error) {
      if (isActiveOwner(owner)) reportError(error, "We could not connect this wallet.");
    } finally { request.current = false; setWorking(false); }
  }

  function reviewPayout() {
    if (!quote || !target || quote.burn > balance) return;
    try {
      if (local) {
        if (!StrKey.isValidEd25519PublicKey(target) && !StrKey.isValidContract(target)) throw new Error("Enter a valid Stellar wallet address.");
        if (target === config.vault) throw new Error("Enter a wallet address outside the vault.");
      } else remoteEvmRecipient(target);
      setReview({ address: target, quote });
    } catch { publishNotice({ message: "Check your destination wallet and try again.", error: true }); }
  }

  async function withdraw() {
    if (!review || request.current) return;
    const { address, quote: approval } = review;
    if (!local && (!quote || quote.maxFee !== approval.maxFee)) {
      setReview(undefined);
      publishNotice({ message: quote ? "The delivery fee changed. Review the new quote." : "The delivery fee is unavailable. Try the quote again.", error: true });
      return;
    }
    request.current = true;
    setWorking(true);
    try {
      const payer = stellarAddress(owner);
      if (local) await transact("withdraw_stellar", "Withdrawal", payer, stellarAddress(address), i128(approval.burn));
      else {
        const pendingKey = ["stellar-cashout", config.vault, owner, domain, address.toLowerCase(), approval.burn].join(":");
        const existing = localStorage.getItem(pendingKey);
        const id = existing ? JSON.parse(existing)?.id as unknown : toHex(crypto.getRandomValues(new Uint8Array(32)));
        if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new Error("Check Activity before retrying this withdrawal.");
        const withdrawalId = bytes32(id);
        const sent = existing && await readContract(config, "withdrawal", payer, withdrawalId);
        if (!isActiveOwner(owner)) return;
        if (sent) {
          publishNotice({ message: "Your withdrawal is already on its way. Follow it in Activity." });
        } else {
          if (!existing) localStorage.setItem(pendingKey, JSON.stringify({ id }));
          await transact("withdraw_cctp", "Withdrawal request", payer, withdrawalId, i128(approval.burn),
            xdr.ScVal.scvU32(domain), remoteEvmRecipient(address), i128(approval.maxFee));
        }
        localStorage.removeItem(pendingKey);
      }
      setAmount("");
      setReview(undefined);
    } catch (error) {
      if (isActiveOwner(owner)) reportError(error, "We could not complete this withdrawal.");
    } finally { request.current = false; setWorking(false); }
  }

  const tooMuch = !!quote && quote.burn > balance;
  return <div className="form-grid">
    {!review && <>
      <label>Send to<select value={domain} disabled={working || !!busy}
        onChange={event => { setDomain(Number(event.target.value)); setRecipient(""); setManual(false); }}>
        <option value={27}>My connected wallet</option>
        {CCTP_ROUTES.map(item => <option key={item.domain} value={item.domain}>{item.label.replace(" Sepolia", "")} wallet</option>)}
      </select></label>
      {!local && <div className="recipient-select">
        <button className="button" disabled={working || !!busy} onClick={() => void linkWallet()}>
          <Wallet size={16} /> {recipient && !manual ? "Wallet " + shortAddress(recipient) : "Connect payout wallet"}
        </button>
      </div>}
      <details open={manual} onToggle={event => setManual(event.currentTarget.open)}>
        <summary>Other options</summary>
        <label>Use another wallet address<input value={recipient} placeholder={local ? "Stellar address" : routeName + " address"}
          disabled={working || !!busy} onChange={event => setRecipient(event.target.value)} /></label>
      </details>
      <label>Amount in USDC<input value={amount} placeholder="0.00" inputMode="decimal" disabled={working || !!busy}
        onChange={event => setAmount(event.target.value)} /></label>
      {!local && <p className="subtle">Cross-chain withdrawals start at 1 USDC.</p>}
      <button className="text-link plain-button" disabled={working || !!busy} onClick={() => setAmount(formatUsdc(balance))}>Use available balance</button>
      {!local && fee.error && <p className="inline-error">{fee.error} <button className="text-link plain-button" onClick={fee.refresh}>Try again</button></p>}
      {!local && !fee.data && !fee.error && <p className="subtle" role="status">Checking delivery cost…</p>}
      {quoteError && <p className="inline-error">{quoteError}</p>}
      {tooMuch && <p className="inline-error">This amount exceeds your available balance.</p>}
      <button className="button primary full" disabled={!!busy || working || !target || !quote || tooMuch} onClick={reviewPayout}>Review withdrawal</button>
    </>}
    {review && <>
      <dl className="ticket-summary">
        <div><dt>Deliver to</dt><dd>{local && review.address === owner ? "My wallet" : routeName + " wallet " + shortAddress(review.address)}</dd></div>
        <div><dt>Amount sent</dt><dd>{formatUsdc(review.quote.burn)} USDC</dd></div>
        {!local && <div><dt>Delivery fee up to</dt><dd>{formatUsdc(review.quote.maxFee)} USDC</dd></div>}
        <div className="ticket-payout"><dt>{local ? "You receive" : "You receive at least"}</dt><dd>{formatUsdc(review.quote.receiveAtLeast)} USDC</dd></div>
        {review.quote.remainder > 0n && <div><dt>Stays in your balance</dt><dd>{formatUsdc(review.quote.remainder)} USDC</dd></div>}
      </dl>
      <button className="button primary full" disabled={!!busy || working} onClick={() => void withdraw()}>Confirm withdrawal</button>
      <button className="text-link plain-button" disabled={working} onClick={() => setReview(undefined)}>Edit withdrawal</button>
    </>}
  </div>;
}

const withdrawalStatus: Record<string, string> = {
  BURNED: "Sent from Stellar",
  ATTESTED: "Preparing delivery",
  MINT_SUBMITTED: "Confirming delivery",
  MINTED: "Delivered",
};

function Withdrawals() {
  const { owner, revision } = useSession();
  const { data, error } = useResource<PublicWithdrawal[]>(owner ? "/api/withdrawals?owner=" + owner + "&refresh=" + revision : "", 7_500);
  return <section className="panel withdrawals">
    <h2>Withdrawal activity</h2>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {data?.length === 0 && <p className="subtle">Cross-network withdrawals will appear here after you send them.</p>}
    {data?.map(row => {
      const route = CCTP_ROUTES.find(item => item.domain === row.destinationDomain);
      return <article className="withdrawal-row" key={row.id}>
        <div><strong>{formatUsdc(row.amount)} USDC</strong><span>{route?.label.replace(" Sepolia", "") ?? "Another wallet"}</span></div>
        <div><span className="activity-status">{withdrawalStatus[row.state] ?? "Processing"}</span>
          <details><summary>Receipts</summary><div className="receipt-links">
            <a href={stellarExplorer(row.sourceTxHash)} target="_blank" rel="noreferrer">Sent receipt <ArrowUpRight size={14} /></a>
            {route && row.destinationTxHash && <a href={route.explorer + row.destinationTxHash} target="_blank" rel="noreferrer">Delivery receipt <ArrowUpRight size={14} /></a>}
          </div></details>
        </div>
      </article>;
    })}
  </section>;
}

function Positions() {
  const { config, owner, revision } = useSession();
  const { data: catalog, error, refresh } = useResource<PublicMarket[]>("/api/markets", 15_000, "verdict:market-catalog");
  const [snapshot, setSnapshot] = useState<{ key: string; positions: Map<string, MarketPosition>; incomplete: boolean }>();
  const key = config.vault + ":" + owner;
  const marketIds = catalog?.map(market => market.id).join(",");
  useEffect(() => {
    if (!owner || !config.vault || marketIds === undefined) return;
    const ids = marketIds ? marketIds.split(",") : [];
    let active = true;
    let reading = false;
    async function readAll() {
      if (reading) return;
      reading = true;
      const fresh = new Map<string, MarketPosition>();
      const failed: string[] = [];
      try {
        for (let i = 0; i < ids.length && active; i += 4) {
          const batch = ids.slice(i, i + 4);
          const results = await Promise.allSettled(batch.map(id => readPosition(config, owner, id)));
          results.forEach((result, index) => {
            if (result.status === "rejected") failed.push(batch[index]);
            else if (result.value.yes + result.value.no > 0n) fresh.set(batch[index], result.value);
          });
        }
        if (active) setSnapshot(previous => {
          const positions = new Map(fresh);
          for (const id of failed) {
            const known = previous?.key === key ? previous.positions.get(id) : undefined;
            if (known) positions.set(id, known);
          }
          return { key, positions, incomplete: failed.length > 0 };
        });
      } finally { reading = false; }
    }
    void readAll();
    const timer = setInterval(readAll, 20_000);
    return () => { active = false; clearInterval(timer); };
  }, [marketIds, config, owner, key, revision]);
  const loaded = snapshot?.key === key ? snapshot : undefined;
  const rows = catalog?.flatMap(market => {
    const position = loaded?.positions.get(market.id);
    return position ? [{ market, position }] : [];
  }) ?? [];
  return <section className="panel portfolio-positions">
    <h2>Your positions</h2>
    {error && <p className="inline-error" role="alert">Couldn’t refresh your markets. <button className="text-link plain-button" onClick={refresh}>Try again</button></p>}
    {!loaded && !error && <p className="subtle" role="status">Checking your positions…</p>}
    {loaded?.incomplete && <p className="subtle">Some positions are still unavailable. We’ll check again shortly.</p>}
    {loaded && !error && !loaded.incomplete && !rows.length && <p className="subtle">Your shares and pooled predictions will show up here after trading.</p>}
    {rows.map(({ market, position }) => <Link className="position-row" href={"/markets/" + market.id} key={market.id}>
      <div><strong>{market.terms.question}</strong>
        <span>{[position.yes ? formatUsdc(position.yes) + " Yes" : "", position.no ? formatUsdc(position.no) + " No" : ""].filter(Boolean).join(" · ")}</span></div>
      <span>{position.claimed ? "Collected" : market.outcome ? "View result" : "View market"} <ArrowRight size={15} /></span>
    </Link>)}
  </section>;
}

export function Portfolio({ initialView }: { initialView: FundingView }) {
  const router = useRouter();
  const { config, owner, walletMode, account, accountError, busy, connect, connectPasskey, passkeyAvailable, disconnect,
    isActiveOwner, publishNotice, reportError } = useSession();
  const [link, setLink] = useState<{ owner: string; vault: string; url: string }>();
  const [sharing, setSharing] = useState(false);
  const shareInProgress = useRef(false);
  const paymentLink = link?.owner === owner && link.vault === config.vault ? link.url : "";
  const ensureAddress = usePaymentAddress();

  function showFunding(view: "add" | "withdraw") {
    router.push("/portfolio?view=" + view, { scroll: false });
  }

  function showOverview() {
    router.push("/portfolio", { scroll: false });
  }

  async function resolvePaymentAddress() {
    try {
      return await ensureAddress(owner);
    } catch (error) {
      // A wallet can be connected before its Testnet account exists. Create it
      // through the faucet, then retry the account registration once.
      if (!config.testFunds || !/Account not found/i.test(error instanceof Error ? error.message : "")) throw error;
      await ensureTestWallet(config, owner);
      return ensureAddress(owner);
    }
  }

  async function share() {
    if (shareInProgress.current) return;
    shareInProgress.current = true;
    setSharing(true);
    try {
      const address = await resolvePaymentAddress();
      if (!isActiveOwner(owner)) return;
      const url = location.origin + "/pay/" + address;
      setLink({ owner, vault: config.vault, url });
      if (navigator.clipboard) {
        try { await navigator.clipboard.writeText(url); publishNotice({ message: "Payment link copied." }); }
        catch { publishNotice({ message: "Your payment link is ready to copy." }); }
      }
    } catch (error) {
      if (isActiveOwner(owner)) reportError(error, "We couldn’t create your payment link.");
    } finally { shareInProgress.current = false; setSharing(false); }
  }

  return <>
    <div className="page-heading"><div><h1>Portfolio</h1><p>Manage your funds and follow your positions.</p></div>
      {!!owner && <div className="portfolio-heading-actions">{walletMode === "passkey" && <span className="wallet-mode"><Fingerprint size={13} /> Passkey</span>}
        <button className="button" disabled={!!busy} onClick={disconnect}>Disconnect</button></div>}</div>
    {!owner && <section className="empty-state"><Wallet size={28} /><h2>Connect your account</h2>
      <p>Use a Stellar wallet or create a passkey account. No seed phrase, no fee prompt.</p>
      <div className="wallet-options"><button className="button primary" onClick={() => void connect()}>Connect account</button>
        {passkeyAvailable && <button className="button" onClick={() => void connectPasskey(true)}><Fingerprint size={16} /> Create passkey account</button>}</div>
      {passkeyAvailable && <button className="text-link plain-button" onClick={() => void connectPasskey(false)}>I already have a passkey</button>}</section>}
    {!!owner && !config.vault && <section className="empty-state"><h2>Funds are temporarily unavailable</h2><p>Check back in a moment.</p></section>}
    {!!owner && !!config.vault && <>
      {accountError && <p className="inline-error" role="alert">{accountError}</p>}
      <section className="funds-card">
        <div><span>Available to spend</span><strong>{account ? formatUsdc(account.balance) : "—"} <small>USDC</small></strong></div>
        <div className="funds-actions">
          <button className="button primary" aria-pressed={initialView === "add"} onClick={() => showFunding("add")}><ArrowDownLeft size={16} /> Add funds</button>
          <button className="button" aria-pressed={initialView === "withdraw"} onClick={() => showFunding("withdraw")}><ArrowUpRight size={16} /> Withdraw</button>
        </div>
      </section>
      {initialView === "add" && <section className="panel funding-form" aria-label="Add test funds">
        <div className="funding-heading"><h2>Add test funds</h2><button type="button" className="text-link plain-button" onClick={showOverview}>Overview</button></div>
        <DepositForm key={owner + ":" + config.vault} />
        <div className="share-payment">
          <button className="button" disabled={!!busy || sharing} onClick={() => void share()}><Link2 size={16} /> Copy payment link</button>
          {paymentLink && <label>Payment link<input value={paymentLink} readOnly onFocus={event => event.target.select()} /></label>}
        </div>
      </section>}
      {initialView === "withdraw" && account && <section className="panel funding-form">
        <div className="funding-heading"><h2>Withdraw funds</h2><button type="button" className="text-link plain-button" onClick={showOverview}>Overview</button></div>
        <PayoutForm key={owner + ":" + config.vault} balance={account.balance} />
      </section>}
      <Positions /><Withdrawals />
    </>}
  </>;
}

export function PayAddress({ address }: { address: string }) {
  const { config, configPending, refreshConfig } = useSession();
  let valid = false;
  try { if (config.vault) valid = !!verifyMuxedDeposit(address, config.vault); } catch {}
  return <>
    <div className="page-heading"><div><h1>Send a payment</h1><p>Send test USDC through this payment link.</p></div></div>
    <section className="panel pay-panel">
      {valid && <DepositForm key={address + ":" + config.vault} recipient={address} />}
      {!valid && config.vault && <p role="status">This payment link is invalid. Ask the recipient for a new one.</p>}
      {!config.vault && configPending && <p role="status">Checking the payment link…</p>}
      {!config.vault && !configPending && <p role="alert" className="inline-error">Payments are temporarily unavailable. <button className="text-link plain-button" onClick={refreshConfig}>Try again</button></p>}
      <Link className="text-link" href="/portfolio">Return to portfolio</Link>
    </section>
  </>;
}
