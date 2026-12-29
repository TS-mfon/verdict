"use client";

import {
  Bitcoin, Clapperboard, Clock3, Cpu, Globe2, Landmark, Sparkles, Star, TrendingUp, Trophy,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import type { PricePoint } from "../lib/history.ts";
import { marketCategory } from "../lib/categories.ts";
import { compactUsd, priceCents, timeUntil, type PublicMarket } from "../lib/public.ts";
import { readMarket } from "../lib/stellar.ts";
import { meaningfulMarketFigures } from "../lib/trading.ts";
import { useSession } from "./shell.tsx";

type IconComponent = ComponentType<{ size?: number; strokeWidth?: number }>;

const CATEGORY_STYLES: Record<string, { icon: IconComponent; tone: string }> = {
  politics: { icon: Landmark, tone: "politics" },
  sports: { icon: Trophy, tone: "sports" },
  crypto: { icon: Bitcoin, tone: "crypto" },
  economy: { icon: TrendingUp, tone: "economy" },
  tech: { icon: Cpu, tone: "tech" },
  culture: { icon: Clapperboard, tone: "culture" },
  world: { icon: Globe2, tone: "world" },
  other: { icon: Sparkles, tone: "other" },
};

export function categoryStyle(slug?: string) {
  return CATEGORY_STYLES[slug ?? ""] ?? CATEGORY_STYLES.other;
}

export function marketPhase(market: PublicMarket) {
  if (market.outcome) return { label: market.outcome === "VOID" ? "Voided" : market.outcome + " won", tone: "settled", open: false };
  if (market.state === "UNDETERMINED") return { label: "Undetermined", tone: "settled", open: false };
  if (Date.now() >= market.closesAt * 1000) return { label: "Reviewing", tone: "review", open: false };
  return { label: "Live", tone: "open", open: true };
}

function marketVolume(market: PublicMarket) {
  return Number(market.metadata?.volume24hr ?? market.metadata?.volume ?? 0);
}

function percent(value: number | undefined, raw?: number) {
  if (value === undefined) return "—";
  if (value === 0 && raw !== undefined && raw > 0) return "<1%";
  if (value === 100 && raw !== undefined && raw < 100) return ">99%";
  return value + "%";
}

function priceLabel(value: number | undefined, unit: string, raw?: number) {
  if (value === undefined) return "—";
  if (value === 0 && raw !== undefined && raw > 0) return "<1" + unit;
  if (value === 100 && raw !== undefined && raw < 100) return ">99" + unit;
  return value + unit;
}

function MarkIcon({ market, large = false }: { market: PublicMarket; large?: boolean }) {
  const [broken, setBroken] = useState(false);
  const style = categoryStyle(market.metadata?.category);
  const Icon = style.icon;
  useEffect(() => setBroken(false), [market.metadata?.image]);
  if (market.metadata?.image && !broken) {
    return <span className={"pm-mark-image " + style.tone + (large ? " large" : "")}>
      <img src={market.metadata.image} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
    </span>;
  }
  return <span className={"pm-mark-fallback " + style.tone + (large ? " large" : "")}><Icon size={large ? 25 : 18} /></span>;
}

function chartGeometry(points: PricePoint[], width: number, height: number, pad = 4) {
  if (!points.length) return { line: "", area: "", coords: [] as { x: number; y: number }[] };
  let low = Math.min(...points.map(point => point.yes));
  let high = Math.max(...points.map(point => point.yes));
  if (high - low < 0.025) {
    const middle = (high + low) / 2;
    low = Math.max(0, middle - 0.02);
    high = Math.min(1, middle + 0.02);
  }
  const first = points[0].t;
  const span = Math.max(1, points.at(-1)!.t - first);
  const coords = points.map(point => ({
    x: pad + (point.t - first) * (width - pad * 2) / span,
    y: pad + (1 - (point.yes - low) / (high - low)) * (height - pad * 2),
  }));
  const line = coords.map((coord, index) => `${index ? "L" : "M"}${coord.x.toFixed(2)},${coord.y.toFixed(2)}`).join(" ");
  const area = `${line} L${coords.at(-1)!.x.toFixed(2)},${height - pad} L${coords[0].x.toFixed(2)},${height - pad} Z`;
  return { line, area, coords };
}

function historyDelta(points: PricePoint[]) {
  if (points.length < 2) return undefined;
  return Math.round((points.at(-1)!.yes - points[0].yes) * 100);
}

function when(seconds: number) {
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric" }).format(seconds * 1_000);
}

export function TinySparkline({ points, width = 76, height = 30 }: { points: PricePoint[]; width?: number; height?: number }) {
  const geometry = useMemo(() => chartGeometry(points, width, height, 3), [points, width, height]);
  const delta = historyDelta(points);
  if (!geometry.line) return <svg className="pm-spark empty" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
    <path d={`M3 ${height - 6} C ${width * 0.3} ${height - 9}, ${width * 0.62} ${height - 10}, ${width - 3} ${height - 12}`} />
  </svg>;
  const tone = delta !== undefined && delta < 0 ? "down" : "up";
  return <svg className={"pm-spark " + tone} width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
    aria-label={`Yes probability path${delta !== undefined ? ", " + (delta >= 0 ? "up " : "down ") + Math.abs(delta) + " points" : ""}`}>
    <path className="pm-spark-area" d={geometry.area} />
    <path className="pm-spark-line" d={geometry.line} />
    {geometry.coords.length > 0 && <circle cx={geometry.coords.at(-1)!.x} cy={geometry.coords.at(-1)!.y} r="2.3" />}
  </svg>;
}

export function TrendChart({ points, height = 148 }: { points: PricePoint[]; height?: number }) {
  const width = 460;
  const gradientId = "pm-fill-" + useId().replaceAll(":", "");
  const [hover, setHover] = useState<number>();
  const geometry = useMemo(() => chartGeometry(points, width, height, 10), [points, height]);
  const delta = historyDelta(points);
  if (!geometry.line) return <div className="pm-trend-empty" style={{ minHeight: height }}>
    <span className="pm-trend-empty-line" />
    <p>Price history appears after the first trades.</p>
  </div>;
  const selected = hover === undefined ? undefined : geometry.coords[hover];
  const selectedPoint = hover === undefined ? undefined : points[hover];
  return <div className="pm-trend-wrap"
    onPointerMove={event => {
      const box = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - box.left) / Math.max(1, box.width) * width;
      let nearest = 0;
      for (let index = 1; index < geometry.coords.length; index += 1) {
        if (Math.abs(geometry.coords[index].x - x) < Math.abs(geometry.coords[nearest].x - x)) nearest = index;
      }
      setHover(nearest);
    }}
    onPointerLeave={() => setHover(undefined)}>
    <svg className={"pm-trend " + (delta !== undefined && delta < 0 ? "down" : "up")} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
      role="img" aria-label="Yes probability over the last week">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity=".2" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map(level => <line key={level} x1="10" x2={width - 10}
        y1={10 + level * (height - 20)} y2={10 + level * (height - 20)} className="pm-trend-grid" />)}
      <path className="pm-trend-area" fill={`url(#${gradientId})`} d={geometry.area} />
      <path className="pm-trend-line" d={geometry.line} />
      {selected && <line className="pm-trend-cursor" x1={selected.x} x2={selected.x} y1="8" y2={height - 8} />}
      {selected && <circle className="pm-trend-dot" cx={selected.x} cy={selected.y} r="5" />}
      {!selected && geometry.coords.length > 0 && <circle className="pm-trend-dot" cx={geometry.coords.at(-1)!.x}
        cy={geometry.coords.at(-1)!.y} r="4" />}
    </svg>
    {selected && selectedPoint && <div className="pm-trend-tip" style={{ left: `${Math.min(86, Math.max(14, selected.x / width * 100))}%` }}>
      <strong>{Math.round(selectedPoint.yes * 100)}%</strong><span>{when(selectedPoint.t)}</span>
    </div>}
  </div>;
}

