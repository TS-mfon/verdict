"use client";

import Link from "next/link";
import { ArrowUpRight, Download, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { useEffect, useState, type FormEvent } from "react";
import { parseUsdc } from "../../lib/amounts.ts";
import type { PolymarketListing, PolymarketVersion } from "../../lib/imports.ts";
import { displayTime, type PublicMarket } from "../../lib/public.ts";
import { assertTestnet, bytes32, i128, newStellarRpc, requireStellarReceiptHash, signedWindowEnded, submitStellar, toHex, u64, variant, type MarketKind } from "../../lib/stellar.ts";
import { hashTerms, parseTerms, type MarketTerms, type SourceKind } from "../../lib/terms.ts";
import type { SignedWalletOperation } from "../../lib/wallet.ts";
import { getJson, useResource, useSession } from "../shell.tsx";

type Draft = { question: string; url: string; eventId: string; rules: string; voidRule: string; closes: string; resolves: string; deadline: string };
const blank: Draft = { question: "", url: "", eventId: "", rules: "", voidRule: "", closes: "", resolves: "", deadline: "" };
const dateInput = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16);
const parseTime = (input: string) => Math.floor(Date.parse(input + "Z") / 1000);

function importedDraft(terms: MarketTerms): Draft {
  return {
    question: terms.question, url: terms.source_url, eventId: terms.source_event_id,
    rules: terms.resolution_rule, voidRule: terms.void_rule,
    closes: dateInput(terms.closes_at), resolves: dateInput(terms.resolves_at), deadline: dateInput(terms.resolve_by),
  };
}

type PublishJob = SignedWalletOperation & { terms: MarketTerms };

