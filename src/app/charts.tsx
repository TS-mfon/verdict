"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { HISTORY_RANGES, type HistoryRange, type PricePoint } from "../lib/history.ts";

function pathFor(points: PricePoint[], width: number, height: number, pad = 4) {
  if (!points.length) return { line: "", area: "", coords: [] as { x: number; y: number; point: PricePoint }[] };
  const first = points[0].t;
  const span = Math.max(1, points.at(-1)!.t - first);
  const coords = points.map(point => ({
    x: pad + (point.t - first) * (width - pad * 2) / span,
    y: pad + (1 - point.yes) * (height - pad * 2),
    point,
  }));
  const line = coords.map((coord, index) => `${index ? "L" : "M"}${coord.x.toFixed(2)},${coord.y.toFixed(2)}`).join(" ");
  const area = `${line} L${coords.at(-1)!.x.toFixed(2)},${height - pad} L${coords[0].x.toFixed(2)},${height - pad} Z`;
  return { line, area, coords };
}

function when(seconds: number, range?: HistoryRange) {
  const date = new Date(seconds * 1_000);
  if (range === "1H") return new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  if (range === "ALL") return new Intl.DateTimeFormat("en", { month: "short", year: "2-digit" }).format(date);
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", hourCycle: "h23" }).format(date);
}

export function chartLabel(point: PricePoint | undefined, range?: HistoryRange) {
  if (!point) return "";
  return `${Math.round(point.yes * 100)}¢ · ${when(point.t, range)}`;
}

export function Sparkline({ points, width = 120, height = 36, positive = true, label }: {
  points: PricePoint[]; width?: number; height?: number; positive?: boolean; label?: string;
}) {
  const id = useId().replaceAll(":", "");
  const { line, area } = pathFor(points, width, height, 2);
  const tone = positive ? "#0b8f63" : "#c13a63";
  if (points.length < 2) return <span className="chart-empty-line" aria-hidden="true" />;
  return <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img"
    aria-label={label ?? `Price history, ${positive ? "up" : "down"} from ${points[0].yes * 100} to ${points.at(-1)!.yes * 100} cents`}>
    <defs><linearGradient id={`spark-${id}`} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stopColor={tone} stopOpacity=".28" /><stop offset="1" stopColor={tone} stopOpacity="0" />
    </linearGradient></defs>
    <path d={area} fill={`url(#spark-${id})`} />
    <path d={line} fill="none" stroke={tone} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

export function PriceChart({ points, range, height = 218, className = "", empty = "Price history is still being collected." }: {
  points: PricePoint[]; range?: HistoryRange; height?: number; className?: string; empty?: string;
}) {
  const id = useId().replaceAll(":", "");
  const [hover, setHover] = useState<number>();
  const width = 680;
  const pad = 10;
  const plotHeight = 178;
  const { line, area, coords } = useMemo(() => pathFor(points, width, plotHeight, pad), [points]);
  const selected = hover === undefined ? coords.at(-1) : coords[hover];
  const first = points[0]?.yes ?? 0;
  const last = points.at(-1)?.yes ?? 0;
  const delta = (last - first) * 100;
  if (points.length < 2) return <div className={"chart-empty " + className} style={{ minHeight: height }}>
    <span className="chart-empty-line" /><p>{empty}</p>
  </div>;
  return <figure className={"price-chart " + className}>
    <div className="chart-head">
      <div><strong>{Math.round(last * 100)}¢</strong><span className={delta >= 0 ? "up" : "down"}>{delta >= 0 ? "▲" : "▼"} {Math.abs(delta).toFixed(1)} pts</span></div>
      <span>{range ? `${range} · source-linked` : "Source-linked"}</span>
    </div>
    <div className="chart-stage" style={{ height }}
      onPointerMove={event => {
        const box = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - box.left) / box.width * width;
        let nearest = 0;
        for (let index = 1; index < coords.length; index += 1) {
          if (Math.abs(coords[index].x - x) < Math.abs(coords[nearest].x - x)) nearest = index;
        }
        setHover(nearest);
      }}
      onPointerLeave={() => setHover(undefined)}>
      <svg viewBox={`0 0 ${width} ${plotHeight + 18}`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={`area-${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={delta >= 0 ? "#0b8f63" : "#c13a63"} stopOpacity=".28" />
          <stop offset=".85" stopColor={delta >= 0 ? "#0b8f63" : "#c13a63"} stopOpacity=".02" />
        </linearGradient></defs>
        {[0.25, 0.5, 0.75].map(level => <line key={level} x1={pad} x2={width - pad} y1={pad + level * (plotHeight - pad * 2)}
          y2={pad + level * (plotHeight - pad * 2)} className="chart-grid" />)}
        <path d={area} fill={`url(#area-${id})`} />
        <path d={line} fill="none" stroke={delta >= 0 ? "#0b8f63" : "#c13a63"} strokeWidth="2.7" strokeLinejoin="round" strokeLinecap="round" />
        {selected && <>
          <line x1={selected.x} x2={selected.x} y1={pad} y2={plotHeight - pad} className="chart-crosshair" />
          <circle cx={selected.x} cy={selected.y} r="5" className="chart-dot" />
        </>}
      </svg>
      {selected && <div className="chart-tooltip" style={{ left: `${selected.x / width * 100}%` }}>
        <strong>{Math.round(selected.point.yes * 100)}¢</strong><span>{when(selected.point.t, range)}</span>
      </div>}
    </div>
    <figcaption><span>{when(points[0].t, range)}</span><span>{when(points.at(-1)!.t, range)}</span></figcaption>
  </figure>;
}

export function MarketChart({ marketId, initialRange = "1W", compact = false }: {
  marketId: string; initialRange?: HistoryRange; compact?: boolean;
}) {
  const [range, setRange] = useState<HistoryRange>(initialRange);
  const [state, setState] = useState<{ key: string; points?: PricePoint[]; error?: string }>();
  const key = marketId + ":" + range;
  const request = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const id = ++request.current;
    setState(previous => previous?.key === key ? previous : undefined);
    fetch(`/api/markets/${encodeURIComponent(marketId)}/history?range=${range}`, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        const body = await response.json().catch(() => null) as { points?: PricePoint[]; error?: string } | null;
        if (!response.ok) throw new Error(body?.error || "Price history could not load.");
        if (id === request.current) setState({ key, points: body?.points ?? [] });
      })
      .catch(error => {
        if (!controller.signal.aborted && id === request.current) setState({ key, error: error instanceof Error ? error.message : "Price history could not load." });
      });
    return () => controller.abort();
  }, [key, marketId, range]);
  const current = state?.key === key ? state : undefined;
  return <section className={"market-chart-card" + (compact ? " compact" : "")}>
    <div className="chart-title"><div><span className="eyebrow">MARKET CHART</span><h3>Yes probability</h3></div>
      <div className="chart-ranges" role="tablist" aria-label="Chart range">{HISTORY_RANGES.map(value => <button key={value}
        role="tab" aria-selected={value === range} className={value === range ? "selected" : ""} onClick={() => setRange(value)}>{value}</button>)}</div>
    </div>
    {!current && <div className="chart-loading" role="status"><span /><p>Loading price history…</p></div>}
    {current?.error && <p className="inline-error" role="alert">{current.error}</p>}
    {current?.points && <PriceChart points={current.points} range={range} />}
  </section>;
}