function useLiveFigures(market: PublicMarket, enabled: boolean) {
  const { config, revision } = useSession();
  const [snapshot, setSnapshot] = useState<{ key: string; figures: ReturnType<typeof meaningfulMarketFigures>; collateral?: bigint }>();
  const phase = marketPhase(market);
  const key = [config.vault, market.id, market.termsHash, market.kind].join(":");

  useEffect(() => {
    if (!enabled || !config.vault || !phase.open) return;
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
      } finally { reading = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [config, enabled, key, market.id, market.kind, market.termsHash, phase.open, revision]);

  return snapshot?.key === key ? snapshot : undefined;
}

function useMovementFlash(value: number | undefined) {
  const [flash, setFlash] = useState<"up" | "down" | undefined>();
  const previous = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (value === undefined) return;
    const prior = previous.current;
    previous.current = value;
    if (prior === undefined || Math.abs(value - prior) < 2) return;
    setFlash(value < prior ? "down" : "up");
    const timer = window.setTimeout(() => setFlash(undefined), 1_000);
    return () => window.clearTimeout(timer);
  }, [value]);

  return flash;
}

export function marketDisplay(market: PublicMarket) {
  const sourceYes = priceCents(market.metadata?.yesPrice);
  const sourceNo = priceCents(market.metadata?.noPrice);
  const sourceChange = Number(market.metadata?.oneDayPriceChange);
  return { sourceYes, sourceNo, sourceChange: Number.isFinite(sourceChange) ? Math.round(sourceChange * 100) : undefined };
}

