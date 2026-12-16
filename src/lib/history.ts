export const HISTORY_RANGES = ["1H", "1D", "1W", "ALL"] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];
export type PricePoint = { t: number; yes: number };

export function parseHistoryRange(value: string | null | undefined): HistoryRange {
  return HISTORY_RANGES.includes(value as HistoryRange) ? value as HistoryRange : "1W";
}

export function historyStart(range: HistoryRange, now = Math.floor(Date.now() / 1_000)) {
  if (range === "ALL") return 0;
  return now - ({ "1H": 3_600, "1D": 86_400, "1W": 604_800 })[range];
}

export function historyInterval(range: HistoryRange) {
  return range === "1H" ? "1h" : range === "1D" ? "1d" : range === "1W" ? "1w" : "max";
}

export function parseExternalHistory(payload: unknown): PricePoint[] {
  if (!payload || typeof payload !== "object") return [];
  const data = "data" in payload ? payload.data : "history" in payload ? payload.history : undefined;
  if (!Array.isArray(data)) return [];
  const points: PricePoint[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const t = "timestamp" in item ? Number(item.timestamp) : "t" in item ? Number(item.t) : NaN;
    const yes = "price" in item ? Number(item.price) : "p" in item ? Number(item.p) : NaN;
    if (!Number.isFinite(t) || !Number.isFinite(yes) || yes < 0 || yes > 1) continue;
    points.push({ t: Math.floor(t), yes });
  }
  return points.sort((a, b) => a.t - b.t);
}

export function mergeHistory(...groups: PricePoint[][]): PricePoint[] {
  const byMinute = new Map<number, PricePoint>();
  for (const group of groups) {
    for (const point of group) byMinute.set(Math.floor(point.t / 60) * 60, point);
  }
  return [...byMinute.values()].sort((a, b) => a.t - b.t);
}

export function downsampleHistory(points: PricePoint[], limit = 180) {
  if (points.length <= limit) return points;
  const step = (points.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => points[Math.round(index * step)]!);
}

export function priceDelta(points: PricePoint[]) {
  if (points.length < 2) return 0;
  return points.at(-1)!.yes - points[0].yes;
}