export type ValuePoint = { t: number; value: number };

function valuePath(points: ValuePoint[], width: number, height: number, pad = 10) {
  if (!points.length) return { line: "", area: "", coords: [] as { x: number; y: number; point: ValuePoint }[] };
  const first = points[0].t;
  const span = Math.max(1, points.at(-1)!.t - first);
  const low = Math.min(...points.map(point => point.value));
  const high = Math.max(...points.map(point => point.value));
  const spread = Math.max(0.000001, high - low);
  const coords = points.map(point => ({
    x: pad + (point.t - first) * (width - pad * 2) / span,
    y: pad + (1 - (point.value - low) / spread) * (height - pad * 2),
    point,
  }));
  const line = coords.map((coord, index) => `${index ? "L" : "M"}${coord.x.toFixed(2)},${coord.y.toFixed(2)}`).join(" ");
  const area = `${line} L${coords.at(-1)!.x.toFixed(2)},${height - pad} L${coords[0].x.toFixed(2)},${height - pad} Z`;
  return { line, area, coords };
}

export function ValueChart({ points, height = 220, format = (value: number) => value.toFixed(2), className = "", label = "Portfolio value" }: {
  points: ValuePoint[]; height?: number; format?: (value: number) => string; className?: string; label?: string;
}) {
  const id = useId().replaceAll(":", "");
  const [hover, setHover] = useState<number>();
  const width = 680;
  const plotHeight = 178;
  const { line, area, coords } = useMemo(() => valuePath(points, width, plotHeight, 10), [points]);
  const tone = points.length > 1 && points.at(-1)!.value < points[0].value ? "#c13a63" : "#0b8f63";
  if (points.length < 2) return <div className={"chart-empty " + className} style={{ minHeight: height }}>
    <span className="chart-empty-line" /><p>{label} history appears after your next trade.</p>
  </div>;
  const selected = hover === undefined ? coords.at(-1) : coords[hover];
  return <figure className={"price-chart value-chart " + className}>
    <div className="chart-head"><div><strong>{format(points.at(-1)!.value)}</strong>
      <span className={tone === "#0b8f63" ? "up" : "down"}>{label}</span></div><span>Estimated mark</span></div>
    <div className="chart-stage" style={{ height }}
      onPointerMove={event => {
        const box = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - box.left) / box.width * width;
        let nearest = 0;
        for (let index = 1; index < coords.length; index += 1) {
          if (Math.abs(coords[index].x - x) < Math.abs(coords[nearest].x - x)) nearest = index;
        }
        setHover(nearest);
      }} onPointerLeave={() => setHover(undefined)}>
      <svg viewBox={`0 0 ${width} ${plotHeight + 18}`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={`value-${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={tone} stopOpacity=".3" /><stop offset=".9" stopColor={tone} stopOpacity=".02" />
        </linearGradient></defs>
        {[0.25, 0.5, 0.75].map(level => <line key={level} x1="10" x2={width - 10} y1={10 + level * (plotHeight - 20)}
          y2={10 + level * (plotHeight - 20)} className="chart-grid" />)}
        <path d={area} fill={`url(#value-${id})`} />
        <path d={line} fill="none" stroke={tone} strokeWidth="2.7" strokeLinecap="round" strokeLinejoin="round" />
        {selected && <>
          <line x1={selected.x} x2={selected.x} y1={10} y2={plotHeight - 10} className="chart-crosshair" />
          <circle cx={selected.x} cy={selected.y} r="5" className="chart-dot" style={{ stroke: tone }} />
        </>}
      </svg>
      {selected && <div className="chart-tooltip" style={{ left: `${selected.x / width * 100}%` }}>
        <strong>{format(selected.point.value)}</strong><span>{new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", hourCycle: "h23" }).format(new Date(selected.point.t * 1_000))}</span>
      </div>}
    </div>
    <figcaption><span>{new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(points[0].t * 1_000))}</span>
      <span>{new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(points.at(-1)!.t * 1_000))}</span></figcaption>
  </figure>;
}
