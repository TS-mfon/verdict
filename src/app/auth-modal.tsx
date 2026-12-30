"use client";

import { useRouter } from "next/navigation";
import { ArrowRight, Check, Copy, Fingerprint, Loader2, Mail, ShieldCheck, Wallet, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { StrKey, scValToNative } from "@stellar/stellar-sdk";
import { emailNameProblem, emailProblem, normalizeEmail, passwordProblem, type EmailOtpPurpose, type EmailSession } from "../lib/email-auth.ts";
import { readContractFresh, stellarAddress } from "../lib/stellar.ts";
import { ensureTestWallet } from "../lib/test-funds.ts";
import { getJson, useSession } from "./shell.tsx";

export type AuthIntent = {
  marketId?: string;
  question?: string;
  side?: "Yes" | "No";
};

type AuthMode = "choose" | "email" | "verify" | "passkey-setup" | "address";
type EmailMode = "signin" | "signup";

function marketTarget(intent?: AuthIntent) {
  if (!intent?.marketId) return "";
  const side = intent.side ? `?side=${intent.side.toLowerCase()}#order` : "";
  return `/markets/${intent.marketId}${side}`;
}

export function AuthModal({ open, onClose, intent }: { open: boolean; onClose: () => void; intent?: AuthIntent }) {
  const router = useRouter();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const workingRef = useRef(false);
  const otpInFlight = useRef(false);
  const {
    config, configPending, owner, busy, connect, connectPasskey, passkeyAvailable, emailSession, refreshEmailSession,
    transact, publishNotice, refreshAccount,
  } = useSession();
  const [mode, setMode] = useState<AuthMode>("choose");
  const [emailMode, setEmailMode] = useState<EmailMode>("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [otp, setOtp] = useState("");
  const [otpPurpose, setOtpPurpose] = useState<EmailOtpPurpose>("signup");
  const [otpSending, setOtpSending] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [result, setResult] = useState<EmailSession | null>(null);
  const [createdOwner, setCreatedOwner] = useState("");
  const [copied, setCopied] = useState(false);
  const [funding, setFunding] = useState(false);
  const [fundNote, setFundNote] = useState("");

  workingRef.current = working || !!busy || funding || otpSending;

  useEffect(() => {
    if (!open) return;
    setError("");
    setInfo("");
    setWorking(false);
    setFundNote("");
    setCreatedOwner("");
    setOtp("");
    setOtpPurpose("signup");
    otpInFlight.current = false;
    if (emailSession?.owner) {
      setResult(emailSession);
      setEmail(emailSession.email);
      setMode("address");
    } else if (emailSession) {
      setResult(emailSession);
      setEmail(emailSession.email);
      setMode("passkey-setup");
    } else {
      setResult(null);
      setMode("choose");
    }
  }, [open, emailSession]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => {
      const target = dialogRef.current?.querySelector<HTMLElement>("[data-autofocus], button, input, a")
        ?? dialogRef.current;
      target?.focus();
    }, 30);
    function keydown(event: KeyboardEvent) {
      if (event.key === "Escape" && !workingRef.current) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
        .filter(element => element.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", keydown);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, [open, onClose]);

  function complete(address?: string, navigate = true) {
    onClose();
    if (!navigate) return;
    const target = marketTarget(intent);
    if (target) {
      router.push(target);
    } else if (address) {
      publishNotice({ message: "You're connected. Pick a market to trade." });
      router.push("/markets");
    } else {
      publishNotice({ message: "You can explore every market before connecting." });
    }
  }

  async function withWallet() {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      const address = await connect({ redirect: false, quiet: true, throwOnError: true });
      if (!address) throw new Error("Wallet connection did not return an account.");
      complete(address);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Wallet connection failed.");
    } finally { setWorking(false); }
  }

  async function withPasskey(create: boolean) {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      const address = await connectPasskey(create, { redirect: false, quiet: true, throwOnError: true, userName: email.trim() || "Verdict trader" });
      if (!address) throw new Error(create ? "Passkey creation did not complete." : "No passkey account was selected.");
      complete(address);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Passkey connection failed.");
    } finally { setWorking(false); }
  }

  async function sendOtp(targetEmail = email, automatic = false, purpose: EmailOtpPurpose = otpPurpose) {
    const normalized = normalizeEmail(targetEmail);
    if (emailProblem(normalized)) { setError(emailProblem(normalized)); return; }
    if (otpInFlight.current) return;
    otpInFlight.current = true;
    setOtpSending(true);
    setError("");
    try {
      await getJson<{ sent: boolean }>("/api/auth/email/otp/send", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: normalized, purpose }),
      });
      setInfo(purpose === "signup"
        ? `We sent a 6-digit verification code to ${normalized}. Enter it below to finish creating your account.`
        : `We sent a 6-digit sign-in code to ${normalized}. Enter it below to continue.`);
      if (!automatic) setInfo(previous => previous + " A fresh code was just sent.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "We could not send a verification code. Try again.");
    } finally {
      otpInFlight.current = false;
      setOtpSending(false);
    }
  }

  async function submitEmail(event: FormEvent) {
    event.preventDefault();
    if (working || otpSending) return;
    const normalized = normalizeEmail(email);
    const problem = emailProblem(normalized) || passwordProblem(password) || (emailMode === "signup" ? emailNameProblem(name.trim()) : "");
    if (problem) { setError(problem); return; }
    setWorking(true);
    setError("");
    try {
      const response = await getJson<{ verificationRequired?: boolean; session: EmailSession | null; email?: string }>(
        emailMode === "signup" ? "/api/auth/email/signup" : "/api/auth/email/signin",
        { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: normalized, password, name: name.trim() }) });
      if (response.verificationRequired) {
        setEmail(normalized);
        setOtp("");
        setOtpPurpose("signup");
        setMode("verify");
        setInfo(`Sending a verification code to ${normalized}…`);
        await sendOtp(normalized, true, "signup");
        return;
      }
      if (!response.session) throw new Error("Email sign-in did not return a session.");
      setResult(response.session);
      setEmail(response.session.email);
      await refreshEmailSession();
      setPassword("");
      setMode(response.session.owner ? "address" : "passkey-setup");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Email sign-in failed.");
    } finally { setWorking(false); }
  }

  async function verifyOtp(event: FormEvent) {
    event.preventDefault();
    if (working) return;
    const normalized = normalizeEmail(email);
    const code = otp.trim();
    if (!/^\d{4,8}$/.test(code)) { setError("Enter the numeric code from your email."); return; }
    setWorking(true);
    setError("");
    try {
      const response = await getJson<{ session: EmailSession | null }>("/api/auth/email/otp/verify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: normalized,
          otp: code,
          purpose: otpPurpose,
          ...(otpPurpose === "signup" ? { password } : {}),
        }),
      });
      if (!response.session) throw new Error("That code was accepted but sign-in did not complete. Try again.");
      setResult(response.session);
      await refreshEmailSession();
      setOtp("");
      setPassword("");
      setMode(response.session.owner ? "address" : "passkey-setup");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "That code could not be verified.");
    } finally { setWorking(false); }
  }

  async function createEmailPasskey() {
    if (working) return;
    if (!passkeyAvailable) { setError("This browser does not support passkeys. Open Verdict in a recent browser to create your permanent address."); return; }
    setWorking(true);
    setError("");
    try {
      let passkeyOwner = createdOwner;
      if (!passkeyOwner) {
        const address = await connectPasskey(true, { redirect: false, quiet: true, throwOnError: true, userName: email.trim() || "Verdict trader" });
        if (!address) throw new Error("Passkey creation did not complete.");
        passkeyOwner = address;
        setCreatedOwner(address);
      }
      if (!StrKey.isValidContract(passkeyOwner)) throw new Error("Your passkey account address is invalid.");
      const receipt = await transact("register", "Account setup", stellarAddress(passkeyOwner));
      const returned = receipt.returnValue ? scValToNative(receipt.returnValue) : undefined;
      const value = typeof returned === "bigint" && returned > 0n
        ? returned
        : await readContractFresh(config, "account_id", stellarAddress(passkeyOwner)) as bigint | null;
      if (typeof value !== "bigint" || value <= 0n) throw new Error("Your vault account is still being prepared. Try again in a moment.");
      const bound = await getJson<{ session: EmailSession }>("/api/auth/email/owner", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner: passkeyOwner }),
      });
      setResult(bound.session);
      await refreshEmailSession();
      refreshAccount();
      setMode("address");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "We could not finish setting up your permanent address.");
    } finally { setWorking(false); }
  }

  async function unlockEmailPasskey() {
    if (working || !result?.owner) return;
    setWorking(true);
    setError("");
    try {
      const address = await connectPasskey(false, { redirect: false, quiet: true, throwOnError: true, owner: result.owner });
      if (!address) throw new Error("That passkey could not be unlocked on this device.");
      complete(address);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "That passkey could not be unlocked on this device.");
    } finally { setWorking(false); }
  }

  async function copyAddress() {
    if (!result?.depositAddress) return;
    try {
      await navigator.clipboard.writeText(result.depositAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      window.prompt("Copy your permanent deposit address", result.depositAddress);
    }
  }

  async function addTestFunds() {
    if (funding || !result?.owner) return;
    setFunding(true);
    setError("");
    setFundNote("");
    try {
      const funded = await ensureTestWallet(config, result.owner);
      refreshAccount();
      setFundNote(funded.funded
        ? `${funded.amount} test USDC added to your vault balance.`
        : funded.alreadyFunded ? "Your vault already has test USDC." : "Your test wallet is ready.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Test funds are temporarily unavailable.");
    } finally { setFunding(false); }
  }

  if (!open) return null;

  const activeOwner = result?.owner && owner === result.owner;
  const hasIntent = !!intent?.marketId;
  const busyNow = working || !!busy || funding || otpSending;
  const emailEnabled = config.emailAuth !== false || configPending;
  const title = mode === "address" ? "Your permanent deposit address"
    : mode === "passkey-setup" ? "One passkey. No seed phrase."
    : mode === "verify" ? "Verify your email"
    : mode === "email" ? (emailMode === "signup" ? "Create your account" : "Welcome back")
    : "Connect to Verdict";

  return <div className="auth-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busyNow) onClose(); }}>
    <div className="auth-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef} tabIndex={-1}>
      <header className="auth-head">
        <div>
          <span className="auth-eyebrow">{hasIntent ? "ONE STEP FROM TRADING" : "WELCOME TO VERDICT"}</span>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button type="button" className="icon-button auth-close" aria-label="Close sign-in" disabled={busyNow} onClick={onClose}><X size={19} /></button>
      </header>

      {intent?.question && <div className="auth-intent">
        <span>{intent.side ? `${intent.side.toUpperCase()} · ` : ""}You&apos;re taking a side on</span>
        <strong>{intent.question}</strong>
      </div>}

      {mode === "choose" && <div className="auth-body">
        <p className="auth-lede">Trade real-world outcomes on Stellar. Connect once — or create a fee-free account in seconds.</p>
        <div className="auth-methods">
          <button type="button" className="auth-method primary" data-autofocus disabled={busyNow} onClick={() => void withWallet()}>
            <span className="auth-method-icon"><Wallet size={19} /></span>
            <span><strong>Connect a Stellar wallet</strong><small>Freighter, Varial, or any supported wallet</small></span>
            <ArrowRight size={17} />
          </button>
          <button type="button" className="auth-method" disabled={busyNow || !emailEnabled}
            onClick={() => { setMode("email"); setError(""); setEmailMode("signup"); }}>
            <span className="auth-method-icon"><Mail size={19} /></span>
            <span><strong>Continue with email</strong><small>{emailEnabled
              ? "No wallet needed. Permanent deposit address, sponsored fees."
              : "Email sign-in is not configured on this deployment yet."}</small></span>
            <ArrowRight size={17} />
          </button>
          {passkeyAvailable && <button type="button" className="auth-method" disabled={busyNow} onClick={() => void withPasskey(true)}>
            <span className="auth-method-icon"><Fingerprint size={19} /></span>
            <span><strong>Create a passkey account</strong><small>Face ID, Touch ID, or device PIN. No seed phrase.</small></span>
            <ArrowRight size={17} />
          </button>}
          {passkeyAvailable && <button type="button" className="auth-method quiet" disabled={busyNow} onClick={() => void withPasskey(false)}>
            <span className="auth-method-icon"><Fingerprint size={19} /></span>
            <span><strong>I already have a passkey</strong><small>Unlock an existing Verdict smart account</small></span>
            <ArrowRight size={17} />
          </button>}
        </div>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <p className="auth-foot"><ShieldCheck size={14} /> Non-custodial. Verdict never asks for a seed phrase or private key.</p>
      </div>}

      {mode === "email" && <form className="auth-body" onSubmit={event => void submitEmail(event)}>
        <div className="auth-tabs" role="tablist" aria-label="Email account action">
          <button type="button" role="tab" aria-selected={emailMode === "signup"} className={emailMode === "signup" ? "selected" : ""}
            onClick={() => { setEmailMode("signup"); setError(""); }}>Create account</button>
          <button type="button" role="tab" aria-selected={emailMode === "signin"} className={emailMode === "signin" ? "selected" : ""}
            onClick={() => { setEmailMode("signin"); setError(""); }}>Sign in</button>
        </div>
        <p className="auth-lede">{emailMode === "signup"
          ? "Sign up with email, then secure it with a passkey. Your smart account gets a permanent vault deposit address and sponsored Stellar fees."
          : "Sign in to recover your permanent deposit address and unlock your passkey smart account."}</p>
        <div className="auth-fields">
          {emailMode === "signup" && <label>Name <span>(optional)</span><input data-autofocus value={name} maxLength={80} autoComplete="name" placeholder="How should we call you?"
            onChange={event => setName(event.target.value)} /></label>}
          <label>Email<input data-autofocus={emailMode === "signin" ? true : undefined} type="email" value={email} autoComplete="email" placeholder="you@example.com"
            onChange={event => setEmail(event.target.value)} /></label>
          <label>Password<input type="password" value={password} autoComplete={emailMode === "signup" ? "new-password" : "current-password"}
            placeholder="At least 8 characters" onChange={event => setPassword(event.target.value)} /></label>
        </div>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <button className="button primary full auth-submit" disabled={busyNow}>
          {working ? <><Loader2 size={16} className="spin" /> Checking your account…</> : emailMode === "signup" ? "Create email account" : "Sign in with email"}
        </button>
        <button type="button" className="text-link plain-button auth-back-link" disabled={busyNow} onClick={() => { setMode("choose"); setError(""); }}>← Other sign-in options</button>
        <p className="auth-foot"><ShieldCheck size={14} /> Email signs you in. A passkey — never a server-held key — controls your money.</p>
      </form>}

      {mode === "verify" && <form className="auth-body" onSubmit={event => void verifyOtp(event)}>
        <div className="auth-success"><Mail size={22} /><div><strong>Check your inbox</strong>
          <p>{info || `We sent a verification code to ${email}.`}</p></div></div>
        <label className="auth-otp-field">Verification code
          <input data-autofocus inputMode="numeric" autoComplete="one-time-code" maxLength={8} placeholder="6-digit code" value={otp}
            onChange={event => setOtp(event.target.value.replace(/\D/g, ""))} />
        </label>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <button type="submit" className="button primary full auth-submit" disabled={busyNow || otp.length < 4}>
          {working ? <><Loader2 size={16} className="spin" /> Verifying…</> : "Verify email & continue"}
        </button>
        <div className="auth-verify-actions">
          <button type="button" className="text-link plain-button" disabled={busyNow} onClick={() => void sendOtp(email, false, otpPurpose)}>
            {otpSending ? "Sending…" : "Resend code"}
          </button>
          <button type="button" className="text-link plain-button" disabled={busyNow} onClick={() => { setMode("email"); setEmailMode("signin"); setError(""); }}>
            Sign in with password instead
          </button>
        </div>
        <button type="button" className="text-link plain-button auth-back-link" disabled={busyNow} onClick={() => { setMode("choose"); setError(""); }}>← Other sign-in options</button>
      </form>}

      {mode === "passkey-setup" && <div className="auth-body">
        <p className="auth-lede">Your email is ready. Create a passkey smart account to claim a permanent deposit address backed by the Verdict vault. Every Stellar fee is sponsored by the relayer — no seed phrase, no gas.</p>
        {!passkeyAvailable && <p className="inline-error" role="alert">This browser does not support passkeys. Open Verdict in a recent desktop or mobile browser to finish your address.</p>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <button type="button" className="button primary full auth-submit" data-autofocus disabled={busyNow || !passkeyAvailable} onClick={() => void createEmailPasskey()}>
          {working ? <Loader2 size={16} className="spin" /> : <Fingerprint size={17} />}
          {working ? "Creating your passkey…" : createdOwner ? "Retry account setup" : "Create passkey & get my address"}
        </button>
        <p className="auth-foot"><ShieldCheck size={14} /> Passkeys use Face ID, Touch ID, Windows Hello, or your device PIN. No seed phrase, no fee prompt.</p>
        <button type="button" className="text-link plain-button auth-back-link" disabled={busyNow} onClick={() => { setMode("choose"); setError(""); }}>← Other sign-in options</button>
      </div>}

      {mode === "address" && <div className="auth-body">
        <div className="auth-address-card">
          <div className="auth-address-head"><span className="auth-address-mark"><Check size={16} /></span><div><strong>Permanent deposit address</strong><small>One vault contract. A million deposit addresses.</small></div></div>
          {result?.depositAddress ? <>
            <label>Send USDC on Stellar to <input readOnly value={result.depositAddress} onFocus={event => event.target.select()} /></label>
            <button type="button" className="button full" onClick={() => void copyAddress()}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? "Copied address" : "Copy deposit address"}</button>
          </> : <p className="inline-error" role="alert">Your account is linked, but its deposit address is still being prepared. Try again shortly.</p>}
          <p className="auth-address-note">This address never changes for this account. It points to your personal muxed ID inside the shared Verdict vault, so your balance stays pooled for trading.</p>
        </div>
        {fundNote && <p className="auth-success-line" role="status"><Check size={15} /> {fundNote}</p>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        {result?.owner && config.testFunds && <button type="button" className="button full" disabled={busyNow || funding} onClick={() => void addTestFunds()}>
          {funding ? <><Loader2 size={16} className="spin" /> Preparing test funds…</> : "Add 50 test USDC"}
        </button>}
        {result?.owner && !activeOwner && <button type="button" className="button primary full auth-submit" data-autofocus disabled={busyNow || !passkeyAvailable} onClick={() => void unlockEmailPasskey()}>
          {working ? <Loader2 size={17} className="spin" /> : <Fingerprint size={17} />}
          {working ? "Unlocking…" : "Unlock with passkey"}
        </button>}
        {result?.owner && activeOwner && <button type="button" className="button primary full auth-submit" data-autofocus disabled={busyNow} onClick={() => complete(result.owner)}>
          {hasIntent ? "Continue to market" : "Explore live markets"} <ArrowRight size={16} />
        </button>}
        {!activeOwner && <button type="button" className="text-link plain-button auth-back-link" disabled={busyNow} onClick={() => complete(undefined, false)}>
          {hasIntent ? "Not now — keep browsing" : "Continue browsing"}
        </button>}
        <p className="auth-foot"><ShieldCheck size={14} /> Passkey approvals are sponsored on Stellar Testnet. Verdict never stores your private key.</p>
      </div>}
    </div>
  </div>;
}
