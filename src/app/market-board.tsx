"use client";

import Link from "next/link";
import { Activity, ArrowUpRight, Clock3, Layers3, RefreshCw, Search, SlidersHorizontal, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { MARKET_CATEGORIES, marketCategory } from "../lib/categories.ts";
import { compactUsd, displayTime, priceCents, sourceLabel, timeUntil, type PublicMarket } from "../lib/public.ts";
import { readMarket } from "../lib/stellar.ts";
import { meaningfulMarketFigures, selectMarkets, type MarketFilter } from "../lib/trading.ts";
import { useWatchlist } from "../lib/watchlist.ts";
import { requestWorkerWake } from "../lib/wake.ts";
import { GlassMarketHero } from "./glass-hero.tsx";
import { getJson, useResource, useSession } from "./shell.tsx";

const filters: MarketFilter[] = ["All markets", "Ending soon", "Tradable", "Pooled", "Settled", "Watching"];
type Sort = "Ending soon" | "Latest review" | "Newest" | "Question A–Z";

function marketStatus(market: PublicMarket) {
  if (market.outcome) return market.outcome === "VOID" ? "Voided" : market.outcome + " won";
  if (market.state === "UNDETERMINED") return "Undetermined";
  if (Date.now() >= market.closesAt * 1000) return "Waiting for result";
  return "Open";
}

function CategoryBadge({ market }: { market: PublicMarket }) {
  const category = marketCategory(market.metadata?.category);
  return <span className={"category-badge " + category.slug}>{category.label}</span>;
}

function MarketCard({ market, watched, onWatch }: { market: PublicMarket; watched: boolean; onWatch: (id: string) => void }) {
  const { config, revision } = useSession();
  const [snapshot, setSnapshot] = useState<{ key: string; figures: ReturnType<typeof meaningfulMarketFigures>; collateral?: bigint }>();
  const [flash, setFlash] = useState<"up" | "down" | undefined>();
  const previousYes = useRef<number | undefined>(undefined);
  const status = marketStatus(market);
  const tradable = market.kind === "Amm";
  const key = [config.vault, market.id, market.termsHash, market.kind].join(":");
  const figures = snapshot?.key === key ? snapshot.figures : null;
  const collateral = snapshot?.key === key ? snapshot.collateral : undefined;
  const sourceYes = priceCents(market.metadata?.yesPrice);
  const sourceNo = priceCents(market.metadata?.noPrice);
  const shownYes = figures?.yes ?? sourceYes;
  const shownNo = figures?.no ?? sourceNo;
  const oddsSource = figures ? "on-chain" : sourceYes !== undefined ? "Polymarket" : "";
  const href = "/markets/" + market.id;

  useEffect(() => {
    if (!config.vault || status !== "Open") return;
    let active = true;
    let reading = false;
    async function refresh() {
      if (reading) return;
      reading = true;
      try {
        const chain = await readMarket(config, market.id);
        const matches = chain?.termsHash === market.termsHash && chain.kind === market.kind && !chain.outcome;
        if (active) setSnapshot({ key, figures: meaningfulMarketFigures(matches ? chain : null), collateral: matches ? chain?.collateral : undefined });
      } catch {
        if (active) setSnapshot(previous => previous?.key === key ? previous : { key, figures: null, collateral: undefined });
      } finally {
        reading = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 15_000);
    return () => { active = false; clearInterval(timer); };
  }, [config, key, market.id, market.kind, market.termsHash, revision, status]);

  useEffect(() => {
    if (shownYes === undefined) return;
    if (previousYes.current !== undefined) {
      const delta = shownYes - previousYes.current;
      if (Math.abs(delta) >= 2) {
        setFlash(delta < 0 ? "down" : "up");
        const timer = window.setTimeout(() => setFlash(undefined), 1_050);
        previousYes.current = shownYes;
        return () => window.clearTimeout(timer);
      }
    }
    previousYes.current = shownYes;
  }, [shownYes]);

  return <article className={"market-card" + (flash ? " market-flash-" + flash : "")}>
    {market.metadata?.image && <div className="market-card-media"><img src={market.metadata.image} alt="" loading="lazy" />
      <div className="media-shade" /><CategoryBadge market={market} /></div>}
    <div className="card-meta">
      <span className={"market-mark " + (tradable ? "trade" : "pool")}>{tradable ? <Activity size={17} /> : <Layers3 size={17} />}</span>
      {!market.metadata?.image && <CategoryBadge market={market} />}
      <span className="subtle card-source">{sourceLabel[market.terms.source_kind]}</span>
      <button type="button" className={"watch-button" + (watched ? " on" : "")} aria-pressed={watched}
        aria-label={(watched ? "Stop watching " : "Watch ") + market.terms.question}
        onClick={event => { event.preventDefault(); onWatch(market.id); }}>
        <Star size={16} fill={watched ? "currentColor" : "none"} />
      </button>
    </div>
    <h2><Link href={href}>{market.terms.question}</Link></h2>
    {market.metadata && <div className="card-source-stats">
      {compactUsd(market.metadata.volume24hr) && <span><strong>{compactUsd(market.metadata.volume24hr)}</strong> 24h vol</span>}
      {compactUsd(market.metadata.liquidity) && <span><strong>{compactUsd(market.metadata.liquidity)}</strong> liquidity</span>}
      {priceCents(market.metadata.yesPrice) !== undefined && <span className="source-quote">Yes {priceCents(market.metadata.yesPrice)}¢</span>}
    </div>}
    {status === "Open" && <>
      {shownYes !== undefined && <div className="card-probability" aria-hidden="true"><span style={{ width: shownYes + "%" }} /></div>}
      <div className="card-sides">
        <Link className="yes" href={href + "?side=yes#order"}>Yes {shownYes !== undefined ? shownYes + (tradable ? "¢" : "%") : ""}</Link>
        <Link className="no" href={href + "?side=no#order"}>No {shownNo !== undefined ? shownNo + (tradable ? "¢" : "%") : ""}</Link>
      </div>
      {(figures || sourceYes !== undefined) && <small className="subtle card-odds-note">{figures
        ? (tradable ? "Indicative share price" : "Share of stakes") + (collateral !== undefined ? " · " + formatUsdc(collateral) + " USDC" : "")
        : "Indicative " + oddsSource + " odds before the first deposit"}</small>}
    </>}
    <div className="card-bottom">
      <span title={displayTime(market.closesAt)}><Clock3 size={14} />{status === "Open" ? "Closes in " + timeUntil(market.closesAt) : status}</span>
      <Link href={href} aria-label="Open market"><ArrowUpRight size={17} /></Link>
    </div>
  </article>;
}

export function MarketBoard({ glass = false }: { glass?: boolean }) {
  const { config, owner } = useSession();
  const { watching, toggle } = useWatchlist();
  const { data, error, refresh } = useResource<PublicMarket[]>("/api/markets", 9_000, "verdict:market-catalog");
  const searchInput = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<MarketFilter>("All markets");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("Ending soon");
  const [limit, setLimit] = useState(12);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState("");
  const markets = data ?? [];
  const open = markets.filter(row => marketStatus(row) === "Open").length;
  const reviewing = markets.filter(row => !row.outcome && Date.now() >= row.closesAt * 1000).length;
  const settled = markets.filter(row => !!row.outcome).length;
  const categoryCounts = new Map<string, number>();
  for (const market of markets) categoryCounts.set(market.metadata?.category ?? "other", (categoryCounts.get(market.metadata?.category ?? "other") ?? 0) + 1);

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("category");
    if (requested && requested !== "all") setCategory(requested);
  }, []);

  useEffect(() => {
    if (!reviewing) return;
    try {
      const last = Number(sessionStorage.getItem("verdict:review-wake") ?? "0");
      if (Date.now() - last < 10 * 60 * 1_000) return;
      sessionStorage.setItem("verdict:review-wake", String(Date.now()));
    } catch { /* Private browsing can disable session storage. */ }
    void requestWorkerWake("markets-review-due");
  }, [reviewing]);

  async function syncNow() {
    if (!owner || owner !== config.curator || syncing) return;
    setSyncing(true);
    setSyncNote("");
    try {
      const result = await getJson<{ queued: boolean; scheduled?: boolean }>("/api/market-sync", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, limit: 12, force: true }),
      });
      setSyncNote(result.queued ? "Sync queued — new markets arrive in about a minute." : "The worker is already scheduled.");
      window.setTimeout(() => { refresh(); setSyncNote(""); }, 20_000);
    } catch (error) {
      setSyncNote(error instanceof Error ? error.message : "Could not start the sync.");
    } finally { setSyncing(false); }
  }

  const rows = (() => {
    const selected = selectMarkets(markets, filter, query, Math.floor(Date.now() / 1000))
      .filter(market => filter !== "Watching" || watching.has(market.id))
      .filter(market => category === "all" || (market.metadata?.category ?? "other") === category);
    if (sort === "Question A–Z") return [...selected].sort((a, b) => a.terms.question.localeCompare(b.terms.question));
    if (sort === "Latest review") return [...selected].sort((a, b) => b.resolveBy - a.resolveBy || b.closesAt - a.closesAt);
    if (sort === "Newest") return [...selected].sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    return selected;
  })();

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (event.key === "/" && !(target instanceof Element && target.closest("input,textarea,select,[contenteditable=true]"))) {
        event.preventDefault();
        searchInput.current?.focus();
      }
      if (event.key === "Escape" && document.activeElement === searchInput.current && query) {
        setQuery("");
        setLimit(12);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [query]);

  return <>
    {glass ? <GlassMarketHero open={open} reviewing={reviewing} settled={settled} total={markets.length} loading={!data && !error} /> : <section className="page-heading market-heading">
      <div><span className="eyebrow">LIVE ON STELLAR TESTNET</span><h1>Prediction markets</h1><p>Take a side on a real-world question. Every market is bound to published rules and settles from the source.</p></div>
      {!!open && <div className="open-count"><span />{open} open {open === 1 ? "market" : "markets"}</div>}
    </section>}
    <div className="category-strip" aria-label="Market categories">
      <button className={category === "all" ? "selected" : ""} aria-pressed={category === "all"} onClick={() => { setCategory("all"); setLimit(12); }}>
        All <span>{markets.length}</span></button>
      {MARKET_CATEGORIES.filter(item => categoryCounts.has(item.slug)).map(item => <button key={item.slug}
        className={category === item.slug ? "selected" : ""} aria-pressed={category === item.slug}
        onClick={() => { setCategory(item.slug); setLimit(12); }}>{item.label} <span>{categoryCounts.get(item.slug)}</span></button>)}
      {categoryCounts.has("other") && <button className={category === "other" ? "selected" : ""} aria-pressed={category === "other"}
        onClick={() => { setCategory("other"); setLimit(12); }}>Other <span>{categoryCounts.get("other")}</span></button>}
    </div>
    <div className="board-toolbar" id="market-index">
      <div className="filters" aria-label="Filter markets">{filters.map(value => <button key={value}
        className={value === filter ? "selected" : ""} aria-pressed={value === filter} onClick={() => { setFilter(value); setLimit(12); }}>{value}</button>)}</div>
      <div className="board-tools">
        {owner === config.curator && !!config.curator && <button className="button compact board-sync" disabled={syncing} onClick={() => void syncNow()}>
          <RefreshCw size={14} className={syncing ? "spin" : ""} />{syncing ? "Syncing…" : "Sync now"}</button>}
        <label className="sort-select"><SlidersHorizontal size={15} /><select aria-label="Sort markets" value={sort} onChange={event => { setSort(event.target.value as Sort); setLimit(12); }}>
          <option>Ending soon</option><option>Latest review</option><option>Newest</option><option>Question A–Z</option>
        </select></label>
        <label className="search"><Search size={17} /><input ref={searchInput} type="search" aria-label="Search markets" aria-keyshortcuts="/"
          placeholder="Search markets  /" value={query} onChange={event => { setQuery(event.target.value); setLimit(12); }} /></label>
      </div>
    </div>
    {syncNote && <p className="sync-note" role="status">{syncNote}</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {data && rows.length === 0 && <section className="empty-state"><Layers3 size={30} />
      <h2>{markets.length ? "No matching markets" : "No markets yet"}</h2>
      <p>{filter === "Watching" ? "Star a market to keep it here while you research the rules."
        : markets.length ? "Try a different category, search, or market type." : "When the curator publishes the next question, it will appear here with its full rulebook and live odds."}</p>
      {markets.length > 0 && (query || filter !== "All markets" || category !== "all") && <button className="button" onClick={() => {
        setQuery(""); setFilter("All markets"); setCategory("all"); setLimit(12);
      }}>Clear filters</button>}
      {!!config.curator && owner === config.curator && <Link className="button primary" href="/admin">Create a market</Link>}
    </section>}
    {!data && !error && <div className="market-grid market-skeleton" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading markets…</span>
      {Array.from({ length: 6 }, (_, index) => <article className="market-card skeleton-card" key={index} aria-hidden="true">
        <div className="skeleton-line short" /><div className="skeleton-line title" /><div className="skeleton-line" />
        <div className="skeleton-line medium" /><div className="skeleton-bar" /><div className="skeleton-sides" />
      </article>)}
    </div>}
    {rows.length > 0 && <div className="market-grid">{rows.slice(0, limit).map(market => <MarketCard key={market.id}
      market={market} watched={watching.has(market.id)} onWatch={toggle} />)}</div>}
    {rows.length > limit && <button className="button load-more" onClick={() => setLimit(value => value + 12)}>Show more markets</button>}
  </>;
}
