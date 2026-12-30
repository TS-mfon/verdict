"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight, BadgeCheck, CircleAlert, Copy, ExternalLink, Fingerprint, LoaderCircle, LockKeyhole, Orbit,
  RefreshCcw, ShieldCheck, Sparkles, Wallet, X,
} from "lucide-react";
import type { xdr } from "@stellar/stellar-sdk";
import { formatUsdc } from "../../../lib/amounts.ts";
import { stellarExplorer, type AppConfig } from "../../../lib/config.ts";
import { existingPasskey, passkeySupported, smartWalletOperation, unlockPasskeyForOwner } from "../../../lib/passkey.ts";
import type { PublicProfile } from "../../../lib/profile.ts";
import { readVaultAccount } from "../../../lib/stellar.ts";
import { requestWorkerWake } from "../../../lib/wake.ts";
import { PayoutForm, type PayoutNotice } from "../../payout-form.tsx";

type TelegramWebApp = {
  initData?: string;
  ready(): void;
  expand(): void;
  close(): void;
  openLink?: (url: string) => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  BackButton?: { show(): void; hide(): void; onClick(handler: () => void): void; offClick(handler: () => void): void };
  HapticFeedback?: { notificationOccurred?: (type: "error" | "success" | "warning") => void; impactOccurred?: (style: string) => void };
};

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

type MiniAppSession = {
  owner: string;
  profile: PublicProfile;
  config: AppConfig;
  canWithdrawWithPasskey: boolean;
  telegram: { id: number; username?: string; firstName?: string };
};

type LoadState = "loading" | "no-telegram" | "not-linked" | "error" | "ready";
type PasskeyState =
  | { kind: "checking" }
  | { kind: "locked" }
  | { kind: "different"; contractId: string }
  | { kind: "unlocked" }
  | { kind: "unavailable" };

function telegramApp() {
  return typeof window === "undefined" ? undefined : window.Telegram?.WebApp;
}

function hashInitData() {
  if (typeof window === "undefined") return "";
  const raw = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("tgWebAppData")
    ?? new URLSearchParams(window.location.search).get("tgWebAppData")
    ?? "";
  let value = raw;
  // Telegram encodes the whole initData string in the launch URL. Some older
  // clients encode it a second time, so unwrap only until real fields appear.
  for (let pass = 0; pass < 2 && value && !/(?:^|&)(?:query_id|user|auth_date|hash)=/.test(value); pass++) {
    try { value = decodeURIComponent(value); } catch { break; }
  }
  return value;
}

function launchInitData() {
  return telegramApp()?.initData || hashInitData();
}

function haptic(kind: "success" | "error") {
  try { telegramApp()?.HapticFeedback?.notificationOccurred?.(kind); } catch { /* Haptics are optional. */ }
}

function shortAddress(address: string) {
  return address.length > 18 ? address.slice(0, 6) + "…" + address.slice(-5) : address;
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map(part => part[0]?.toUpperCase() ?? "").join("") || "V").slice(0, 2);
}

function passkeyMessage(error: unknown) {
  if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
    return "No matching passkey was approved. Use the device and browser where you created this passkey, then tap unlock again.";
  }
  return error instanceof Error && error.message ? error.message : "We could not unlock your passkey.";
}

