"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight, ArrowUpRight, BadgeCheck, ChevronDown, ChevronRight, CircleDollarSign, ExternalLink, Fingerprint,
  Flame, Github, Layers3, Plus, RefreshCw, Search, SlidersHorizontal, Sparkles, Star,
  TrendingUp, Wallet, X, Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { MARKET_CATEGORIES, marketCategory } from "../lib/categories.ts";
import type { PricePoint } from "../lib/history.ts";
import { compactUsd, type PublicMarket } from "../lib/public.ts";
import { useWatchlist } from "../lib/watchlist.ts";
import { AuthModal, type AuthIntent } from "./auth-modal.tsx";
import { FeaturedMarket, MarketTile, marketVolumeValue } from "./landing-market-card.tsx";
import { getJson, shortAddress, useResource, useSession } from "./shell.tsx";
import { useMarketCloseWake } from "./use-close-wake.ts";

type StatusFilter = "all" | "open" | "closing" | "settled" | "watching";
type Sort = "volume" | "closing" | "newest";

const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Live" },
  { value: "closing", label: "Closing soon" },
  { value: "settled", label: "Resolved" },
];

const SETTLE_STEPS = [
  {
    number: "01",
    title: "Deposit once",
    copy: "Send USDC to one shared Stellar vault. You get a permanent W… deposit address, not another wallet to manage.",
    icon: Wallet,
  },
  {
    number: "02",
    title: "Take a side",
    copy: "Buy YES or NO in an AMM or pooled market. Odds, shares, and payouts are read from Stellar before you sign.",
    icon: TrendingUp,
  },
  {
    number: "03",
    title: "GenLayer reads the source",
    copy: "When betting closes, the worker wakes automatically, the market freezes, and GenLayer finalizes the verdict.",
    icon: BadgeCheck,
  },
  {
    number: "04",
    title: "Winners get paid",
    copy: "The verdict lands on Stellar. Winning balances unlock immediately and can exit to Base or Arbitrum over CCTP.",
    icon: CircleDollarSign,
  },
] as const;