export default function Admin() {
  const { config, configPending, refreshConfig, owner, busy, transactRecorded, connect, publishNotice } = useSession();
  const marketsResource = useResource<PublicMarket[]>("/api/markets", 15_000, "verdict:market-catalog");
  const [source, setSource] = useState<SourceKind>("official");
  const [identifier, setIdentifier] = useState("");
  const [protocol, setProtocol] = useState<PolymarketVersion>("v2");
  const [listings, setListings] = useState<PolymarketListing[]>();
  const [draft, setDraft] = useState<Draft>(blank);
  const [snapshot, setSnapshot] = useState<MarketTerms>();
  const [kind, setKind] = useState<MarketKind>("Pooled");
  const [seed, setSeed] = useState("25");
  const [fetching, setFetching] = useState(false);
  const [pending, setPending] = useState<PublishJob>();
  const [relayPending, setRelayPending] = useState<Pick<PublishJob, "txHash" | "terms">>();
  const [created, setCreated] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [waking, setWaking] = useState(false);
  const official = source === "official";
  const storageKey = "stellar-market-pending:" + config.vault + ":" + owner;
  const markets = marketsResource.data ?? [];
  const openMarkets = markets.filter(market => !market.outcome && Date.now() < market.closesAt * 1_000).length;
  const reviewingMarkets = markets.filter(market => !market.outcome && Date.now() >= market.closesAt * 1_000).length;
  const settledMarkets = markets.filter(market => !!market.outcome).length;
  const marketIssues = markets.filter(market => market.state === "UNDETERMINED" || !!market.error).length;

  useEffect(() => {
    try { setPending(JSON.parse(localStorage.getItem(storageKey) ?? "null") ?? undefined); }
    catch { setPending(undefined); }
  }, [storageKey]);

  async function loadSource() {
    try {
      setFetching(true);
      const terms = await getJson<MarketTerms>("/api/imports?source=" + source + "&id=" + encodeURIComponent(identifier.trim()));
      setSnapshot(terms);
      setDraft(importedDraft(terms));
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Market import failed." });
    } finally { setFetching(false); }
  }

  async function browsePolymarket() {
    try {
      setFetching(true);
      setListings(await getJson<PolymarketListing[]>("/api/imports?source=polymarket&version=" + protocol));
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Could not load Polymarket events." });
    } finally { setFetching(false); }
  }

  async function syncMarkets() {
    if (syncing || !owner || owner !== config.curator) return;
    setSyncing(true);
    try {
      const result = await getJson<{ queued: boolean; scheduled?: boolean; reason?: string }>("/api/market-sync", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, limit: 12, force: true }),
      });
      publishNotice({ message: result.queued
        ? "Polymarket sync queued. New markets will appear after the worker finishes."
        : "The hourly sync is already scheduled. Markets will refresh shortly." });
      marketsResource.refresh();
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Could not start the market sync." });
    } finally { setSyncing(false); }
  }

  async function wakeSettlement() {
    if (waking || !owner || owner !== config.curator) return;
    setWaking(true);
    try {
      const result = await getJson<{ queued: boolean; scheduled?: boolean }>("/api/wake", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "admin-settlement-run" }),
      });
      publishNotice({ message: result.queued
        ? "Settlement worker woken. Finalized reviews will settle on Stellar."
        : "The worker is already scheduled. Reviews will settle on the next pass." });
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Could not wake the settlement worker." });
    } finally { setWaking(false); }
  }

  function chooseIdentifier(value: string) {
    setIdentifier(value);
    setSnapshot(undefined);
    setDraft(blank);
  }

  function clearPending() {
    localStorage.removeItem(storageKey);
    setPending(undefined);
  }

  async function publish(job: Pick<PublishJob, "txHash" | "terms">) {
    const result = await getJson<{ id: string; relayed?: boolean }>("/api/markets", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ txHash: job.txHash, terms: job.terms }),
    });
    clearPending();
    setCreated(result.id);
    if (result.relayed === false) {
      setRelayPending(job);
      publishNotice({ error: true, message: "The market is published, but the settlement worker did not receive its terms. Retry the relay after checking GitHub configuration.", tx: job.txHash });
    } else {
      setRelayPending(undefined);
      publishNotice({ message: "The market is published.", tx: job.txHash });
    }
  }

  async function retryRelay() {
    if (!relayPending) return;
    try {
      const result = await getJson<{ id: string; relayed?: boolean }>("/api/markets", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ txHash: relayPending.txHash, terms: relayPending.terms }),
      });
      setCreated(result.id);
      if (result.relayed === false) throw new Error("The settlement worker still has not received the terms.");
      setRelayPending(undefined);
      publishNotice({ message: "The settlement worker received the market terms.", tx: relayPending.txHash });
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Could not relay the market terms." });
    }
  }

  async function stageTerms(job: PublishJob) {
    if (!job.envelope) return;
    const result = await getJson<{ staged: boolean; relayed: boolean }>("/api/markets", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: job.txHash, terms: job.terms, staged: true }),
    });
    if (!result.relayed) throw new Error("Terms are saved locally but could not be relayed to the settlement worker. Check GITHUB_REPOSITORY and GITHUB_DISPATCH_TOKEN, then resume.");
  }

  async function resume(job: PublishJob) {
    setRecovering(true);
    try {
      const client = newStellarRpc(config.rpcUrl);
      await assertTestnet(client);
      const receipt = await client.getTransaction(job.txHash);
      if (receipt.status !== "NOT_FOUND") requireStellarReceiptHash(receipt, job.txHash);
      if (receipt.status === "FAILED" || (receipt.status === "NOT_FOUND" && signedWindowEnded(receipt, job.expiresAt))) {
        clearPending();
        publishNotice({ message: "Stellar could not create this market. Sign a new submission to try again." });
        return;
      }
      if (receipt.status === "NOT_FOUND") {
        if (!job.envelope) {
          publishNotice({ message: "This signed transaction is still pending. Check again shortly." });
          return;
        }
        const envelope = TransactionBuilder.fromXDR(job.envelope, Networks.TESTNET);
        if (!(envelope instanceof Transaction) || envelope.source !== owner || toHex(envelope.hash()) !== job.txHash) {
          throw new Error("Stored transaction does not match this curator wallet.");
        }
        await stageTerms(job);
        await submitStellar(client, envelope);
      }
      await publish(job);
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Could not resume market creation." });
    } finally { setRecovering(false); }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!official && !snapshot) return;
    try {
      const terms = parseTerms({
        version: 1,
        question: draft.question,
        source_kind: source,
        source_url: draft.url,
        source_event_id: draft.eventId,
        resolution_rule: draft.rules,
        void_rule: draft.voidRule,
        closes_at: snapshot?.closes_at ?? parseTime(draft.closes),
        resolves_at: snapshot?.resolves_at ?? parseTime(draft.resolves),
        resolve_by: snapshot?.resolve_by ?? parseTime(draft.deadline),
      });
      if (terms.closes_at <= Math.floor(Date.now() / 1000)) throw new Error("The betting cutoff must be in the future.");
      const hash = await hashTerms(terms);
      const receipt = await transactRecorded("create_market", "Market creation", [
        bytes32(hash), u64(terms.closes_at), u64(terms.resolves_at), u64(terms.resolve_by),
        variant(kind), i128(kind === "Amm" ? parseUsdc(seed) : 0n),
      ], async signed => {
        const job = { ...signed, terms };
        localStorage.setItem(storageKey, JSON.stringify(job));
        setPending(job);
        await stageTerms(job);
      });
      await publish({ txHash: receipt.txHash, terms });
    } catch (error) {
      publishNotice({ error: true, message: error instanceof Error ? error.message : "Market creation failed." });
    }
  }

  function field(key: keyof Draft) {
    return {
      value: draft[key],
      readOnly: !official,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setDraft(previous => ({ ...previous, [key]: event.target.value })),
    };
  }

  return <>
    <div className="page-heading admin-heading"><div><span className="eyebrow">OPERATIONS CONSOLE</span><h1>Market administration</h1>
      <p>Monitor every market, refresh the Polymarket catalog, and publish curator-approved questions.</p></div>
      {owner === config.curator && <div className="admin-actions">
        <button className="button" disabled={waking} onClick={() => void wakeSettlement()}>
          <Play size={15} />{waking ? "Waking…" : "Run settlement"}</button>
        <button className="button admin-sync" disabled={syncing} onClick={() => void syncMarkets()}>
          <RefreshCw size={16} className={syncing ? "spin" : ""} />{syncing ? "Queuing sync…" : "Sync Polymarket now"}</button>
      </div>}</div>

    <section className="admin-metrics" aria-label="Market administration summary">
      <article><span>Live catalog</span><strong>{markets.length}</strong><small>published markets</small></article>
      <article><span>Open</span><strong>{openMarkets}</strong><small>accepting trades</small></article>
      <article><span>Reviewing</span><strong>{reviewingMarkets}</strong><small>awaiting verdict</small></article>
      <article><span>Settled</span><strong>{settledMarkets}</strong><small>paid or refundable</small></article>
      <article className={marketIssues ? "warn" : ""}><span>Needs attention</span><strong>{marketIssues}</strong><small>terminal or errored</small></article>
    </section>

    {reviewingMarkets > 0 && <section className="panel admin-review-queue">
      <div className="admin-section-head"><div><h2>Review queue</h2>
        <p>Trading has closed. GenLayer reads the published source and the relayer writes the final verdict to Stellar.</p></div>
        <span className="admin-queue-count">{reviewingMarkets} awaiting verdict</span></div>
      <div className="admin-review-grid">{markets.filter(market => !market.outcome && Date.now() >= market.closesAt * 1_000).slice(0, 6).map(market =>
        <Link href={"/markets/" + market.id} key={market.id} className="admin-review-card">
          <span className="eyebrow">{market.terms.source_kind} · #{market.id}</span>
          <strong>{market.terms.question}</strong>
          <small>Review opened {displayTime(market.closesAt)}</small>
          <span>Open rulebook <ArrowUpRight size={14} /></span>
        </Link>)}</div>
    </section>}

    <section className="panel admin-market-list">
      <div className="admin-section-head"><div><h2>Market operations</h2><p>Source freshness, review state, and quick links to each market.</p></div>
        <button className="text-link plain-button" onClick={marketsResource.refresh}>Refresh view</button></div>
      {marketsResource.error && <p className="inline-error" role="alert">{marketsResource.error}</p>}
      {!marketsResource.data && !marketsResource.error && <p className="subtle" role="status">Loading markets…</p>}
      {!!marketsResource.data && markets.length === 0 && <p className="subtle">No markets yet. Run the curator sync or publish a market below.</p>}
      {!!markets.length && <div className="admin-market-rows">{markets.slice(0, 18).map(market => <Link href={"/markets/" + market.id} key={market.id} className="admin-market-row">
        <span className={"admin-state " + (market.outcome ? "settled" : Date.now() >= market.closesAt * 1_000 ? "review" : "open")} />
        <div><strong>{market.terms.question}</strong><small>#{market.id} · {market.terms.source_kind} · closes {displayTime(market.closesAt)}</small></div>
        <span className="admin-row-meta">{market.metadata?.sourceId ? "source " + market.metadata.sourceId : market.kind}</span>
        <span className="admin-row-state">{market.outcome ?? (Date.now() >= market.closesAt * 1_000 ? "Review" : "Open")}</span>
        <ArrowUpRight size={16} />
      </Link>)}</div>}
    </section>

    <div className="admin-section-title"><ShieldCheck size={18} /><div><h2>Curator controls</h2><p>Only the configured Stellar curator can publish on-chain markets.</p></div></div>
    {configPending && <section className="empty-state" aria-live="polite"><h2>Checking curator access</h2>
      <p>Reading the Stellar deployment configuration.</p></section>}
    {!configPending && !config.curator && <section className="empty-state"><h2>Curator configuration unavailable</h2>
      <p>The app could not read the configured curator wallet. Try loading it again.</p>
      <button className="button" onClick={refreshConfig}>Try again</button></section>}
    {!configPending && !!config.curator && (!owner || owner !== config.curator) && <section className="empty-state"><h2>Curator wallet required</h2>
      <p>Connect the Stellar Testnet account configured to create markets.</p>
      <button className="button primary" onClick={() => void connect()}>Connect curator wallet</button></section>}
    {!configPending && !!config.curator && !!owner && owner === config.curator && <form className="panel admin-form" onSubmit={event => void create(event)}>
      <h2>Market details</h2>
      <label>Evidence source<select value={source} disabled={fetching} onChange={event => {
        setSource(event.target.value as SourceKind); chooseIdentifier(""); setCreated(""); setListings(undefined);
      }}><option value="official">Official source</option><option value="polymarket">Polymarket</option><option value="kalshi">Kalshi</option></select></label>
      {source === "polymarket" && <>
        <div className="import-row"><label>Polymarket protocol<select value={protocol} disabled={fetching} onChange={event => {
          setProtocol(event.target.value as PolymarketVersion); setListings(undefined); chooseIdentifier("");
        }}><option value="v2">Protocol V2</option><option value="v1">CTF (V1)</option></select></label>
          <button type="button" className="button" disabled={fetching} onClick={() => void browsePolymarket()}>Browse markets</button></div>
        {listings?.length === 0 && <p className="subtle">This page has no open YES/NO markets. Enter a market ID to import a specific listing.</p>}
        {!!listings?.length && <label>Listed markets<select disabled={fetching} value={listings.some(listing => listing.id === identifier) ? identifier : ""}
          onChange={event => chooseIdentifier(event.target.value)}>
          <option value="">Choose a market</option>
          {listings.map(listing => <option key={listing.id} value={listing.id}>{listing.question}</option>)}
        </select></label>}
      </>}
      {!official && <div className="import-row"><label>{source === "polymarket" ? "Polymarket market ID" : "Kalshi ticker"}
        <input value={identifier} disabled={fetching} onChange={event => chooseIdentifier(event.target.value)} /></label>
        <button type="button" className="button" disabled={!identifier.trim() || fetching} onClick={() => void loadSource()}><Download size={16} />{fetching ? "Importing…" : "Import listing"}</button></div>}
      {(official || snapshot) && <>
        <label>Question<input required maxLength={300} {...field("question")} /></label>
        <div className="form-columns"><label>Evidence URL<input type="url" required {...field("url")} /></label><label>Event ID<input required {...field("eventId")} /></label></div>
        <label>Resolution rule<textarea rows={4} required {...field("rules")} /></label>
        <label>Void rule<textarea rows={3} required {...field("voidRule")} /></label>
        {official ? <div className="form-columns times">
          <label>Betting cutoff (UTC)<input type="datetime-local" required {...field("closes")} /></label>
          <label>Review starts (UTC)<input type="datetime-local" required {...field("resolves")} /></label>
          <label>Refund deadline (UTC)<input type="datetime-local" required {...field("deadline")} /></label>
        </div> : snapshot && <dl className="rules-dates"><div><dt>Betting cutoff</dt><dd>{displayTime(snapshot.closes_at)}</dd></div>
          <div><dt>Review starts</dt><dd>{displayTime(snapshot.resolves_at)}</dd></div><div><dt>Refund deadline</dt><dd>{displayTime(snapshot.resolve_by)}</dd></div></dl>}
        <label>Market type<select value={kind} onChange={event => setKind(event.target.value as MarketKind)}>
          <option value="Pooled">Pooled YES/NO stakes</option><option value="Amm">Tradable YES/NO shares</option></select></label>
        {kind === "Amm" && <label>Curator seed in USDC<input inputMode="decimal" value={seed} onChange={event => setSeed(event.target.value)} required /></label>}
        {!official && <p className="subtle">The imported result is evidence for this local Stellar market.</p>}
        <button className="button primary" disabled={!!busy || !!pending}>Create market</button>
      </>}
      {pending && <button type="button" className="button" disabled={recovering || !!busy}
        onClick={() => void resume(pending)}>{recovering ? "Checking Stellar…" : "Resume market creation"}</button>}
      {created && <Link className="text-link" href={"/markets/" + created}>View created market <ArrowUpRight size={15} /></Link>}
      {relayPending && <button type="button" className="button" disabled={!!busy || recovering}
        onClick={() => void retryRelay()}>Retry worker relay</button>}
    </form>}
  </>;
}
