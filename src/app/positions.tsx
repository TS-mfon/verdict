"use client";

import Link from "next/link";
import { ArrowRight, ArrowUpRight, BarChart3, Layers3, TrendingDown, TrendingUp, Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { marketCategory } from "../lib/categories.ts";
import type { PricePoint } from "../lib/history.ts";
import type { CostBook, CostBasis, PortfolioTrade } from "../lib/portfolio.ts";
import { markPosition, type PositionMark } from "../lib/position-value.ts";
import { compactUsd, priceCents, type PublicMarket } from "../lib/public.ts";
import { readMarket, readPosition, type ChainMarket, type MarketPosition } from "../lib/stellar.ts";
import { Sparkline, ValueChart, type ValuePoint } from "./charts.tsx";
import { useResource, useSession } from "./shell.tsx";

export type PositionRow = {
  market: PublicMarket;
  position: MarketPosition;
  chain: ChainMarket | null;
  mark: PositionMark;
  hasCost: boolean;
};

type PositionSnapshot = { key: string; rows: PositionRow[]; incomplete: boolean };
export type PortfolioSnapshot = { trades: PortfolioTrade[]; costBook: CostBook };
const EMPTY_TRADES: PortfolioTrade[] = [];
const EMPTY_COST_BOOK: CostBook = {};

export function usePortfolio() {
  const { owner, revision } = useSession();
  const resource = useResource<PortfolioSnapshot>(
    owner ? "/api/portfolio?owner=" + encodeURIComponent(owner) + "&refresh=" + revision : "",
    30_000,
  );
  return { trades: resource.data?.trades ?? EMPTY_TRADES, costBook: resource.data?.costBook ?? EMPTY_COST_BOOK,
    error: resource.error, refresh: resource.refresh };
}

function signed(value: bigint | undefined, digits = true) {
  if (value === undefined) return "—";
  const absolute = formatUsdc(value < 0n ? -value : value);
  return value > 0n ? "+" + absolute : value < 0n ? "-" + absolute : digits ? "0.00" : "0";
}

function pnlClass(value: bigint | undefined) {
  if (value === undefined || value === 0n) return "flat";
  return value > 0n ? "up" : "down";
}

export function usePositions() {
  const { config, owner, revision } = useSession();
  const catalog = useResource<PublicMarket[]>("/api/markets", 20_000, "verdict:market-catalog");
  const portfolio = usePortfolio();
  const [snapshot, setSnapshot] = useState<PositionSnapshot>();
  const key = config.vault + ":" + owner;
  const marketIds = catalog.data?.map(market => market.id).join(",");

  useEffect(() => {
    if (!owner || !config.vault || marketIds === undefined) return;
    const ids = marketIds ? marketIds.split(",") : [];
    const byId = new Map((catalog.data ?? []).map(market => [market.id, market]));
    let active = true;
    let reading = false;
    async function readAll() {
      if (reading) return;
      reading = true;
      try {
        const fresh: PositionRow[] = [];
        const failed: string[] = [];
        for (let index = 0; index < ids.length && active; index += 4) {
          const batch = ids.slice(index, index + 4);
          const results = await Promise.allSettled(batch.map(async id => {
            const [position, chain] = await Promise.all([readPosition(config, owner, id), readMarket(config, id)]);
            return { id, position, chain };
          }));
          results.forEach((result, offset) => {
            const id = batch[offset];
            if (result.status === "rejected") { failed.push(id); return; }
            const market = byId.get(id);
            if (!market) return;
            const { position } = result.value;
            if (position.yes + position.no === 0n) return;
            const chain = result.value.chain && result.value.chain.termsHash === market.termsHash
              && result.value.chain.kind === market.kind ? result.value.chain : null;
            const cost: CostBasis | undefined = portfolio.costBook[id];
            const hasCost = !!cost && (BigInt(cost.yesCost) > 0n || BigInt(cost.noCost) > 0n);
            fresh.push({ market, position, chain, hasCost, mark: markPosition(market, chain, position, cost) });
          });
        }
        if (!active) return;
        setSnapshot(previous => {
          const rows = new Map(fresh.map(row => [row.market.id, row]));
          if (previous?.key === key) {
            for (const id of failed) {
              const known = previous.rows.find(row => row.market.id === id);
              if (known) rows.set(id, known);
            }
          }
          return { key, rows: [...rows.values()].sort((a, b) => (b.mark.value > a.mark.value ? 1 : b.mark.value < a.mark.value ? -1 : 0)), incomplete: failed.length > 0 };
        });
      } finally { reading = false; }
    }
    void readAll();
    const timer = setInterval(readAll, 25_000);
    return () => { active = false; clearInterval(timer); };
  }, [catalog.data, config, key, marketIds, owner, portfolio.costBook, revision]);

  const current = snapshot?.key === key ? snapshot : undefined;
  return { ...catalog, positions: current?.rows ?? [], incomplete: current?.incomplete ?? false, loaded: !!current,
    portfolioError: portfolio.error, refreshPortfolio: portfolio.refresh };
}

function usePortfolioHistory(rows: PositionRow[], range = "1W") {
  const ids = rows.slice(0, 8).map(row => row.market.id).join(",");
  const [state, setState] = useState<{ key: string; histories?: Record<string, PricePoint[]> }>();
  const key = ids + ":" + range;
  useEffect(() => {
    if (!ids) { setState({ key, histories: {} }); return; }
    const controller = new AbortController();
    fetch(`/api/markets/history?ids=${encodeURIComponent(ids)}&range=${range}`, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        const body = await response.json().catch(() => null) as { histories?: Record<string, PricePoint[]> } | null;
        if (response.ok) setState({ key, histories: body?.histories ?? {} });
      }).catch(() => undefined);
    return () => controller.abort();
  }, [ids, key, range]);
  return state?.key === key ? state.histories ?? {} : {};
}

