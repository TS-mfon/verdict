export const CLOSE_WAKE_PADDING_MS = 3_000;
export const DUE_WAKE_INTERVAL_MS = 60_000;

export type CloseWakeMarket = {
  id: string;
  outcome?: string;
  state?: string;
  closesAt: number;
  resolvesAt: number;
};

export type CloseWakePlan =
  | { kind: "none" }
  | { kind: "due"; key: string; at: number }
  | { kind: "scheduled"; key: string; at: number };

/**
 * Chooses the next moment the settlement worker should be woken. Resolved,
 * settled, and terminally undetermined markets never schedule a wake. A tiny
 * padding after resolves_at lets the Stellar ledger clock and GenLayer's
 * transaction clock both pass the published resolution boundary.
 */
export function planCloseWake(markets: readonly CloseWakeMarket[], now = Date.now()): CloseWakePlan {
  const due: string[] = [];
  let nextAt: number | undefined;
  let nextId = "";
  for (const market of markets) {
    if (market.outcome || market.state === "SETTLED" || market.state === "UNDETERMINED") continue;
    const resolutionAt = Math.max(market.resolvesAt, market.closesAt) * 1_000;
    if (resolutionAt <= now) {
      due.push(market.id);
    } else if (nextAt === undefined || resolutionAt < nextAt) {
      nextAt = resolutionAt;
      nextId = market.id;
    }
  }
  if (due.length) return { kind: "due", key: "due:" + due.join(","), at: now };
  if (nextAt === undefined) return { kind: "none" };
  return { kind: "scheduled", key: "next:" + nextId + ":" + nextAt, at: nextAt + CLOSE_WAKE_PADDING_MS };
}
