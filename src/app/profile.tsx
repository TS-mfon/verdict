"use client";

import Link from "next/link";
import { ArrowRight, BadgeCheck, Camera, Check, Copy, ExternalLink, Fingerprint, Link2, Settings, Sparkles, Wallet, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { formatUsdc, parseUsdc } from "../lib/amounts.ts";
import { MARKET_CATEGORIES, marketCategory } from "../lib/categories.ts";
import { readCostBook } from "../lib/position-cost.ts";
import { publicProfile, type PublicProfile } from "../lib/profile.ts";
import { compactUsd, type PublicMarket } from "../lib/public.ts";
import { i128, readOperatorGrant, stellarAddress, u64, type OperatorGrant } from "../lib/stellar.ts";
import { useWatchlist } from "../lib/watchlist.ts";
import { PositionsPreview } from "./positions.tsx";
import { getJson, shortAddress, useResource, useSession } from "./shell.tsx";

function initials(profile: PublicProfile | undefined) {
  const source = profile?.displayName || profile?.username || "V";
  return source.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join("") || "V";
}

function ProfileAvatar({ profile, size = "large" }: { profile?: PublicProfile; size?: "large" | "small" }) {
  return profile?.avatar
    ? <img className={"profile-avatar " + size} src={profile.avatar} alt="" />
    : <span className={"profile-avatar fallback " + size} aria-hidden="true">{initials(profile)}</span>;
}

function useProfile(owner: string) {
  return useResource<{ profile: PublicProfile }>(owner ? "/api/profile?owner=" + encodeURIComponent(owner) : "", 30_000);
}

function suggestedMarkets(markets: PublicMarket[], held: Set<string>, watched: Set<string>, preferred: Set<string>) {
  const now = Math.floor(Date.now() / 1_000);
  return markets.filter(market => !market.outcome && market.closesAt > now && !held.has(market.id) && !watched.has(market.id))
    .map(market => {
      const category = market.metadata?.category ?? marketCategory(market.metadata?.category).slug;
      const volume = Number(market.metadata?.volume24hr ?? market.metadata?.volume ?? 0);
      const score = (preferred.has(category) ? 3 : 0) + (watched.has(market.id) ? 2 : 0) + Math.log10(Math.max(1, volume))
        + (market.closesAt - now < 7 * 86_400 ? 1 : 0);
      return { market, score };
    }).sort((a, b) => b.score - a.score).slice(0, 3).map(row => row.market);
}

export function ProfilePage() {
  const { owner, connect, walletMode } = useSession();
  const { data, error } = useProfile(owner);
  const { data: markets } = useResource<PublicMarket[]>("/api/markets", 30_000, "verdict:market-catalog");
  const { watching, toggle } = useWatchlist();
  const [costs, setCosts] = useState<Record<string, unknown>>({});
  useEffect(() => { setCosts(owner ? readCostBook(owner) : {}); }, [owner]);
  const profile = data?.profile;
  const held = new Set(Object.keys(costs));
  const preferred = new Set<string>();
  for (const market of markets ?? []) {
    if (held.has(market.id) || watching.has(market.id)) preferred.add(market.metadata?.category ?? marketCategory(market.metadata?.category).slug);
  }
  const suggestions = suggestedMarkets(markets ?? [], held, watching, preferred);
  const categories = new Set((markets ?? []).map(market => market.metadata?.category ?? "other"));

  if (!owner) return <>
    <div className="page-heading"><div><span className="eyebrow">YOUR VERDICT</span><h1>Profile</h1>
      <p>A public trader profile with your positions, suggestions, and settlement history.</p></div></div>
    <section className="empty-state premium-empty"><Fingerprint size={30} /><h2>Make your book yours</h2>
      <p>Connect an account to set a username, display name, profile picture, and Telegram link.</p>
      <button className="button primary" onClick={() => void connect()}><Wallet size={16} /> Connect account</button></section>
  </>;

  return <>
    <section className="profile-hero glossy">
      <div className="profile-hero-main"><ProfileAvatar profile={profile} />
        <div className="profile-identity"><span className="eyebrow">PUBLIC PROFILE</span>
          <h1>{profile?.displayName || (profile?.username ? "@" + profile.username : shortAddress(owner))}</h1>
          <p>{profile?.username ? "@" + profile.username + " · " : ""}{walletMode === "passkey" ? "Passkey smart account" : "Stellar account"} <code>{shortAddress(owner)}</code></p>
          {profile?.bio && <p className="profile-bio">{profile.bio}</p>}
          <div className="profile-tags">{profile?.linked && <span><Check size={12} /> Telegram linked</span>}
            {walletMode === "passkey" && <span><Fingerprint size={12} /> Passkey</span>}
            <span><BadgeCheck size={12} /> Testnet trader</span></div>
        </div>
      </div>
      <div className="profile-hero-actions"><Link className="button primary" href="/settings"><Settings size={15} /> Edit profile</Link>
        <Link className="button" href="/positions">Positions <ArrowRight size={15} /></Link></div>
    </section>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="profile-layout">
      <div className="profile-main">
        <PositionsPreview />
        <section className="panel suggested-panel glossy">
          <div className="section-head"><div><span className="eyebrow">PICKED FOR YOU</span><h2>Markets to enter</h2></div>
            <span className="subtle">Based on your categories and watchlist</span></div>
          {!suggestions.length && <p className="subtle">You are already watching or holding the best matches. Browse the board for more.</p>}
          <div className="suggested-grid">{suggestions.map(market => {
            const yes = Number(market.metadata?.yesPrice);
            return <article className="suggested-card" key={market.id}>
              <div className="suggested-top">{market.metadata?.image ? <img src={market.metadata.image} alt="" loading="lazy" /> : <span className="suggested-fallback"><Sparkles size={16} /></span>}
                <span className="category-badge">{marketCategory(market.metadata?.category).label}</span></div>
              <h3><Link href={"/markets/" + market.id}>{market.terms.question}</Link></h3>
              <div className="suggested-meta"><span>{Number.isFinite(yes) ? Math.round(yes * 100) + "¢ Yes" : "Live odds"}</span>
                <span>{compactUsd(market.metadata?.volume24hr) ?? "New"} 24h</span></div>
              <div className="suggested-actions"><Link className="button compact" href={"/markets/" + market.id + "?side=yes#order"}>Yes</Link>
                <Link className="button compact" href={"/markets/" + market.id + "?side=no#order"}>No</Link>
                <button className="icon-link" aria-label={(watching.has(market.id) ? "Stop watching " : "Watch ") + market.terms.question}
                  onClick={() => toggle(market.id)}>☆</button></div>
            </article>;
          })}</div>
        </section>
      </div>
      <aside className="profile-side">
        <section className="panel glossy">
          <span className="eyebrow">PROFILE SIGNALS</span><h2>Trader snapshot</h2>
          <dl className="profile-stats">
            <div><dt>Tracked positions</dt><dd>{Object.keys(costs).length}</dd></div>
            <div><dt>Watching</dt><dd>{watching.size}</dd></div>
            <div><dt>Categories</dt><dd>{preferred.size}</dd></div>
            <div><dt>Telegram</dt><dd>{profile?.linked ? "Linked" : "Not linked"}</dd></div>
          </dl>
          <Link className="text-link" href="/settings">Manage profile and links <ArrowRight size={14} /></Link>
        </section>
        <section className="panel glossy">
          <span className="eyebrow">DISCOVER</span><h2>Explore categories</h2>
          <div className="category-list">{MARKET_CATEGORIES.filter(category => categories.has(category.slug)).map(category =>
            <Link key={category.slug} href={"/markets?category=" + category.slug}>{category.label}<ArrowRight size={13} /></Link>)}</div>
        </section>
      </aside>
    </div>
  </>;
}

async function resizeAvatar(file: File) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Choose a PNG, JPEG, or WebP image.");
  if (file.size > 8_000_000) throw new Error("Choose an image under 8 MB.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 320 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Your browser could not prepare this image.");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.82, 0.7, 0.58, 0.45]) {
    const data = canvas.toDataURL("image/webp", quality);
    const base64 = data.split(",")[1] ?? "";
    const bytes = Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
    if (bytes <= 1_000_000) return data;
  }
  throw new Error("That image is too large. Choose a simpler picture under 1 MB.");
}