function at(points: PricePoint[], time: number) {
  if (!points.length) return undefined;
  let found = points[0];
  for (const point of points) {
    if (point.t > time) break;
    found = point;
  }
  return found.yes;
}

function buildSeries(rows: PositionRow[], histories: Record<string, PricePoint[]>, usePnl: boolean): ValuePoint[] {
  const times = [...new Set(Object.values(histories).flat().map(point => point.t))].sort((a, b) => a - b);
  const sampled = times.length > 90 ? times.filter((_, index) => index % Math.ceil(times.length / 90) === 0) : times;
  const cost = rows.reduce((sum, row) => sum + Number(row.mark.cost ?? 0n), 0) / 1e7;
  const series: ValuePoint[] = [];
  for (const time of sampled) {
    let value = 0;
    for (const row of rows) {
      if (row.mark.status === "claimed" || row.mark.status === "won" || row.mark.status === "void" || row.mark.status === "lost") {
        value += Number(row.mark.value) / 1e7;
        continue;
      }
      if (row.market.kind === "Pooled") { value += Number(row.position.yes + row.position.no) / 1e7; continue; }
      const price = at(histories[row.market.id] ?? [], time) ?? row.mark.yesPrice;
      value += Number(row.position.yes) / 1e7 * price + Number(row.position.no) / 1e7 * (1 - price);
    }
    series.push({ t: time, value: usePnl ? value - cost : value });
  }
  return series;
}

const statusLabel: Record<PositionMark["status"], string> = {
  open: "Open", won: "Won", lost: "Lost", void: "Refund", claimed: "Collected",
};