function compactBalance(balance: bigint) {
  const value = Number(formatUsdc(balance));
  if (!Number.isFinite(value)) return formatUsdc(balance);
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function isOpenMarket(market: PublicMarket, now: number) {
  return !market.outcome && market.state !== "UNDETERMINED" && market.closesAt > now;
}

function marketHeat(market: PublicMarket) {
  const daily = Number(market.metadata?.volume24hr);
  if (Number.isFinite(daily) && daily > 0) return daily;
  const change = Number(market.metadata?.oneDayPriceChange);
  if (Number.isFinite(change) && change !== 0) return 1;
  return marketVolumeValue(market);
}

function hasRecentActivity(market: PublicMarket) {
  const daily = Number(market.metadata?.volume24hr ?? 0);
  return (Number.isFinite(daily) && daily > 0) || Number.isFinite(Number(market.metadata?.oneDayPriceChange));
}

export function Landing() {
  const router = useRouter();
  const {
    config, owner, walletMode, account, disconnect, emailSession, emailPending,
  } = useSession();
  const { watching, toggle } = useWatchlist();
  const { data, error, refresh } = useResource<PublicMarket[]>("/api/markets", 9_000, "verdict:market-catalog");
  useMarketCloseWake(data);

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<Sort>("volume");
  const [visible, setVisible] = useState(12);
  const [histories, setHistories] = useState<Record<string, PricePoint[]>>({});
  const [authOpen, setAuthOpen] = useState(false);
  const [authIntent, setAuthIntent] = useState<AuthIntent>();
  const [menuOpen, setMenuOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchScrolled = useRef(false);

  const markets = useMemo(() => data ?? [], [data]);
  const now = Math.floor(Date.now() / 1_000);
  const openMarkets = useMemo(() => markets.filter(market => isOpenMarket(market, now)), [markets, now]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const market of markets) {
      const slug = marketCategory(market.metadata?.category).slug;
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
    return counts;
  }, [markets]);

  const featured = useMemo(() => {
    const ranked = [...openMarkets].sort((a, b) =>
      Number(hasRecentActivity(b)) - Number(hasRecentActivity(a)) ||
      marketVolumeValue(b) - marketVolumeValue(a) || a.closesAt - b.closesAt);
    return ranked.find(market => (histories[market.id]?.length ?? 0) > 1) ?? ranked[0] ?? markets[0];
  }, [histories, openMarkets, markets]);

  const hotTopics = useMemo(() => [...markets]
    .sort((a, b) => marketHeat(b) - marketHeat(a) || b.closesAt - a.closesAt)
    .slice(0, 5), [markets]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = markets.filter(market => {
      if (needle) {
        const haystack = [market.terms.question, market.metadata?.categoryLabel, market.metadata?.eventTitle]
          .filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      const slug = marketCategory(market.metadata?.category).slug;
      if (category !== "all" && slug !== category) return false;
      const open = isOpenMarket(market, now);
      if (status === "open" && !open) return false;
      if (status === "closing" && !(open && market.closesAt - now <= 7 * 86_400)) return false;
      if (status === "settled" && open) return false;
      if (status === "watching" && !watching.has(market.id)) return false;
      return true;
    });
    if (sort === "closing") {
      return filtered.sort((a, b) => {
        const aOpen = a.outcome ? 1 : 0;
        const bOpen = b.outcome ? 1 : 0;
        return aOpen - bOpen || a.closesAt - b.closesAt;
      });
    }
    if (sort === "newest") {
      return filtered.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    }
    return filtered.sort((a, b) => marketVolumeValue(b) - marketVolumeValue(a) || a.closesAt - b.closesAt);
  }, [markets, query, category, status, sort, watching, now]);

  const historyIds = useMemo(() => [...markets]
    .sort((a, b) => Number(hasRecentActivity(b)) - Number(hasRecentActivity(a))
      || marketVolumeValue(b) - marketVolumeValue(a))
    .slice(0, 24)
    .map(market => market.id), [markets]);
  const historyKey = historyIds.join(",");

  useEffect(() => {
    if (!historyKey) return;
    const controller = new AbortController();
    const ids = historyKey.split(",");
    const chunks: string[][] = [];
    for (let index = 0; index < ids.length; index += 8) chunks.push(ids.slice(index, index + 8));
    void (async () => {
      for (const chunk of chunks) {
        try {
          const result = await getJson<{ histories: Record<string, PricePoint[]> }>(
            `/api/markets/history?ids=${chunk.join(",")}&range=1W`, { signal: controller.signal });
          if (controller.signal.aborted) return;
          setHistories(previous => ({ ...previous, ...result.histories }));
        } catch {
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [historyKey]);

  useEffect(() => {
    if (!menuOpen) return;
    function close(event: PointerEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") setMenuOpen(false);
        return;
      }
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenuOpen(false);
    }
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [menuOpen]);

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (authOpen || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      const typing = target instanceof Element && target.closest("input,textarea,select,[contenteditable=true]");
      if (event.key === "/" && !typing) {
        event.preventDefault();
        const inputs = [...document.querySelectorAll<HTMLInputElement>(".pm-search input")];
        const visibleInput = inputs.find(input => input.getClientRects().length > 0) ?? searchInput.current;
        visibleInput?.focus();
      }
      if (event.key === "Escape" && query && target instanceof Element && target.closest(".pm-search")) {
        changeQuery("");
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [authOpen, query]);

  function resetView() {
    setVisible(12);
  }

  function openAuth(intent?: AuthIntent) {
    setAuthIntent(intent);
    setMenuOpen(false);
    setAuthOpen(true);
  }

  function navigate(url: string) {
    window.dispatchEvent(new CustomEvent("verdict:navigation-start", { detail: { url } }));
    router.push(url);
  }

  function openMarket(market: PublicMarket, side?: "Yes" | "No") {
    if (owner) {
      const suffix = side ? `?side=${side.toLowerCase()}#order` : "";
      navigate(`/markets/${market.id}${suffix}`);
      return;
    }
    openAuth({ marketId: market.id, question: market.terms.question, side });
  }

  function scrollToMarkets() {
    window.requestAnimationFrame(() => document.getElementById("markets")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  function changeQuery(value: string, revealResults = false) {
    setQuery(value);
    resetView();
    if (!value.trim()) {
      searchScrolled.current = false;
      return;
    }
    if (revealResults && value.trim().length >= 2 && !searchScrolled.current) {
      searchScrolled.current = true;
      scrollToMarkets();
    }
  }

  function selectCategory(slug: string) {
    setCategory(slug);
    setStatus(current => current === "watching" ? "all" : current);
    resetView();
    scrollToMarkets();
  }

  function clearFilters() {
    changeQuery("");
    setCategory("all");
    setStatus("all");
    setSort("volume");
    resetView();
  }

  const loading = !data && !error;
  const accountLabel = account ? compactBalance(account.balance) + " USDC" : shortAddress(owner);

  return <div className="pm-page">
    <header className="pm-header">
      <div className="pm-header-inner">
        <Link href="/" className="pm-logo" aria-label="Verdict home">
          <span className="pm-logo-mark" aria-hidden="true"><span /></span>
          <span>Verdict</span>
        </Link>
        <nav className="pm-nav" aria-label="Primary navigation">
          <a href="#markets" className="active" aria-current="page">Markets</a>
          <Link href="/portfolio">Portfolio</Link>
          <Link href="/activity">Activity</Link>
          <a href="#how-it-works">How it settles</a>
        </nav>
        <label className="pm-search pm-header-search">
          <Search size={16} />
          <input ref={searchInput} type="search" className="pm-search-input" placeholder="Search markets" aria-label="Search markets"
            value={query} onChange={event => changeQuery(event.target.value, true)} />
          {query ? <button type="button" className="pm-search-clear" aria-label="Clear search" onClick={() => changeQuery("")}><X size={13} /></button>
            : <kbd>/</kbd>}
        </label>
        <div className="pm-header-actions">
          <Link className="pm-header-link" href="/markets">All markets</Link>
          {owner ? <>
            <div className="pm-account-wrap" ref={menuRef}>
              <button type="button" className="pm-account-btn" aria-haspopup="menu" aria-expanded={menuOpen}
                onClick={() => setMenuOpen(value => !value)}>
                <span className="pm-account-avatar">{walletMode === "passkey" ? <Fingerprint size={14} /> : <Wallet size={14} />}</span>
                <span className="pm-account-label">{accountLabel}</span>
                <ChevronDown size={14} />
              </button>
              {menuOpen && <div className="pm-account-menu" role="menu" aria-label="Account">
                <div className="pm-account-head">
                  <span className="pm-account-avatar big">{walletMode === "passkey" ? <Fingerprint size={17} /> : <Wallet size={17} />}</span>
                  <div>
                    <strong>{account ? compactBalance(account.balance) + " USDC" : "Connected"}</strong>
                    <small>{walletMode === "passkey" ? "Passkey smart account" : "Stellar wallet"}</small>
                    <code>{shortAddress(owner)}</code>
                  </div>
                </div>
                <Link href="/portfolio" role="menuitem" onClick={() => setMenuOpen(false)}><Layers3 size={15} />Portfolio</Link>
                <Link href="/positions" role="menuitem" onClick={() => setMenuOpen(false)}><TrendingUp size={15} />Positions</Link>
                <Link href="/portfolio?view=add" role="menuitem" onClick={() => setMenuOpen(false)}><Plus size={15} />Add funds</Link>
                <Link href="/settings" role="menuitem" onClick={() => setMenuOpen(false)}><Sparkles size={15} />Settings</Link>
                <button type="button" role="menuitem" className="pm-menu-danger" onClick={() => { setMenuOpen(false); disconnect(); }}>
                  <X size={15} />Disconnect
                </button>
              </div>}
            </div>
          </> : emailSession?.owner ? <>
            <button type="button" className="pm-connect-btn" onClick={() => openAuth()}>
              <Fingerprint size={15} /> Unlock account
            </button>
          </> : <>
            <button type="button" className="pm-connect-btn" onClick={() => openAuth()}>
              {emailPending ? <Wallet size={15} /> : emailSession ? <Fingerprint size={15} /> : <Wallet size={15} />}
              {emailSession ? "Finish setup" : "Connect wallet"}
            </button>
          </>}
        </div>
      </div>
    </header>

    <div className="pm-topics-bar">
      <div className="pm-topics" role="tablist" aria-label="Market categories">
        <button type="button" role="tab" aria-selected={category === "all"} className={"pm-topic" + (category === "all" ? " selected" : "")}
          onClick={() => selectCategory("all")}>All topics {markets.length > 0 && <span>{markets.length}</span>}</button>
        {MARKET_CATEGORIES.filter(item => categoryCounts.has(item.slug)).map(item =>
          <button type="button" role="tab" key={item.slug} aria-selected={category === item.slug}
            className={"pm-topic" + (category === item.slug ? " selected" : "")} onClick={() => selectCategory(item.slug)}>
            {item.label} <span>{categoryCounts.get(item.slug)}</span>
          </button>)}
        {categoryCounts.has("other") && <button type="button" role="tab" aria-selected={category === "other"}
          className={"pm-topic" + (category === "other" ? " selected" : "")} onClick={() => selectCategory("other")}>
          Other <span>{categoryCounts.get("other")}</span>
        </button>}
      </div>
    </div>

    <main className="pm-main">
      <section className="pm-hero" aria-label="Featured market">
        <div className="pm-hero-grid">
          <div className="pm-hero-main">
            {featured ? <FeaturedMarket market={featured} history={histories[featured.id] ?? []}
              watched={watching.has(featured.id)} onWatch={() => toggle(featured.id)}
              onOpen={side => openMarket(featured, side)} /> : loading ? <div className="pm-featured pm-featured-skeleton" aria-hidden="true">
              <div className="pm-skeleton-copy">
                <div className="pm-skeleton-line short" /><div className="pm-skeleton-line title" />
                <div className="pm-skeleton-line" /><div className="pm-skeleton-line medium" />
                <div className="pm-skeleton-actions"><span /><span /></div>
              </div>
              <div className="pm-skeleton-chart"><div className="pm-skeleton-line" /><div className="pm-skeleton-graph" /></div>
            </div> : <article className="pm-featured pm-featured-empty">
              <span className="pm-featured-kicker"><Sparkles size={13} /> VERDICT MARKETS</span>
              <h2>The market that settles itself.</h2>
              <p>New questions are synced every hour. The first live market will appear here with live odds and a one-click trade.</p>
              <button type="button" className="pm-trade-button result" onClick={() => refresh()}>Refresh markets</button>
            </article>}
          </div>

          <aside className="pm-rail" aria-label="How Verdict works">
            <article className="pm-promo settle">
              <div className="pm-promo-top">
                <span className="pm-promo-badge"><Zap size={12} /> Self-settling</span>
                <span className="pm-promo-live"><i /> GenLayer live</span>
              </div>
              <h3>The market that settles itself.</h3>
              <p>GenLayer reads the published source, finalizes the verdict, and payouts unlock on Stellar — usually in under 5 minutes after close.</p>
              <ol className="pm-promo-steps">
                <li><span>1</span>Betting closes</li>
                <li><span>2</span>GenLayer reviews</li>
                <li><span>3</span>Verdict lands on-chain</li>
                <li><span>4</span>Winners claim USDC</li>
              </ol>
            </article>

            <article className="pm-hot">
              <div className="pm-hot-head">
                <h3><Flame size={16} /> Hot topics</h3>
                <Link href="/markets">See all</Link>
              </div>
              {hotTopics.length > 0 ? <ol>
                {hotTopics.map((market, index) => <li key={market.id}>
                  <button type="button" onClick={() => openMarket(market)}>
                    <span className="pm-hot-rank">{index + 1}</span>
                    <span className="pm-hot-q">{market.terms.question}</span>
                    <span className="pm-hot-vol">{compactUsd(market.metadata?.volume24hr ?? market.metadata?.volume) ?? "New"}</span>
                    <ChevronRight size={14} />
                  </button>
                </li>)}
              </ol> : <p className="pm-hot-empty">{loading ? "Loading the busiest markets…" : "Hot topics will appear as markets go live."}</p>}
            </article>
          </aside>
        </div>

        <article className="pm-vault-banner">
          <div className="pm-vault-banner-copy">
            <span className="pm-promo-icon"><Layers3 size={18} /></span>
            <div>
              <h3>One contract. Every deposit address.</h3>
              <p>Deposit USDC once and get a permanent <strong>W…</strong> muxed address on the shared Verdict vault. Withdraw to Base or Arbitrum with Circle CCTP.</p>
            </div>
          </div>
          <div className="pm-vault-banner-side">
            <span className="pm-vault-pill"><span className="pm-vault-tag">W…</span><span>One vault, one address per trader</span><Fingerprint size={15} /></span>
            {owner ? <Link href="/portfolio" className="pm-promo-link">Open portfolio <ArrowRight size={14} /></Link>
              : <button type="button" className="pm-promo-link" onClick={() => openAuth()}>
                {emailSession?.owner ? "Unlock & view address" : "Get your deposit address"} <ArrowRight size={14} />
              </button>}
          </div>
        </article>
      </section>

      <section id="markets" className="pm-markets" aria-labelledby="pm-markets-title">
        <div className="pm-section-head">
          <div className="pm-section-title">
            <h2 id="pm-markets-title">All markets</h2>
            <span className="pm-count">{openMarkets.length} live</span>
          </div>
          <div className="pm-section-tools">
            <label className="pm-search pm-section-search">
              <Search size={16} />
              <input type="search" className="pm-search-input" placeholder="Search markets" aria-label="Search all markets"
                value={query} onChange={event => changeQuery(event.target.value)} />
              {query && <button type="button" className="pm-search-clear" aria-label="Clear search" onClick={() => changeQuery("")}><X size={13} /></button>}
            </label>
            <label className="pm-sort">
              <SlidersHorizontal size={14} />
              <select aria-label="Sort markets" value={sort} onChange={event => { setSort(event.target.value as Sort); resetView(); }}>
                <option value="volume">Top volume</option>
                <option value="closing">Closing soon</option>
                <option value="newest">Newest</option>
              </select>
            </label>
          </div>
        </div>

        <div className="pm-status-row">
          <div className="pm-status-tabs" role="group" aria-label="Filter markets by status">
            {STATUS_FILTERS.map(item => <button type="button" key={item.value} aria-pressed={status === item.value}
              className={"pm-status-chip" + (status === item.value ? " selected" : "")}
              onClick={() => { setStatus(item.value); resetView(); }}>{item.label}</button>)}
          </div>
          <button type="button" aria-pressed={status === "watching"}
            className={"pm-watch-chip" + (status === "watching" ? " selected" : "")}
            onClick={() => { setStatus(current => current === "watching" ? "all" : "watching"); resetView(); }}>
            <Star size={14} fill={status === "watching" ? "currentColor" : "none"} /> Watching
            {watching.size > 0 && <b>{watching.size}</b>}
          </button>
        </div>

        {error && <div className="pm-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="pm-retry" onClick={() => refresh()}><RefreshCw size={14} /> Retry</button>
        </div>}

        {loading && <div className="pm-grid" aria-hidden="true">
          {Array.from({ length: 8 }, (_, index) => <article className="pm-card pm-card-skeleton" key={index}>
            <div className="pm-skeleton-line short" /><div className="pm-skeleton-line title" />
            <div className="pm-skeleton-line" /><div className="pm-skeleton-line medium" />
            <div className="pm-skeleton-actions"><span /><span /></div>
          </article>)}
          <span className="sr-only" role="status">Loading live markets…</span>
        </div>}

        {!loading && !error && data && rows.length === 0 && <div className="pm-empty">
          <div className="pm-empty-icon">{markets.length ? <Search size={24} /> : <Sparkles size={24} />}</div>
          <h3>{markets.length ? "No markets match those filters" : "The first markets are on their way"}</h3>
          <p>{markets.length
            ? "Try another topic or clear your search. New markets are synced from Polymarket every hour."
            : "The catalog worker pulls and uploads live questions every hour. Check back shortly, or open the admin dashboard to publish one now."}</p>
          {markets.length > 0 ? <button type="button" className="pm-button-secondary" onClick={clearFilters}>Clear all filters</button>
            : <button type="button" className="pm-button-secondary" onClick={() => refresh()}><RefreshCw size={14} /> Refresh catalog</button>}
        </div>}

        {rows.length > 0 && <div className="pm-grid">
          {rows.slice(0, visible).map(market => <MarketTile key={market.id} market={market} history={histories[market.id] ?? []}
            watched={watching.has(market.id)} onWatch={() => toggle(market.id)} onOpen={side => openMarket(market, side)}
            live={!!config.vault} />)}
        </div>}

        {rows.length > visible && <div className="pm-load-more-wrap">
          <button type="button" className="pm-load-more" onClick={() => setVisible(value => value + 8)}>
            Show {Math.min(8, rows.length - visible)} more markets
            <span>{rows.length - visible} remaining</span>
          </button>
        </div>}
      </section>

      <section id="how-it-works" className="pm-settle" aria-labelledby="pm-settle-title">
        <div className="pm-settle-head">
          <div>
            <span className="pm-kicker">HOW THE LOOP CLOSES</span>
            <h2 id="pm-settle-title">No oracle committee.<br />No manual settlement desk.</h2>
          </div>
          <div className="pm-sla-card">
            <div className="pm-sla-top"><span className="pm-sla-time">&lt; 5 min</span><span className="pm-sla-label">close → paid out</span></div>
            <p>When betting closes, the worker wakes automatically, GenLayer reviews the source, and the verdict settles the market on Stellar.</p>
          </div>
        </div>
        <div className="pm-steps">
          {SETTLE_STEPS.map(step => {
            const Icon = step.icon;
            return <article key={step.number}>
              <div className="pm-step-top"><span className="pm-step-number">{step.number}</span><span className="pm-step-icon"><Icon size={18} /></span></div>
              <h3>{step.title}</h3>
              <p>{step.copy}</p>
            </article>;
          })}
        </div>
        <div className="pm-settle-band">
          <div className="pm-settle-flow" aria-label="Settlement pipeline">
            <span>BETTING CLOSES</span><i />
            <span>WORKER WAKES</span><i />
            <span>GENLAYER REVIEW</span><i />
            <span>SETTLE ON STELLAR</span><i />
            <span>PAID IN USDC</span>
          </div>
          <p>An <strong>UNDETERMINED</strong> verdict is final and refunds cleanly — never silently retried into a different result.</p>
        </div>
      </section>

      <section className="pm-cta" aria-label="Get started">
        <div>
          <span className="pm-kicker">THE VERDICT IS IN</span>
          <h2>Your first trade takes under a minute.</h2>
          <p>Connect a Stellar wallet, create a passkey, or continue with email for a permanent deposit address — no seed phrase, no Stellar fee prompt.</p>
        </div>
        <div className="pm-cta-actions">
          {owner ? <Link href="/markets" className="pm-cta-primary">Explore live markets <ArrowRight size={16} /></Link>
            : <button type="button" className="pm-cta-primary" onClick={() => openAuth()}>
              {emailSession?.owner ? <Fingerprint size={16} /> : <Wallet size={16} />}
              {emailSession?.owner ? "Unlock your account" : "Connect wallet"} <ArrowRight size={16} />
            </button>}
          <Link href="/markets" className="pm-cta-secondary">Browse every market <ArrowUpRight size={15} /></Link>
        </div>
      </section>
    </main>

    <footer className="pm-footer">
      <div className="pm-footer-main">
        <div className="pm-footer-brand">
          <Link href="/" className="pm-logo"><span className="pm-logo-mark" aria-hidden="true"><span /></span><span>Verdict</span></Link>
          <p>Prediction markets that settle themselves — through GenLayer review, one Stellar vault, and instant USDC payouts.</p>
          <div className="pm-footer-badges">
            <span><i /> Stellar Testnet</span><span>GenLayer StudioNext</span><span>Circle CCTP</span>
          </div>
        </div>
        <div className="pm-footer-cols">
          <div>
            <h4>Markets</h4>
            {MARKET_CATEGORIES.filter(item => categoryCounts.has(item.slug)).map(item =>
              <button type="button" key={item.slug} onClick={() => selectCategory(item.slug)}>{item.label}</button>)}
            <button type="button" onClick={() => selectCategory("all")}>All markets</button>
          </div>
          <div>
            <h4>Product</h4>
            <Link href="/markets">Markets</Link>
            <Link href="/portfolio">Portfolio</Link>
            <Link href="/positions">Positions</Link>
            <Link href="/activity">Activity</Link>
            <Link href="/settings">Settings</Link>
            <Link href="/admin">Admin dashboard</Link>
          </div>
          <div>
            <h4>Settlement</h4>
            <a href="#how-it-works">How it settles</a>
            <span>GenLayer review</span>
            <span>One-vault muxed deposits</span>
            <span>Instant winner payouts</span>
            <span>CCTP to Base &amp; Arbitrum</span>
            <span>Telegram trading bot</span>
          </div>
          <div>
            <h4>Developers</h4>
            <a href="https://github.com/TS-mfon/verdict" target="_blank" rel="noreferrer"><Github size={13} /> GitHub <ExternalLink size={11} /></a>
            <a href="https://github.com/TS-mfon/verdict#readme" target="_blank" rel="noreferrer">README <ExternalLink size={11} /></a>
            <Link href="/api/health">API health</Link>
            <span>Open source · MIT</span>
          </div>
        </div>
      </div>
      <div className="pm-footer-bottom">
        <span>© 2026 Verdict. Testnet only — test funds have no cash value.</span>
        <span>One contract. A million deposit addresses.</span>
      </div>
    </footer>

    <AuthModal open={authOpen} onClose={() => setAuthOpen(false)} intent={authIntent} />
  </div>;
}
