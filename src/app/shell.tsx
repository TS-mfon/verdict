"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Fingerprint, Loader2, Orbit, Plus, Wallet, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { TESTNET_RPC, stellarExplorer, type AppConfig } from "../lib/config.ts";
import type { EmailSession } from "../lib/email-auth.ts";
import { connectPasskey as connectPasskeyWallet, createPasskey as createPasskeyWallet, disconnectPasskey, existingPasskey,
  passkeySupported, rememberWalletMode, storedWalletMode, unlockPasskeyForOwner } from "../lib/passkey.ts";
import { readVaultAccount, type VaultAccount } from "../lib/stellar.ts";
import { connectWallet, existingWallet, WalletAccountChangedError, walletOperation, type WalletRecorder } from "../lib/wallet.ts";
import { isTradeMethod, syncTradeToServer } from "../lib/portfolio-client.ts";
import { requestWorkerWake } from "../lib/wake.ts";

export async function getJson<T>(url: string, options?: RequestInit): Promise<T> {
  const deadline = AbortSignal.timeout(30_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await fetch(url, { cache: "no-store", ...options, signal });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.error === "string" ? body.error : "Could not load the requested data.");
    }
    return await response.json() as T;
  } catch (error) {
    if (deadline.aborted) throw new Error("This request took too long. Try again.");
    throw error;
  }
}

export function useResource<T>(url: string, interval = 0, cacheKey?: string) {
  const [result, setResult] = useState<{ url: string; data?: T; error?: string }>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!cacheKey || typeof window === "undefined") return;
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey) ?? "null") as { url?: string; data?: T } | null;
      if (cached?.url !== url || cached.data === undefined) return;
      setResult(previous => previous?.url === url && previous.data !== undefined ? previous : { url, data: cached.data });
    } catch { /* A corrupt cache is simply ignored. */ }
  }, [cacheKey, url]);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let running = false;
    async function update() {
      if (running) return;
      running = true;
      try {
        const next = await getJson<T>(url, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setResult({ url, data: next });
          if (cacheKey) {
            try { localStorage.setItem(cacheKey, JSON.stringify({ url, data: next })); } catch { /* Storage can be full or disabled. */ }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) setResult(previous => ({ url, data: previous?.url === url ? previous.data : undefined,
          error: error instanceof Error ? error.message : "Could not load data." }));
      } finally { running = false; }
    }
    void update();
    const timer = interval > 0 ? setInterval(update, interval) : undefined;
    return () => { controller.abort(); clearInterval(timer); };
  }, [cacheKey, url, interval, version]);
  const current = result?.url === url ? result : undefined;
  return { data: current?.data, error: current?.error ?? "", refresh: () => setVersion(value => value + 1) };
}

type Notice = { message: string; error?: boolean; tx?: string };
type WalletArgs = Parameters<typeof walletOperation>[3];
class ReportedWalletError extends Error {}
type Session = {
  config: AppConfig;
  configPending: boolean;
  refreshConfig: () => void;
  owner: string;
  walletMode: "extension" | "passkey";
  walletRestoring: boolean;
  busy: string;
  revision: number;
  account?: VaultAccount;
  accountError: string;
  disconnect: () => void;
  connect: (options?: { redirect?: boolean; quiet?: boolean; throwOnError?: boolean }) => Promise<string | undefined>;
  connectPasskey: (create?: boolean, options?: { redirect?: boolean; quiet?: boolean; throwOnError?: boolean; userName?: string; owner?: string }) => Promise<string | undefined>;
  passkeyAvailable: boolean;
  emailSession: EmailSession | null;
  emailPending: boolean;
  refreshEmailSession: () => Promise<void>;
  isActiveOwner: (address: string) => boolean;
  transact: (method: string, label: string, ...args: WalletArgs) => ReturnType<typeof walletOperation>;
  transactRecorded: (method: string, label: string, args: WalletArgs, record: WalletRecorder) => ReturnType<typeof walletOperation>;
  refreshAccount: () => void;
  publishNotice: (notice: Notice) => void;
  reportError: (error: unknown, fallback: string) => void;
};