function PositionCard({ row, history }: { row: PositionRow; history: PricePoint[] }) {
  const category = marketCategory(row.market.metadata?.category ?? undefined);
  const change = row.mark.pnl;
  const tone = pnlClass(change);
  const image = row.market.metadata?.image;
  return <article className={"position-card glossy " + tone}>
    <div className="position-topline">
      <span className="category-badge">{category.label}</span>
      <span className={"position-status " + row.mark.status}>{statusLabel[row.mark.status]}</span>
    </div>
    <div className="position-main">
      {image ? <img src={image} alt="" loading="lazy" className="position-thumb" /> : <span className="position-thumb placeholder"><Layers3 size={20} /></span>}
      <div className="position-copy">
        <h3><Link href={"/markets/" + row.market.id}>{row.market.terms.question}</Link></h3>
        <p>{row.market.kind === "Amm" ? "Traded shares" : "Pooled prediction"} · {compactUsd(row.market.metadata?.volume24hr) ?? "Live"} 24h vol</p>
      </div>
    </div>
    <div className="position-odds" aria-label={`Yes ${Math.round(row.mark.yesPrice * 100)} cents, No ${Math.round(row.mark.noPrice * 100)} cents`}>
      <div><span>Yes {Math.round(row.mark.yesPrice * 100)}¢</span><span>No {Math.round(row.mark.noPrice * 100)}¢</span></div>
      <div className="position-split"><span style={{ width: row.mark.yesPrice * 100 + "%" }} /><i style={{ width: row.mark.noPrice * 100 + "%" }} /></div>
    </div>
    <div className="position-metrics">
      <div><span>Position</span><strong>{row.market.kind === "Amm"
        ? [row.position.yes ? formatUsdc(row.position.yes) + " Yes" : "", row.position.no ? formatUsdc(row.position.no) + " No" : ""].filter(Boolean).join(" · ")
        : formatUsdc(row.position.yes + row.position.no) + " staked"}</strong></div>
      <div><span>Mark value</span><strong>{formatUsdc(row.mark.value)} <small>USDC</small></strong></div>
      <div className={tone}><span>P&amp;L</span><strong>{change === undefined ? <small className="pending-cost">Cost basis starts with your next trade</small> : <>
        {tone === "up" ? <TrendingUp size={15} /> : tone === "down" ? <TrendingDown size={15} /> : null}
        {signed(change)} <small>USDC{row.mark.pnlPercent !== undefined ? ` · ${row.mark.pnlPercent > 0 ? "+" : ""}${row.mark.pnlPercent.toFixed(1)}%` : ""}</small>
      </>}</strong></div>
    </div>
    <div className="position-footer">
      <Sparkline points={history} positive={change === undefined || change >= 0n} label="Position price history" />
      <div className="position-actions">
        <Link className="button compact" href={"/markets/" + row.market.id}>{row.mark.status === "won" || row.mark.status === "void" ? "Collect" : "Trade"} <ArrowRight size={14} /></Link>
        <Link className="icon-link" href={"/markets/" + row.market.id} aria-label={"Open " + row.market.terms.question}><ArrowUpRight size={15} /></Link>
      </div>
    </div>
  </article>;
}

export function PositionsGrid({ rows, histories }: { rows: PositionRow[]; histories?: Record<string, PricePoint[]> }) {
  return <div className="position-grid">{rows.map(row => <PositionCard key={row.market.id} row={row} history={histories?.[row.market.id] ?? []} />)}</div>;
}