export function SettingsPage() {
  const { owner, connect, walletMode, config, revision, busy, transact, publishNotice, reportError } = useSession();
  const { data, error, refresh } = useProfile(owner);
  const profile = data?.profile;
  const profileLoading = !!owner && !data && !error;
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [bio, setBio] = useState("");
  const [avatar, setAvatar] = useState("");
  const [saving, setSaving] = useState(false);
  const [linking, setLinking] = useState(false);
  const [link, setLink] = useState<{ url: string; code: string; expires: number }>();
  const [copied, setCopied] = useState(false);
  const [grant, setGrant] = useState<OperatorGrant | null>();
  const [grantLoading, setGrantLoading] = useState(false);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantReload, setGrantReload] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const hydratedFor = useRef("");

  useEffect(() => {
    if (!owner || !config.vault) { setGrant(null); return; }
    let active = true;
    setGrantLoading(true);
    readOperatorGrant(config, owner)
      .then(value => { if (active) setGrant(value); })
      .catch(() => { if (active) setGrant(null); })
      .finally(() => { if (active) setGrantLoading(false); });
    return () => { active = false; };
  }, [owner, config.vault, revision, grantReload]);

  useEffect(() => {
    if (!profile) return;
    if (hydratedFor.current === owner) return;
    hydratedFor.current = owner;
    setUsername(profile.username ?? "");
    setDisplayName(profile.displayName ?? "");
    setBio(profile.bio ?? "");
    setAvatar(profile.avatar ?? "");
  }, [owner, profile]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!owner || saving) return;
    setSaving(true);
    try {
      const result = await getJson<{ profile: PublicProfile }>("/api/profile", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, username: username || null, displayName: displayName || null, bio: bio || null, avatar: avatar || null }),
      });
      publishNotice({ message: "Profile saved." });
      setUsername(result.profile.username ?? "");
      setDisplayName(result.profile.displayName ?? "");
      setBio(result.profile.bio ?? "");
      setAvatar(result.profile.avatar ?? "");
      refresh();
    } catch (error) { reportError(error, "Could not save your profile."); }
    finally { setSaving(false); }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const data = await resizeAvatar(file);
      setAvatar(data);
      publishNotice({ message: "Profile picture ready to save." });
    } catch (error) { reportError(error, "Could not use that image."); }
    finally { if (fileInput.current) fileInput.current.value = ""; }
  }

  async function startLink() {
    if (!owner || linking) return;
    setLinking(true);
    try {
      const result = await getJson<{ url: string; code: string; expires: number }>("/api/profile/link", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner }),
      });
      setLink(result);
      publishNotice({ message: "Link ready. Open Telegram and tap Start to finish linking." });
    } catch (error) { reportError(error, "Could not start Telegram linking."); }
    finally { setLinking(false); }
  }

  async function unlink() {
    if (!owner) return;
    try {
      await getJson<{ ok: boolean }>("/api/profile/link?owner=" + encodeURIComponent(owner), { method: "DELETE" });
      refresh();
      publishNotice({ message: "Telegram unlinked." });
    } catch (error) { reportError(error, "Could not unlink Telegram."); }
  }

  async function copyLink() {
    if (!link) return;
    try { await navigator.clipboard.writeText(link.url); setCopied(true); window.setTimeout(() => setCopied(false), 2_000); }
    catch { window.prompt("Open this Telegram link", link.url); }
  }

  async function enableOperator() {
    if (!owner || !config.operator || grantBusy) return;
    setGrantBusy(true);
    try {
      const expiresAt = Math.floor(Date.now() / 1_000) + 30 * 86_400;
      await transact(
        "set_operator",
        "Telegram trading enabled",
        stellarAddress(owner),
        stellarAddress(config.operator),
        i128(parseUsdc("25")),
        i128(parseUsdc("100")),
        u64(expiresAt),
      );
      setGrantReload(value => value + 1);
    } catch { /* The session reports the wallet error. */ }
    finally { setGrantBusy(false); }
  }

  async function revokeOperator() {
    if (!owner || grantBusy) return;
    setGrantBusy(true);
    try {
      await transact("revoke_operator", "Telegram trading revoked", stellarAddress(owner));
      setGrantReload(value => value + 1);
    } catch { /* The session reports the wallet error. */ }
    finally { setGrantBusy(false); }
  }

  const grantActive = !!grant && grant.operator === config.operator && grant.expiresAt > Date.now() / 1_000;

  if (!owner) return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT</span><h1>Settings</h1><p>Your profile, Telegram connection, and account details.</p></div></div>
    <section className="empty-state"><Settings size={28} /><h2>Connect to manage settings</h2>
      <button className="button primary" onClick={() => void connect()}><Wallet size={16} /> Connect account</button></section>
  </>;

  return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT · {walletMode === "passkey" ? "PASSKEY" : "STELLAR"}</span><h1>Settings</h1>
      <p>Shape how you appear on Verdict and connect Telegram to trade and check positions from chat.</p></div>
      <Link className="button" href="/profile">View public profile <ArrowRight size={15} /></Link></div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <form className="settings-layout" onSubmit={save} aria-busy={profileLoading}>
      <section className="panel glossy settings-profile">
        <div className="section-head"><div><span className="eyebrow">PROFILE</span><h2>Public identity</h2></div><span className="subtle">Visible on your profile</span></div>
        <div className="avatar-editor">
          <ProfileAvatar profile={{ owner, avatar, displayName, username, linked: !!profile?.linked }} />
          <div><strong>Profile picture</strong><p className="subtle">PNG, JPEG, or WebP. We resize it in your browser; the upload must stay under 1 MB.</p>
            <div className="avatar-actions"><button type="button" className="button compact" onClick={() => fileInput.current?.click()}><Camera size={14} /> Choose picture</button>
              {avatar && <button type="button" className="text-link plain-button" onClick={() => setAvatar("")}><X size={13} /> Remove</button>}</div>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={event => void upload(event)} /></div>
        </div>
        <div className="form-columns settings-fields">
          <label>Username<input value={username} maxLength={24} placeholder="yourname" autoComplete="username" disabled={saving || profileLoading}
            onChange={event => setUsername(event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""))} />
            <small className="field-hint">3–24 characters. Letters, numbers, underscores.</small></label>
          <label>Display name<input value={displayName} maxLength={40} placeholder="How your name appears" autoComplete="name" disabled={saving || profileLoading}
            onChange={event => setDisplayName(event.target.value)} /></label>
          <label className="wide">Bio<textarea value={bio} maxLength={160} rows={3} placeholder="A short note about how you trade" disabled={saving || profileLoading}
            onChange={event => setBio(event.target.value)} /><small className="field-hint">{bio.length}/160</small></label>
        </div>
        <div className="settings-actions"><button className="button primary" disabled={saving || profileLoading}>{profileLoading ? "Loading profile…" : saving ? "Saving…" : "Save profile"}</button>
          {(profile?.username || profile?.displayName) && <span className="subtle">Signed in as <code>{shortAddress(owner)}</code></span>}</div>
      </section>
      <aside className="settings-side">
        <section className="panel glossy telegram-card">
          <span className="eyebrow">TELEGRAM</span><h2>{profile?.linked ? "Connected" : "Link your chat"}</h2>
          <p>{profile?.linked
            ? <>This chat can browse markets, trade, collect payouts, and check positions{profile.telegramUsername ? ` as @${profile.telegramUsername}` : ""}.</>
            : "Link once, then browse markets, trade, check positions, and get settlement alerts without opening the site."}</p>
          {profile?.linked ? <div className="linked-chat"><Check size={16} /><span>@{profile.telegramUsername ?? "private chat"}</span>
            <button type="button" className="text-link plain-button" onClick={() => void unlink()}>Unlink</button></div>
            : <button type="button" className="button primary full" disabled={linking} onClick={() => void startLink()}><Link2 size={15} /> {linking ? "Preparing link…" : "Link Telegram"}</button>}
          {link && <div className="telegram-link-ready"><label>One-time link<input readOnly value={link.url} onFocus={event => event.target.select()} /></label>
            <button type="button" className="button compact" onClick={() => void copyLink()}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copied" : "Copy link"}</button>
            <a className="button compact" href={link.url} target="_blank" rel="noreferrer"><ExternalLink size={14} /> Open Telegram</a></div>}
          <small className="subtle">Codes expire in 15 minutes. Verdict never asks for a seed phrase.</small>
        </section>
        <section className="panel glossy telegram-card operator-card">
          <span className="eyebrow">TELEGRAM TRADING</span><h2>{grantLoading ? "Checking access…" : grantActive ? "Trading enabled" : grant ? "Access inactive" : "Delegate trading"}</h2>
          <p>Let Verdict’s operator place trades for this account from your linked private chat. You keep full custody: every withdrawal still requires your passkey or wallet approval.</p>
          {config.operator ? <dl className="settings-details">
            <div><dt>Operator</dt><dd><code>{shortAddress(config.operator)}</code></dd></div>
            <div><dt>Per trade</dt><dd>{grant ? formatUsdc(grant.perTradeLimit) : "25"} USDC</dd></div>
            <div><dt>Daily limit</dt><dd>{grant ? formatUsdc(grant.dailyLimit) : "100"} USDC</dd></div>
            <div><dt>Used today</dt><dd>{grant ? formatUsdc(grant.spent) : "0"} USDC</dd></div>
            <div><dt>Expires</dt><dd>{grant ? new Date(grant.expiresAt * 1_000).toLocaleDateString() : "30 days"}</dd></div>
            <div><dt>Status</dt><dd>{grantLoading ? "Checking" : grantActive ? "Active" : grant ? "Expired or replaced" : "Off"}</dd></div>
          </dl> : <p className="inline-error">Telegram trading is unavailable because the operator address is not configured.</p>}
          {!grantActive && config.operator && <button type="button" className="button primary full" disabled={!!busy || grantBusy || grantLoading} onClick={() => void enableOperator()}>
            <Fingerprint size={15} /> {grantBusy ? "Approve in your wallet…" : "Enable Telegram trading"}</button>}
          {grant && <button type="button" className="button full operator-revoke" disabled={!!busy || grantBusy} onClick={() => void revokeOperator()}>
            {grantBusy ? "Updating access…" : "Revoke Telegram trading"}</button>}
          <small className="subtle">Approved limits: 25 USDC per trade, 100 USDC per day, 30-day expiry. The operator cannot withdraw, change signers, or settle markets.</small>
        </section>
        <section className="panel glossy">
          <span className="eyebrow">ACCOUNT</span><h2>Wallet</h2>
          <dl className="settings-details"><div><dt>Mode</dt><dd>{walletMode === "passkey" ? "Passkey smart account" : "Stellar wallet"}</dd></div>
            <div><dt>Address</dt><dd><code>{shortAddress(owner)}</code></dd></div>
            <div><dt>Network</dt><dd>Stellar testnet</dd></div></dl>
          <Link className="text-link" href="/portfolio">Manage funds <ArrowRight size={14} /></Link>
        </section>
      </aside>
    </form>
  </>;
}