export function MarketTile({ market, history, watched, onWatch, onOpen, live = false }: {
  market: PublicMarket;
  history: PricePoint[];
  watched: boolean;
  onWatch: () => void;
  onOpen: (side?: "Yes" | "No") => void;
  live?: boolean;
}) {
  const snapshot = useLiveFigures(market, live);
  const figures = snapshot?.figures ?? null;
  const source = marketDisplay(market);
  const shownYes = figures?.yes ?? source.sourceYes;
  const shownNo = figures?.no ?? source.sourceNo;
  const phase = marketPhase(market);
  const category = market.metadata?.category ?? marketCategory(market.metadata?.category).slug;
  const label = market.metadata?.categoryLabel ?? marketCategory(category).label;
  const style = categoryStyle(category);
  const tradable = market.kind === "Amm";
  const unit = tradable ? "¢" : "%";
  const volume = compactUsd(market.metadata?.volume24hr ?? market.metadata?.volume);
  const change = figures ? undefined : source.sourceChange;
  const flash = useMovementFlash(shownYes);
  const rawYes = Number(market.metadata?.yesPrice);
  const rawYesPercent = figures || market.metadata?.yesPrice === undefined || !Number.isFinite(rawYes) ? undefined : rawYes * 100;
  const rawNoPercent = rawYesPercent === undefined ? undefined : 100 - rawYesPercent;

  function openFromKeyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") { event.preventDefault(); onOpen(); }
  }

  return <article className={"pm-card" + (flash ? " pm-flash-" + flash : "")} role="link" tabIndex={0}
    aria-label={"Open market: " + market.terms.question} onClick={event => {
      if ((event.target as HTMLElement).closest("button, a")) return;
      onOpen();
    }} onKeyDown={openFromKeyboard}>
    <div className="pm-card-head">
      <MarkIcon market={market} />
      <span className={"pm-category " + style.tone}>{label}</span>
      <span className={"pm-phase " + phase.tone}><i />{phase.label}</span>
      <button type="button" className={"pm-watch" + (watched ? " on" : "")} aria-pressed={watched}
        aria-label={(watched ? "Stop watching " : "Watch ") + market.terms.question}
        onClick={event => { event.stopPropagation(); onWatch(); }}>
        <Star size={15} fill={watched ? "currentColor" : "none"} />
      </button>
    </div>
    <h3 className="pm-card-question" title={market.terms.question}>{market.terms.question}</h3>
    <div className="pm-card-stats">
      <div className="pm-card-numbers">
        <span className="pm-yes"><strong>{percent(shownYes, rawYesPercent)}</strong> Yes</span>
        <span className="pm-no"><strong>{percent(shownNo, rawNoPercent)}</strong> No</span>
        {change !== undefined && change !== 0 && <span className={"pm-change " + (change > 0 ? "up" : "down")}>
          {change > 0 ? "+" : ""}{change}¢ 1d</span>}
      </div>
      <TinySparkline points={history} />
    </div>
    <div className="pm-card-meta">
      <span><Clock3 size={12} />{phase.open ? "Ends " + timeUntil(market.closesAt) : phase.label}</span>
      {volume && Number(market.metadata?.volume24hr ?? market.metadata?.volume ?? 0) > 0
        ? <span>{volume} vol.</span> : <span>New market</span>}
      {figures ? <span className="pm-onchain"><i />Live on-chain</span> : null}
    </div>
    {phase.open ? <div className="pm-card-sides">
      <button type="button" className="pm-side yes" onClick={event => { event.stopPropagation(); onOpen("Yes"); }}>
        <span>Buy Yes</span><strong>{priceLabel(shownYes, unit, rawYesPercent)}</strong>
      </button>
      <button type="button" className="pm-side no" onClick={event => { event.stopPropagation(); onOpen("No"); }}>
        <span>Buy No</span><strong>{priceLabel(shownNo, unit, rawNoPercent)}</strong>
      </button>
    </div> : <button type="button" className="pm-card-result" onClick={event => { event.stopPropagation(); onOpen(); }}>
      {phase.label} · View market →
    </button>}
  </article>;
}