const defaults: AppConfig = { vault: "", curator: "", relay: "", rpcUrl: TESTNET_RPC, genlayerExplorer: "" };
const WalletContext = createContext<Session | null>(null);
const walletPreference = "stellar-markets-connected";
const stages = { preparing: "Preparing your request…", approve: "Approve in your wallet", confirming: "Waiting for confirmation…" };

function shouldRouteToMarkets(path: string) {
  if (path === "/") return true;
  if (path !== "/portfolio") return false;
  const query = typeof window === "undefined" ? "" : window.location.search;
  return !/[?&]view=(?:add|withdraw)(?:&|$)/.test(query);
}

export function useSession() {
  const session = useContext(WalletContext);
  if (!session) throw new Error("Wallet provider is missing.");
  return session;
}

export function shortAddress(address: string) {
  return address.slice(0, 6) + "…" + address.slice(-5);
}

export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const navigationRef = useRef<{ url: string; at: number } | undefined>(undefined);
  useEffect(() => {
    const onStart = (event: Event) => {
      const next = (event as CustomEvent<{ url?: string }>).detail?.url ?? "";
      navigationRef.current = { url: next, at: Date.now() };
    };
    window.addEventListener("verdict:navigation-start", onStart);
    return () => window.removeEventListener("verdict:navigation-start", onStart);
  }, []);
  const immersive = path === "/" || path.startsWith("/tg");
  const configResource = useResource<AppConfig>("/api/config");
  const config = configResource.data ?? defaults;
  const [owner, setOwner] = useState("");
  const [walletMode, setWalletMode] = useState<"extension" | "passkey">("extension");
  const [walletRestoring, setWalletRestoring] = useState(false);
  const navigationStarted = useRef(false);
  const [revision, setRevision] = useState(0);
  const [emailSession, setEmailSession] = useState<EmailSession | null>(null);
  const [emailPending, setEmailPending] = useState(true);
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState("");
  const activeWallet = useRef("");
  const operationInProgress = useRef(false);
  const [balance, setBalance] = useState<{ key: string; value?: VaultAccount; error?: string }>();
  const accountKey = config.vault + ":" + owner;
  const walletSnapshot = balance?.key === accountKey ? balance : undefined;
  const publishNotice = useCallback((value: Notice) => setNotice(value), []);
  const reportError = useCallback((error: unknown, fallback: string) => {
    if (!(error instanceof ReportedWalletError)) {
      setNotice({ message: error instanceof Error ? error.message : fallback, error: true });
    }
  }, []);
  const refreshEmailSession = useCallback(async () => {
    setEmailPending(true);
    try {
      const result = await getJson<{ session: EmailSession | null }>("/api/auth/email/session");
      setEmailSession(result.session ?? null);
    } catch {
      setEmailSession(null);
    } finally {
      setEmailPending(false);
    }
  }, []);
  const isActiveOwner = useCallback((address: string) => !!address && activeWallet.current === address, []);

  const setConnected = useCallback((address: string, mode: "extension" | "passkey") => {
    activeWallet.current = address;
    setOwner(address);
    setWalletMode(mode);
    setWalletRestoring(false);
    if (address) sessionStorage.setItem(walletPreference, "yes");
    else sessionStorage.removeItem(walletPreference);
    if (address) rememberWalletMode(mode);
  }, []);

  useEffect(() => {
    if (activeWallet.current || !sessionStorage.getItem(walletPreference)) return;
    if (navigationRef.current && Date.now() - navigationRef.current.at < 15_000) {
      navigationRef.current = undefined;
      navigationStarted.current = true;
      setWalletRestoring(true);
      return;
    }
    const mode = storedWalletMode();
    if (mode === "passkey" && !config.smartAccount?.enabled) return;
    let active = true;
    setWalletRestoring(true);
    const restore = mode === "passkey" ? existingPasskey(config) : existingWallet();
    void restore.then(address => {
      if (active && address && sessionStorage.getItem(walletPreference) && !activeWallet.current) setConnected(address, mode);
    }).catch(() => {}).finally(() => { if (active) setWalletRestoring(false); });
    return () => { active = false; };
  }, [config, setConnected]);

  useEffect(() => {
    void refreshEmailSession();
  }, [refreshEmailSession]);

  useEffect(() => {
    if (!emailSession?.owner || owner || !passkeySupported(config)) return;
    let active = true;
    void existingPasskey(config, false).then(address => {
      if (active && address === emailSession.owner) setConnected(address, "passkey");
    }).catch(() => {});
    return () => { active = false; };
  }, [config, emailSession?.owner, owner, setConnected]);

  useEffect(() => {
    if (owner || !navigationStarted.current || !sessionStorage.getItem(walletPreference)) return;
    const mode = storedWalletMode();
    if (mode === "passkey" && !config.smartAccount?.enabled) return;
    let active = true;
    setWalletRestoring(true);
    const restore = mode === "passkey" ? existingPasskey(config) : existingWallet();
    void restore.then(address => {
      if (active && address && sessionStorage.getItem(walletPreference) && !activeWallet.current) setConnected(address, mode);
    }).catch(() => {}).finally(() => {
      navigationStarted.current = false;
      if (active) setWalletRestoring(false);
    });
    return () => { active = false; };
  }, [config, owner, setConnected]);

  useEffect(() => {
    if (!owner || walletMode !== "extension") return;
    let active = true;
    let checking = false;
    function update(address: string, message: string) {
      if (active && isActiveOwner(owner)) {
        setConnected(address, "extension");
        setNotice({ message, error: true });
      }
    }
    async function refreshWallet() {
      if (checking || !isActiveOwner(owner) || operationInProgress.current) return;
      checking = true;
      try {
        const address = await existingWallet();
        if (address !== owner) update(address, address
          ? "Your wallet account changed. Review your request again." : "Reconnect your wallet to continue.");
      } catch (error) {
        update("", error instanceof Error ? error.message : "Reconnect your wallet to continue.");
      } finally {
        checking = false;
      }
    }
    const timer = setInterval(refreshWallet, 3_000);
    return () => { active = false; clearInterval(timer); };
  }, [isActiveOwner, owner, setConnected, walletMode]);

  useEffect(() => {
    if (!owner || !config.vault) return;
    let active = true;
    let working = false;
    async function refresh() {
      if (working) return;
      working = true;
      try {
        const value = await readVaultAccount(config, owner);
        if (active) setBalance({ key: accountKey, value });
      } catch {
        if (active) setBalance(previous => ({ key: accountKey, value: previous?.key === accountKey ? previous.value : undefined,
          error: "We could not refresh your balance. Try again in a moment." }));
      } finally { working = false; }
    }
    void refresh();
    const timer = setInterval(refresh, 15_000);
    return () => { active = false; clearInterval(timer); };
  }, [accountKey, owner, config, revision]);

  const navigate = useCallback((url: string) => {
    navigationRef.current = { url, at: Date.now() };
    window.dispatchEvent(new CustomEvent("verdict:navigation-start", { detail: { url } }));
    router.push(url);
  }, [router]);

  const connect = useCallback(async (options?: { redirect?: boolean; quiet?: boolean; throwOnError?: boolean }) => {
    if (activeWallet.current && walletMode === "extension") return activeWallet.current;
    if (operationInProgress.current) {
      if (options?.throwOnError) throw new Error("Wait for your current request to finish.");
      return;
    }
    operationInProgress.current = true;
    try {
      if (activeWallet.current) {
        if (walletMode === "passkey") await disconnectPasskey(config).catch(() => {});
        activeWallet.current = "";
        setOwner("");
      }
      setBusy("Connecting your account…");
      const address = await connectWallet();
      setConnected(address, "extension");
      setNotice({ message: "Account connected." });
      if (options?.redirect ?? shouldRouteToMarkets(path)) {
        navigate("/markets");
      }
      return address;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Wallet connection failed.");
      if (!options?.quiet) setNotice({ message: failure.message, error: true });
      if (options?.throwOnError) throw failure;
    } finally {
      setBusy("");
      operationInProgress.current = false;
    }
  }, [config, navigate, path, setConnected, walletMode]);

  const connectPasskey = useCallback(async (create = false, options?: { redirect?: boolean; quiet?: boolean; throwOnError?: boolean; userName?: string; owner?: string }) => {
    const requestedOwner = options?.owner;
    if (activeWallet.current) {
      const sameOwner = requestedOwner ? activeWallet.current === requestedOwner : !create && walletMode === "passkey";
      if (sameOwner) return activeWallet.current;
    }
    if (operationInProgress.current) {
      if (options?.throwOnError) throw new Error("Wait for your current request to finish.");
      return;
    }
    operationInProgress.current = true;
    try {
      if (activeWallet.current) {
        if (walletMode === "passkey") await disconnectPasskey(config).catch(() => {});
        activeWallet.current = "";
        setOwner("");
      }
      setBusy(options?.owner ? "Unlocking your passkey…" : create ? "Creating your passkey account…" : "Connecting your passkey…");
      const nextOwner = options?.owner
        ? await unlockPasskeyForOwner(config, options.owner)
        : create
          ? (await createPasskeyWallet(config, options?.userName ?? "Verdict trader")).owner
          : (await connectPasskeyWallet(config)).owner;
      setConnected(nextOwner, "passkey");
      setNotice({ message: options?.owner ? "Passkey unlocked." : create ? "Passkey account created." : "Passkey account connected." });
      if (options?.redirect ?? shouldRouteToMarkets(path)) {
        navigate("/markets");
      }
      return nextOwner;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Passkey connection failed.");
      if (!options?.quiet) setNotice({ message: failure.message, error: true });
      if (options?.throwOnError) throw failure;
    } finally {
      setBusy("");
      operationInProgress.current = false;
    }
  }, [config, navigate, path, setConnected, walletMode]);

  const disconnect = () => {
    if (operationInProgress.current) return;
    if (walletMode === "passkey") void disconnectPasskey(config).finally(() => setConnected("", "passkey"));
    else setConnected("", "extension");
    if (emailSession) {
      void fetch("/api/auth/email/signout", { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => {});
      setEmailSession(null);
    }
    setNotice(undefined);
  };

  async function runTransaction(method: string, label: string, args: WalletArgs, record?: WalletRecorder) {
    if (operationInProgress.current) throw new ReportedWalletError("Wait for your current request to finish.");
    operationInProgress.current = true;
    setNotice(undefined);
    setBusy(stages.preparing);
    try {
      if (!isActiveOwner(owner)) throw new Error("Connect your account and review your request again.");
      const receipt = await walletOperation(config, owner, method, args, record, status => setBusy(
        walletMode === "passkey" && status === "approve" ? "Approve with your passkey…" : stages[status],
      ));
      if (isTradeMethod(method)) void syncTradeToServer(owner, receipt.txHash);
      setRevision(value => value + 1);
      setNotice({ message: label + " confirmed.", tx: receipt.txHash });
      void requestWorkerWake(method);
      return receipt;
    } catch (error) {
      if (error instanceof WalletAccountChangedError && isActiveOwner(owner)) setConnected(error.address, walletMode);
      const reason = error instanceof Error ? error.message : "";
      const waiting = /^Confirmation is pending\. Check Stellar transaction ([a-f0-9]{64})/.exec(reason);
      if (waiting) {
        setNotice({ message: "We’re still checking your request. Use the same action to check its status.", tx: waiting[1] });
        throw new ReportedWalletError("Confirmation is still pending.", { cause: error });
      }
      const message = /Stellar (rejected|transaction failed|could not prepare)|archived|additional authorization/i.test(reason)
        ? "This request could not go through. Check your balance and try again." : reason || "We could not complete this request.";
      setNotice({ message, error: true });
      throw new ReportedWalletError(message, { cause: error });
    } finally {
      setBusy("");
      operationInProgress.current = false;
    }
  };

  return <WalletContext.Provider value={{
    config, configPending: !configResource.data && !configResource.error, refreshConfig: configResource.refresh,
    owner, walletMode, walletRestoring, busy, revision, account: walletSnapshot?.value, accountError: walletSnapshot?.error ?? "",
    connect, connectPasskey, passkeyAvailable: passkeySupported(config), emailSession, emailPending, refreshEmailSession,
    disconnect, isActiveOwner, publishNotice, reportError, refreshAccount: () => setRevision(value => value + 1), transactRecorded: runTransaction,
    transact: (method, label, ...args) => runTransaction(method, label, args),
  }}>
    {!immersive && <header className="topbar">
      <div className="topbar-inner">
        <Link href="/" className="brand"><span className="brand-icon"><Orbit size={23} /></span><span>Verdict</span></Link>
        <nav aria-label="Main navigation">
          <Link href="/markets" aria-current={path === "/markets" || path.startsWith("/markets/") ? "page" : undefined}>Markets</Link>
          <Link href="/portfolio" aria-current={path === "/portfolio" ? "page" : undefined}>Portfolio</Link>
          <Link href="/positions" aria-current={path === "/positions" ? "page" : undefined}>Positions</Link>
          <Link href="/activity" aria-current={path === "/activity" ? "page" : undefined}>Activity</Link>
          <Link href="/profile" aria-current={path === "/profile" || path === "/settings" ? "page" : undefined}>Profile</Link>
          <Link href="/admin" aria-current={path === "/admin" ? "page" : undefined}>Admin</Link>
        </nav>
        <div className="header-actions">
          <span className="network"><span />Test funds</span>
          {walletRestoring && !owner ? <button className="button header-wallet" disabled><Loader2 size={16} className="spin" /> Restoring account…</button>
          : owner ? <>
            <Link href="/portfolio" className="button header-wallet"><Wallet size={16} />
              {walletSnapshot?.value ? formatUsdc(walletSnapshot.value.balance) + " USDC" : "My account"}</Link>
            <Link href="/portfolio?view=add" className="button primary compact-add"><Plus size={16} /> Add funds</Link>
          </> : emailSession?.owner
            ? <button className="button header-wallet" disabled={!!busy} onClick={() => void connectPasskey(false, { owner: emailSession.owner, redirect: false }).catch(() => {})}>
              <Fingerprint size={16} /> Unlock account</button>
            : <button className="button primary header-wallet" disabled={!!busy} onClick={() => void connect().catch(() => {})}>
              <Wallet size={16} /> {emailSession ? "Finish setup" : "Connect account"}</button>}
        </div>
      </div>
    </header>}
    <main className={immersive ? "shell landing-shell" : "shell"}>{children}</main>
    {!immersive && <footer className="footer">
      <div>Verdict</div>
      <div>Test funds have no cash value.</div>
    </footer>}
    {(notice || busy) && <div role={notice?.error ? "alert" : "status"} className={"toast" + (notice?.error ? " error" : "")}>
      <span>{busy || notice?.message}</span>
      {notice?.tx && <a href={stellarExplorer(notice.tx)} target="_blank" rel="noreferrer">Receipt</a>}
      {!busy && <button aria-label="Dismiss notification" className="icon-button" onClick={() => setNotice(undefined)}><X size={16} /></button>}
    </div>}
  </WalletContext.Provider>;
}