export function PositionsPage() {
  const { owner, connect, account, walletMode } = useSession();
  const { positions, loaded, incomplete, error, refresh, portfolioError, refreshPortfolio } = usePositions();
  const histories = usePortfolioHistory(positions);
  const [filter, setFilter] = useState<"All" | "Open" | "Settled">("All");
  const known = positions.filter(row => row.mark.pnl !== undefined);
  const costKnown = known.length > 0;
  const allCostKnown = positions.length > 0 && positions.every(row => row.mark.pnl !== undefined || row.mark.status === "claimed");
  const value = positions.reduce((sum, row) => sum + row.mark.value, 0n);
  const cost = positions.reduce((sum, row) => sum + (row.mark.cost ?? 0n), 0n);
  const pnl = costKnown ? known.reduce((sum, row) => sum + (row.mark.pnl ?? 0n), 0n) : undefined;
  const series = buildSeries(positions, histories, allCostKnown);
  const rows = positions.filter(row => filter === "All" || (filter === "Open" ? row.mark.status === "open" : row.mark.status !== "open"));

  if (!owner) return <>
    <div className="page-heading"><div><span className="eyebrow">YOUR BOOK</span><h1>Positions</h1>
      <p>Connect your account to see every open share, mark value, and P&amp;L in one place.</p></div></div>
    <section className="empty-state premium-empty"><BarChart3 size={30} /><h2>Your positions, beautifully tracked</h2>
      <p>Live mark value, cost basis, P&amp;L history, and one-tap access to collect.</p>
      <button className="button primary" onClick={() => void connect()}><Wallet size={16} /> Connect account</button></section>
  </>;

  return <>
    <div className="page-heading positions-heading"><div><span className="eyebrow">YOUR BOOK · {walletMode === "passkey" ? "PASSKEY ACCOUNT" : "STELLAR ACCOUNT"}</span>
      <h1>Positions</h1><p>Every market you hold, marked to the live probability and your own entry.</p></div>
      <div className="portfolio-heading-actions"><Link className="button" href="/portfolio"><Wallet size={15} /> Portfolio</Link>
        <Link className="button" href="/activity">Activity <ArrowRight size={15} /></Link></div></div>
    {error && <p className="inline-error" role="alert">{error} <button className="text-link plain-button" onClick={refresh}>Try again</button></p>}
    {portfolioError && <p className="inline-error" role="alert">{portfolioError} <button className="text-link plain-button" onClick={refreshPortfolio}>Try again</button></p>}
    {incomplete && <p className="subtle">Some positions are still syncing from Stellar. We’ll retry automatically.</p>}
    <section className="pnl-hero glossy">
      <div className="pnl-hero-copy">
        <span className="eyebrow">TOTAL MARK VALUE</span>
        <strong>{formatUsdc(value)} <small>USDC</small></strong>
        <div className="pnl-summary">
          <span className={pnlClass(pnl)}>{pnl === undefined ? "P&L pending" : `${signed(pnl)} USDC`}</span>
          <span>{costKnown ? `${formatUsdc(cost)} invested` : "Your next trade starts cost tracking"}</span>
          <span>{positions.filter(row => row.mark.status === "open").length} open · {positions.length} total</span>
        </div>
      </div>
      <div className="pnl-hero-side"><div className="pnl-account"><span>Available</span><strong>{account ? formatUsdc(account.balance) : "—"} <small>USDC</small></strong></div>
        <Link className="button" href="/portfolio?view=add">Add funds</Link></div>
    </section>
    <section className="panel pnl-chart-panel glossy">
      <div className="section-head"><div><span className="eyebrow">PERFORMANCE</span><h2>{allCostKnown ? "P&L over the last week" : "Position value over the last week"}</h2></div>
        <span className="subtle">Cost basis synced from verified Stellar trades</span></div>
      <ValueChart points={series} label={allCostKnown ? "P&L" : "Value"} format={value => (allCostKnown ? (value >= 0 ? "+" : "-") : "") + "$" + Math.abs(value).toFixed(2)} />
    </section>
    <div className="board-toolbar position-toolbar"><div className="filters" aria-label="Filter positions">
      {(["All", "Open", "Settled"] as const).map(value => <button key={value} className={filter === value ? "selected" : ""}
        aria-pressed={filter === value} onClick={() => setFilter(value)}>{value}</button>)}
    </div><span className="subtle">{rows.length} {rows.length === 1 ? "position" : "positions"}</span></div>
    {!loaded && <div className="position-grid">{[0, 1, 2].map(index => <article key={index} className="position-card glossy skeleton-card"><div className="skeleton-line short" /><div className="skeleton-line title" /><div className="skeleton-line" /><div className="skeleton-bar" /></article>)}</div>}
    {loaded && !rows.length && <section className="empty-state"><BarChart3 size={28} /><h2>{positions.length ? "No positions in this view" : "No positions yet"}</h2>
      <p>{positions.length ? "Switch the filter to see your settled or open positions." : "Take a side on a market and your position will appear here with live P&L."}</p>
      <Link className="button primary" href="/markets">Browse markets <ArrowRight size={15} /></Link></section>}
    {!!rows.length && <PositionsGrid rows={rows} histories={histories} />}
  </>;
}

export function PositionsPreview() {
  const { positions, loaded } = usePositions();
  const value = positions.reduce((sum, row) => sum + row.mark.value, 0n);
  const known = positions.filter(row => row.mark.pnl !== undefined);
  const pnl = known.length ? known.reduce((sum, row) => sum + (row.mark.pnl ?? 0n), 0n) : undefined;
  return <section className="panel portfolio-preview glossy">
    <div className="section-head"><div><span className="eyebrow">YOUR BOOK</span><h2>Positions</h2></div>
      <Link className="text-link" href="/positions">Open positions <ArrowRight size={14} /></Link></div>
    {!loaded && <p className="subtle" role="status">Reading your positions…</p>}
    {loaded && !positions.length && <p className="subtle">Your first trade will appear here with live mark value and P&amp;L.</p>}
    {!!positions.length && <>
      <div className="preview-metrics"><div><span>Mark value</span><strong>{formatUsdc(value)} <small>USDC</small></strong></div>
        <div className={pnlClass(pnl)}><span>P&amp;L</span><strong>{pnl === undefined ? "Pending" : signed(pnl) + " USDC"}</strong></div></div>
      <div className="preview-positions">{positions.slice(0, 3).map(row => <Link key={row.market.id} href={"/markets/" + row.market.id}>
        <span>{row.market.terms.question}</span><strong>{formatUsdc(row.mark.value)} USDC</strong></Link>)}</div>
    </>}
  </section>;
}