export function MiniAppWithdraw() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [loadError, setLoadError] = useState("");
  const [session, setSession] = useState<MiniAppSession>();
  const [initData, setInitData] = useState("");
  const [launchAttempt, setLaunchAttempt] = useState(0);
  const [reload, setReload] = useState(0);
  const [passkey, setPasskey] = useState<PasskeyState>({ kind: "checking" });
  const [passkeyError, setPasskeyError] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [balance, setBalance] = useState<bigint>();
  const [balanceError, setBalanceError] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<PayoutNotice>();
  const [copied, setCopied] = useState<"address" | "link" | "">("");
  const [origin, setOrigin] = useState("");
  const webAppRef = useRef<TelegramWebApp | undefined>(undefined);
  const backBound = useRef(false);

  useEffect(() => {
    setOrigin(window.location.origin);
    setLoadState("loading");
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    function attempt() {
      if (cancelled) return;
      const app = telegramApp();
      if (app) {
        webAppRef.current = app;
        try {
          app.ready();
          app.expand();
          app.setHeaderColor?.("#0b241b");
          app.setBackgroundColor?.("#f1f4f1");
        } catch { /* Older clients support only a subset of these methods. */ }
        if (!backBound.current) {
          backBound.current = true;
          try {
            app.BackButton?.onClick(() => { try { app.close(); } catch { window.history.back(); } });
          } catch { /* BackButton is optional. */ }
        }
        try { app.BackButton?.show(); } catch { /* BackButton is optional. */ }
      }
      const value = launchInitData();
      if (value) { setInitData(value); return; }
      const timeout = app ? 2_500 : 8_000;
      if (Date.now() - startedAt >= timeout) { setLoadState("no-telegram"); return; }
      timer = setTimeout(attempt, 120);
    }
    attempt();
    window.addEventListener("hashchange", attempt);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener("hashchange", attempt);
      try { webAppRef.current?.BackButton?.hide(); } catch { /* optional */ }
    };
  }, [launchAttempt]);

  useEffect(() => {
    if (!initData) return;
    let cancelled = false;
    setLoadState("loading");
    setLoadError("");
    async function connect() {
      try {
        const response = await fetch("/api/telegram/miniapp/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData }),
          signal: AbortSignal.timeout(25_000),
        });
        const body = await response.json().catch(() => null) as (MiniAppSession & { error?: string }) | null;
        if (cancelled) return;
        if (response.status === 404) { setLoadState("not-linked"); return; }
        if (!response.ok || !body || typeof body.owner !== "string" || !body.config) {
          setLoadError(body?.error ?? (response.status === 503
            ? "Your Verdict account is temporarily unavailable. Try again shortly."
            : "We could not verify this Telegram session."));
          setLoadState("error");
          return;
        }
        setSession(body);
        setLoadState("ready");
      } catch (error) {
        if (cancelled) return;
        setLoadError(error instanceof DOMException && error.name === "TimeoutError"
          ? "Telegram verification timed out. Try again."
          : "We could not reach Verdict. Check your connection and try again.");
        setLoadState("error");
      }
    }
    void connect();
    return () => { cancelled = true; };
  }, [initData, reload]);

  const refreshBalance = useCallback(async () => {
    if (!session?.config.vault) return;
    try {
      const account = await readVaultAccount(session.config, session.owner);
      setBalance(account.balance);
      setBalanceError("");
    } catch {
      setBalanceError("We could not refresh your vault balance.");
    }
  }, [session]);

  useEffect(() => {
    if (loadState !== "ready" || !session?.config.vault) return;
    void refreshBalance();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refreshBalance(); }, 20_000);
    return () => clearInterval(timer);
  }, [loadState, session, refreshBalance]);

  useEffect(() => {
    if (loadState !== "ready" || !session) return;
    if (!session.canWithdrawWithPasskey || !session.config.smartAccount?.enabled || !passkeySupported(session.config)) {
      setPasskey({ kind: "unavailable" });
      return;
    }
    let active = true;
    setPasskey({ kind: "checking" });
    void existingPasskey(session.config, false).then(contractId => {
      if (!active) return;
      setPasskey(contractId === session.owner ? { kind: "unlocked" }
        : contractId ? { kind: "different", contractId } : { kind: "locked" });
    }).catch(() => { if (active) setPasskey({ kind: "locked" }); });
    return () => { active = false; };
  }, [loadState, session]);

  async function unlock() {
    if (!session || unlocking) return;
    setUnlocking(true);
    setPasskeyError("");
    try {
      await unlockPasskeyForOwner(session.config, session.owner);
      setPasskey({ kind: "unlocked" });
      haptic("success");
      void refreshBalance();
    } catch (error) {
      haptic("error");
      setPasskeyError(passkeyMessage(error));
    } finally { setUnlocking(false); }
  }

  const transact = useCallback(async (method: string, label: string, ...args: xdr.ScVal[]) => {
    if (!session) throw new Error("Open this Mini App from Telegram.");
    if (passkey.kind !== "unlocked") throw new Error("Unlock your passkey to continue.");
    setNotice(undefined);
    setBusy("Preparing your request…");
    try {
      const receipt = await smartWalletOperation(session.config, session.owner, method, args, undefined, stage => {
        setBusy(stage === "preparing" ? "Preparing your request…" : stage === "approve" ? "Approve with your passkey" : "Confirming on Stellar…");
      });
      setNotice({ message: label + " confirmed.", tx: receipt.txHash });
      haptic("success");
      void requestWorkerWake(method);
      void refreshBalance();
      return receipt;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      const pending = /^Confirmation is pending\. Check Stellar transaction ([a-f0-9]{64})/.exec(reason);
      if (pending) {
        const message = "We’re still checking your request. Tap the action again to check its status.";
        setNotice({ message, tx: pending[1] });
        throw new Error(message);
      }
      const message = /Stellar (rejected|transaction failed|could not prepare)|archived|additional authorization/i.test(reason)
        ? "This request could not go through. Check your balance and try again." : reason || "We could not complete this request.";
      setNotice({ message, error: true });
      haptic("error");
      throw new Error(message);
    } finally { setBusy(""); }
  }, [session, passkey.kind, refreshBalance]);

  const reportError = useCallback((error: unknown, fallback: string) => {
    const message = error instanceof Error && error.message ? error.message : fallback;
    setNotice(previous => previous?.message === message ? previous : { message, error: true });
  }, []);

  const isActiveOwner = useCallback(
    (address: string) => !!session && passkey.kind === "unlocked" && address === session.owner,
    [session, passkey.kind],
  );

  function openLink(url: string) {
    const app = webAppRef.current;
    if (app?.openLink) { try { app.openLink(url); return; } catch { /* Fall through to navigation. */ } }
    window.location.assign(url);
  }

  async function copyText(kind: "address" | "link", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied(current => current === kind ? "" : current), 1_600);
    } catch {
      setNotice({ message: "Clipboard access is unavailable. Select and copy the text instead.", error: true });
    }
  }

  const portfolioUrl = origin + "/portfolio?view=withdraw";
  const displayName = session?.profile.displayName || session?.profile.username || session?.telegram.firstName || "Verdict trader";
  const handle = session?.profile.username ? "@" + session.profile.username : session?.telegram.username ? "@" + session.telegram.username : "";
  const avatar = session?.profile.avatar?.startsWith("data:image/") ? session.profile.avatar : "";

  return <div className="tg-app">
    <header className="tg-header">
      <div className="tg-header-inner">
        <span className="tg-brand"><span className="tg-brand-mark"><Orbit size={18} /></span>
          <span>Verdict<small>Telegram Mini App</small></span></span>
        <span className="tg-private"><LockKeyhole size={12} /> Private session</span>
      </div>
    </header>

    <main className="tg-main">
      {loadState === "loading" && <section className="tg-card tg-state" aria-live="polite">
        <span className="tg-state-icon spin"><LoaderCircle size={22} /></span>
        <h1>Opening your vault</h1>
        <p>Verifying your Telegram session and loading your balance…</p>
      </section>}

      {loadState === "no-telegram" && <section className="tg-card tg-state">
        <span className="tg-state-icon"><Sparkles size={22} /></span>
        <h1>Open this inside Telegram</h1>
        <p>Verdict’s one-tap passkey withdrawal is a Telegram Mini App. Open the button in your private chat with Verdict, or use the portfolio in your browser.</p>
        <div className="tg-actions">
          <button className="button full" onClick={() => { setInitData(""); setLaunchAttempt(value => value + 1); }}>Check again</button>
          <a className="button primary full" href={portfolioUrl || "/portfolio?view=withdraw"}>Open web portfolio <ExternalLink size={15} /></a>
        </div>
      </section>}

      {loadState === "not-linked" && <section className="tg-card tg-state">
        <span className="tg-state-icon"><CircleAlert size={22} /></span>
        <h1>Link Telegram first</h1>
        <p>This chat is not connected to a Verdict account yet. Open Settings, choose Link Telegram, then tap the link to finish.</p>
        <div className="tg-actions">
          <button className="button primary full" onClick={() => openLink((origin || "") + "/settings")}>Open Settings <ExternalLink size={15} /></button>
        </div>
      </section>}

      {loadState === "error" && <section className="tg-card tg-state">
        <span className="tg-state-icon error"><CircleAlert size={22} /></span>
        <h1>We could not open your vault</h1>
        <p role="alert">{loadError}</p>
        <div className="tg-actions">
          <button className="button primary full" onClick={() => setReload(value => value + 1)}>Try again</button>
        </div>
      </section>}

      {loadState === "ready" && session && <>
        <section className="tg-profile-card">
          <div className="tg-avatar">{avatar ? <img src={avatar} alt="" /> : initials(displayName)}</div>
          <div className="tg-profile-copy">
            <strong>{displayName}</strong>
            <span>{handle || "Linked Verdict account"}</span>
          </div>
          <span className="tg-linked"><BadgeCheck size={13} /> Linked</span>
          <button className="tg-address" onClick={() => void copyText("address", session.owner)} aria-label="Copy account address">
            <code>{shortAddress(session.owner)}</code>
            {copied === "address" ? <BadgeCheck size={14} /> : <Copy size={14} />}
          </button>
        </section>

        <section className="tg-balance-card">
          <div>
            <span>Available in vault</span>
            <strong>{balance === undefined ? "—" : formatUsdc(balance)} <small>USDC</small></strong>
            <em>Stellar testnet · Owner-authorized withdrawals</em>
          </div>
          <button className="tg-icon-button" aria-label="Refresh balance" onClick={() => void refreshBalance()}><RefreshCcw size={15} /></button>
        </section>
        {balanceError && <p className="tg-inline-error" role="alert">{balanceError}</p>}

        {!session.canWithdrawWithPasskey && <section className="tg-card tg-state">
          <span className="tg-state-icon"><Wallet size={22} /></span>
          <h1>Use your Stellar wallet</h1>
          <p>This chat is linked to a Stellar wallet address. Wallet accounts approve withdrawals with their wallet extension, so open Verdict in a desktop browser to continue.</p>
          <p className="tg-hint">One-tap passkey withdrawals are available for Verdict passkey smart accounts.</p>
          <div className="tg-actions">
            <button className="button primary full" onClick={() => openLink(portfolioUrl)}>Open portfolio <ExternalLink size={15} /></button>
            <button className="button full" onClick={() => void copyText("link", portfolioUrl)}><Copy size={15} /> {copied === "link" ? "Link copied" : "Copy portfolio link"}</button>
          </div>
        </section>}

        {session.canWithdrawWithPasskey && !session.config.smartAccount?.enabled && <section className="tg-card tg-state">
          <span className="tg-state-icon"><CircleAlert size={22} /></span>
          <h1>Passkey withdrawals are off</h1>
          <p>This deployment does not have passkey smart accounts enabled. Open the portfolio in your browser to withdraw with your wallet.</p>
          <div className="tg-actions">
            <button className="button primary full" onClick={() => openLink(portfolioUrl)}>Open portfolio <ExternalLink size={15} /></button>
          </div>
        </section>}

        {session.canWithdrawWithPasskey && session.config.smartAccount?.enabled && <>
          {passkey.kind === "checking" && <section className="tg-card tg-state" aria-live="polite">
            <span className="tg-state-icon spin"><LoaderCircle size={22} /></span>
            <h1>Checking this device</h1>
            <p>Looking for the passkey that protects this smart account…</p>
          </section>}

          {passkey.kind === "unavailable" && <section className="tg-card tg-state">
            <span className="tg-state-icon"><Fingerprint size={22} /></span>
            <h1>Passkeys are not available here</h1>
            <p>This device or browser cannot use passkeys. Open Verdict in a browser that supports passkeys to withdraw from your smart account.</p>
            <div className="tg-actions">
              <button className="button primary full" onClick={() => openLink(portfolioUrl)}>Open portfolio <ExternalLink size={15} /></button>
            </div>
          </section>}

          {(passkey.kind === "locked" || passkey.kind === "different") && <section className="tg-card tg-unlock">
            <span className="tg-state-icon"><Fingerprint size={24} /></span>
            <span className="eyebrow">PASSKEY REQUIRED</span>
            <h1>{passkey.kind === "different" ? "Unlock the linked passkey" : "Approve with your passkey"}</h1>
            <p>{passkey.kind === "different"
              ? `A different Verdict account (${shortAddress(passkey.contractId)}) is active on this device. Unlock the passkey for ${shortAddress(session.owner)} to withdraw.`
              : "Your smart account is protected by a passkey. Use the device and browser where you created it. Verdict never sees your private key, and the Telegram bot cannot withdraw your funds."}</p>
            {passkeyError && <p className="tg-inline-error" role="alert">{passkeyError}</p>}
            <button className="button primary full tg-unlock-button" disabled={unlocking} onClick={() => void unlock()}>
              {unlocking ? <><LoaderCircle size={17} className="spin" /> Waiting for passkey…</> : <><Fingerprint size={17} /> Unlock with passkey</>}
            </button>
            <p className="tg-hint"><ShieldCheck size={13} /> One-tap approval happens on this device. Withdrawals always require your passkey.</p>
          </section>}

          {passkey.kind === "unlocked" && <section className="tg-card tg-withdraw-card">
            <div className="tg-card-head">
              <div><span className="eyebrow">WITHDRAW</span><h2>Send USDC out</h2></div>
              <span className="tg-unlocked"><Fingerprint size={13} /> Passkey ready</span>
            </div>
            <PayoutForm config={session.config} owner={session.owner} balance={balance ?? 0n} busy={busy}
              transact={transact} isActiveOwner={isActiveOwner} publishNotice={setNotice} reportError={reportError}
              allowEvmWalletConnect={false} defaultRecipientToOwner={false} restrictLocalRecipientToWallet
              onComplete={() => { void refreshBalance(); }} />
            <p className="tg-security-note"><ShieldCheck size={14} /> Withdraw to a Stellar wallet or another chain. Your passkey signs each withdrawal; the bot can trade within its limits, but can never move funds out.</p>
          </section>}
        </>}

        <footer className="tg-foot">
          <span>Verdict · the market that settles itself</span>
          <a href="/activity" onClick={event => { event.preventDefault(); openLink((origin || "") + "/activity"); }}>Activity <ArrowUpRight size={13} /></a>
        </footer>
      </>}
    </main>

    {notice && <div className={"tg-toast" + (notice.error ? " error" : "")} role={notice.error ? "alert" : "status"}>
      <span>{notice.message}</span>
      {notice.tx && <a href={stellarExplorer(notice.tx)} target="_blank" rel="noreferrer">Receipt</a>}
      <button aria-label="Dismiss notification" className="tg-toast-close" onClick={() => setNotice(undefined)}><X size={15} /></button>
    </div>}
  </div>;
}
