"use client";

import { Wallet } from "lucide-react";
import { useRef, useState } from "react";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import { formatUsdc } from "../lib/amounts.ts";
import { quoteCrossChainWithdrawal } from "../lib/cashout.ts";
import { CCTP_ROUTES, type AppConfig } from "../lib/config.ts";
import { bytes32, i128, readContract, remoteEvmRecipient, stellarAddress, toHex } from "../lib/stellar.ts";
import { parseTradeInput } from "../lib/trading.ts";
import { connectPayoutWallet } from "../lib/wallet.ts";
import { useResource } from "./shell.tsx";

export type PayoutNotice = { message: string; error?: boolean; tx?: string };

export type PayoutComplete = {
  local: boolean;
  txHash: string;
  amount: bigint;
  destinationDomain: number;
  recipient: string;
};

export type PayoutFormProps = {
  config: AppConfig;
  owner: string;
  balance: bigint;
  busy: string;
  transact: (method: string, label: string, ...args: xdr.ScVal[]) => Promise<{ txHash: string }>;
  isActiveOwner: (address: string) => boolean;
  publishNotice: (notice: PayoutNotice) => void;
  reportError: (error: unknown, fallback: string) => void;
  allowEvmWalletConnect?: boolean;
  defaultRecipientToOwner?: boolean;
  restrictLocalRecipientToWallet?: boolean;
  onComplete?: (result: PayoutComplete) => void;
};

function shortDestination(address: string) {
  return address.length > 16 ? address.slice(0, 6) + "…" + address.slice(-5) : address;
}

export function PayoutForm({
  config, owner, balance, busy, transact, isActiveOwner, publishNotice, reportError,
  allowEvmWalletConnect = true, defaultRecipientToOwner = true, restrictLocalRecipientToWallet = false, onComplete,
}: PayoutFormProps) {
  const [domain, setDomain] = useState(27);
  const [recipient, setRecipient] = useState("");
  const [manual, setManual] = useState(!defaultRecipientToOwner);
  const [amount, setAmount] = useState("");
  const [review, setReview] = useState<{ address: string; quote: ReturnType<typeof quoteCrossChainWithdrawal> }>();
  const [working, setWorking] = useState(false);
  const request = useRef(false);
  const local = domain === 27;
  const fee = useResource<{ basisPoints: string }>(local ? "" : "/api/payout-fee?destination=" + domain, 30_000);
  const units = parseTradeInput(amount);
  const target = local && defaultRecipientToOwner && !recipient.trim() ? owner : recipient.trim();
  const route = CCTP_ROUTES.find(item => item.domain === domain);
  const routeName = local ? "Stellar" : route?.label.replace(" Sepolia", "") ?? "";
  let quote: ReturnType<typeof quoteCrossChainWithdrawal> | undefined;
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
        if (restrictLocalRecipientToWallet) {
          if (!StrKey.isValidEd25519PublicKey(target)) throw new Error("Enter a Stellar wallet address that starts with G.");
        } else if (!StrKey.isValidEd25519PublicKey(target) && !StrKey.isValidContract(target)) {
          throw new Error("Enter a valid Stellar wallet address.");
        }
        if (target === config.vault) throw new Error("Enter a wallet address outside the vault.");
      } else remoteEvmRecipient(target);
      setReview({ address: target, quote });
    } catch (error) {
      publishNotice({ message: error instanceof Error ? error.message : "Check your destination wallet and try again.", error: true });
    }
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
    let txHash = "";
    try {
      const payer = stellarAddress(owner);
      if (local) {
        const receipt = await transact("withdraw_stellar", "Withdrawal", payer, stellarAddress(address), i128(approval.burn));
        txHash = receipt.txHash;
      } else {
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
          const receipt = await transact("withdraw_cctp", "Withdrawal request", payer, withdrawalId, i128(approval.burn),
            xdr.ScVal.scvU32(domain), remoteEvmRecipient(address), i128(approval.maxFee));
          txHash = receipt.txHash;
        }
        localStorage.removeItem(pendingKey);
      }
      setAmount("");
      setReview(undefined);
      onComplete?.({ local, txHash, amount: approval.burn, destinationDomain: domain, recipient: address });
    } catch (error) {
      if (isActiveOwner(owner)) reportError(error, "We could not complete this withdrawal.");
    } finally { request.current = false; setWorking(false); }
  }

  const tooMuch = !!quote && quote.burn > balance;
  return <div className="form-grid">
    {!review && <>
      <label>Send to<select value={domain} disabled={working || !!busy}
        onChange={event => {
          const next = Number(event.target.value);
          setDomain(next);
          setRecipient("");
          setManual(next === 27 && !defaultRecipientToOwner);
        }}>
        <option value={27}>{defaultRecipientToOwner ? "My connected wallet" : "Stellar wallet"}</option>
        {CCTP_ROUTES.map(item => <option key={item.domain} value={item.domain}>{item.label.replace(" Sepolia", "")} wallet</option>)}
      </select></label>
      {!allowEvmWalletConnect && <label>{local ? "Stellar wallet address" : routeName + " address"}
        <input value={recipient} placeholder={local ? "G…" : "0x…"} autoComplete="off" spellCheck={false}
          disabled={working || !!busy} onChange={event => setRecipient(event.target.value)} /></label>}
      {allowEvmWalletConnect && <>
        {!local && <div className="recipient-select">
          <button className="button" disabled={working || !!busy} onClick={() => void linkWallet()}>
            <Wallet size={16} /> {recipient && !manual ? "Wallet " + shortDestination(recipient) : "Connect payout wallet"}
          </button>
        </div>}
        <details open={manual} onToggle={event => setManual(event.currentTarget.open)}>
          <summary>Other options</summary>
          <label>Use another wallet address<input value={recipient} placeholder={local ? "Stellar address" : routeName + " address"}
            disabled={working || !!busy} onChange={event => setRecipient(event.target.value)} /></label>
        </details>
      </>}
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
        <div><dt>Deliver to</dt><dd>{local && review.address === owner ? "My wallet" : routeName + " wallet " + shortDestination(review.address)}</dd></div>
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
