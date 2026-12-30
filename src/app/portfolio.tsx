"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDownLeft, ArrowUpRight, Fingerprint, Link2, Settings, Wallet } from "lucide-react";
import { useRef, useState } from "react";
import { StrKey, scValToNative } from "@stellar/stellar-sdk";
import { formatUsdc } from "../lib/amounts.ts";
import { CCTP_ROUTES, stellarExplorer } from "../lib/config.ts";
import { type PublicWithdrawal } from "../lib/public.ts";
import { i128, muxedDepositAddress, readContractFresh, stellarAddress, verifyMuxedDeposit } from "../lib/stellar.ts";
import { parseTradeInput } from "../lib/trading.ts";
import { ensureTestWallet } from "../lib/test-funds.ts";
import { useResource, useSession } from "./shell.tsx";
import { PositionsPreview } from "./positions.tsx";
import { PayoutForm } from "./payout-form.tsx";

type FundingView = "overview" | "add" | "withdraw";

function usePaymentAddress() {
  const { account, config, transact } = useSession();
  return async (address: string) => {
    if (!config.vault) throw new Error("Adding funds is temporarily unavailable.");
    if (account?.id) return muxedDepositAddress(config.vault, account.id);
    const owner = stellarAddress(address);
    const existing = await readContractFresh(config, "account_id", owner) as bigint | null;
    if (existing) return muxedDepositAddress(config.vault, BigInt(existing));
    if (config.testFunds && !StrKey.isValidContract(address)) await ensureTestWallet(config, address);
    const receipt = await transact("register", "Account setup", owner);
    const returned = receipt.returnValue ? scValToNative(receipt.returnValue) : undefined;
    const value = typeof returned === "bigint" && returned > 0n
      ? returned
      : await readContractFresh(config, "account_id", owner) as bigint | null;
    if (typeof value !== "bigint" || value <= 0n) throw new Error("Your account is being set up. Try again shortly.");
    return muxedDepositAddress(config.vault, value);
  };
}

function DepositForm({ recipient }: { recipient?: string }) {
  const { config, owner, connect, transact, busy, reportError, publishNotice, refreshAccount } = useSession();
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
      if (!recipient && config.testFunds && !StrKey.isValidContract(owner)) await ensureTestWallet(config, owner);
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
      if (StrKey.isValidContract(owner)) await ensureAddress(owner);
      const result = await ensureTestWallet(config, owner);
      if (StrKey.isValidContract(owner) && (result.funded || result.alreadyFunded)) refreshAccount();
      publishNotice({ message: result.funded
        ? `${result.amount} test USDC added to your wallet. You can deposit now.`
        : result.alreadyFunded ? "Your wallet already has test USDC." : "Your test wallet is ready." });
    } catch (error) {
      reportError(error, "We could not prepare your test wallet.");
    } finally { setFunding(false); }
  }

  return <div className="form-grid">
    {owner && StrKey.isValidContract(owner) && <p className="subtle passkey-funding-note">Your passkey account has sponsored Stellar fees. “Get 50 test USDC” credits your vault balance immediately, or send USDC to your permanent deposit address below.</p>}
    <label>Amount in USDC<input value={amount} inputMode="decimal" placeholder="0.00" disabled={working || !!busy}
      onChange={event => setAmount(event.target.value)} /></label>
    <div className="presets" aria-label="Common amounts">{[5, 10, 25].map(value => <button className="button" key={value}
      disabled={working || !!busy} onClick={() => setAmount(String(value))}>{value} USDC</button>)}</div>
    {!recipient && config.testFunds && <button type="button" className="button test-usdc-button" disabled={!!busy || funding}
      onClick={() => void addTestUsdc()}>{funding ? "Preparing test funds…" : "Get 50 test USDC"}</button>}
    <button className="button primary full" disabled={!!busy || working || funding || (!!owner && units === 0n)}
      onClick={() => void fund()}>{owner ? recipient ? "Send payment" : "Add funds" : "Connect account"}</button>
    {!recipient && <details><summary>Need test USDC?</summary>
      <p>Use the button above for a one-click Testnet wallet, USDC trustline, and 50 test USDC. You can also use Circle’s faucet.</p>
      <a className="text-link" href="https://faucet.circle.com/" target="_blank" rel="noreferrer">Open test funds faucet <ArrowUpRight size={14} /></a>
    </details>}
  </div>;
}

const withdrawalStatus: Record<string, string> = {
  BURNED: "Sent from Stellar",
  ATTESTED: "Preparing delivery",
  MINT_SUBMITTED: "Confirming delivery",
  MINTED: "Delivered",
};

export function Withdrawals() {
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

export function Portfolio({ initialView }: { initialView: FundingView }) {
  const router = useRouter();
  const { config, owner, walletMode, account, accountError, busy, connect, connectPasskey, passkeyAvailable, disconnect,
    isActiveOwner, publishNotice, reportError, transact } = useSession();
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
        <Link className="button" href="/settings"><Settings size={15} /> Settings</Link>
        <Link className="button" href="/profile">Profile</Link>
        <button className="button" disabled={!!busy} onClick={disconnect}>Disconnect</button></div>}</div>
    {!owner && <section className="empty-state"><Wallet size={28} /><h2>Connect your account</h2>
      <p>Use a Stellar wallet or create a passkey account. No seed phrase, no fee prompt.</p>
      <div className="wallet-options"><button className="button primary" onClick={() => void connect()}>Connect account</button>
        {passkeyAvailable && <button className="button" onClick={() => void connectPasskey(true).catch(() => {})}><Fingerprint size={16} /> Create passkey account</button>}</div>
      {passkeyAvailable && <button className="text-link plain-button" onClick={() => void connectPasskey(false).catch(() => {})}>I already have a passkey</button>}</section>}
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
        <PayoutForm key={owner + ":" + config.vault} config={config} owner={owner} balance={account.balance} busy={busy}
          transact={transact} isActiveOwner={isActiveOwner} publishNotice={publishNotice} reportError={reportError}
          defaultRecipientToOwner={walletMode === "extension"} restrictLocalRecipientToWallet={walletMode === "passkey"} />
      </section>}
      <PositionsPreview />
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