export function FeaturedMarket({ market, history, watched, onWatch, onOpen, live = true }: {
  market: PublicMarket;
  history: PricePoint[];
  watched: boolean;
  onWatch: () => void;
  onOpen: (side?: "Yes" | "No") => void;
  live?: boolean;
}) {
  const snapshot = useLiveFigures(market, live);
  const figures = snapshot?.figures ?? null;
  const source = marketDisplay(market);
  const shownYes = figures?.yes ?? source.sourceYes;
  const shownNo = figures?.no ?? source.sourceNo;
  const phase = marketPhase(market);
  const category = market.metadata?.category ?? marketCategory(market.metadata?.category).slug;
  const label = market.metadata?.categoryLabel ?? marketCategory(category).label;
  const style = categoryStyle(category);
  const tradable = market.kind === "Amm";
  const unit = tradable ? "¢" : "%";
  const volume = compactUsd(market.metadata?.volume24hr ?? market.metadata?.volume);
  const delta = historyDelta(history) ?? source.sourceChange;
  const flash = useMovementFlash(shownYes);
  const rawYes = Number(market.metadata?.yesPrice);
  const rawYesPercent = figures || market.metadata?.yesPrice === undefined || !Number.isFinite(rawYes) ? undefined : rawYes * 100;
  const rawNoPercent = rawYesPercent === undefined ? undefined : 100 - rawYesPercent;

  return <article className={"pm-featured" + (flash ? " pm-flash-" + flash : "")}>
    <div className="pm-featured-copy">
      <div className="pm-featured-top">
        <span className="pm-featured-kicker"><i />Featured market</span>
        <span className={"pm-category " + style.tone}>{label}</span>
        <span className={"pm-phase " + phase.tone}><i />{phase.label}</span>
        <button type="button" className={"pm-watch wide" + (watched ? " on" : "")} aria-pressed={watched}
          aria-label={(watched ? "Stop watching " : "Watch ") + market.terms.question} onClick={onWatch}>
          <Star size={14} fill={watched ? "currentColor" : "none"} /> {watched ? "Watching" : "Watch"}
        </button>
      </div>
      <div className="pm-featured-question">
        <MarkIcon market={market} large />
        <h2>{market.terms.question}</h2>
      </div>
      <div className="pm-featured-odds">
        <div className="pm-featured-yes"><span>Yes</span><strong>{percent(shownYes, rawYesPercent)}</strong></div>
        <div className="pm-featured-no"><span>No</span><strong>{percent(shownNo, rawNoPercent)}</strong></div>
        <div><span>Volume</span><strong>{volume ?? "—"}</strong></div>
        <div><span>Closes</span><strong>{phase.open ? timeUntil(market.closesAt) : phase.label}</strong></div>
      </div>
      <div className="pm-featured-actions">
        {phase.open ? <>
          <button type="button" className="pm-trade-button yes" onClick={() => onOpen("Yes")}>
            <span>Buy Yes</span><strong>{priceLabel(shownYes, unit, rawYesPercent)}</strong>
          </button>
          <button type="button" className="pm-trade-button no" onClick={() => onOpen("No")}>
            <span>Buy No</span><strong>{priceLabel(shownNo, unit, rawNoPercent)}</strong>
          </button>
        </> : <button type="button" className="pm-trade-button result" onClick={() => onOpen()}>View result</button>}
        <button type="button" className="pm-view-button" onClick={() => onOpen()}>View market</button>
      </div>
      <div className="pm-featured-meta">
        <span><i className="pm-live-dot" />{figures ? "Live on-chain odds" : "Indicative source odds"}</span>
        {market.metadata?.liquidity && <span>{compactUsd(market.metadata.liquidity)} liquidity</span>}
        <span>Reviewed by GenLayer</span>
      </div>
    </div>
    <div className="pm-featured-visual">
      <div className="pm-chart-head">
        <div><span className="pm-chart-eyebrow">YES PROBABILITY · 1W</span><strong>{percent(shownYes, rawYesPercent)}</strong></div>
        {delta !== undefined && <span className={"pm-change " + (delta >= 0 ? "up" : "down")}>{delta >= 0 ? "+" : ""}{delta} pts</span>}
      </div>
      <TrendChart points={history} height={148} />
      <div className="pm-chart-axis"><span>7 days ago</span><span>Now</span></div>
    </div>
  </article>;
}

export function marketVolumeValue(market: PublicMarket) {
  return marketVolume(market);
}
