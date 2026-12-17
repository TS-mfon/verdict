"use client";

import { useEffect, useRef } from "react";
import { DUE_WAKE_INTERVAL_MS, planCloseWake, type CloseWakeMarket } from "../lib/close-wake.ts";
import { requestWorkerWake } from "../lib/wake.ts";

const MAX_TIMER_MS = 12 * 60 * 60 * 1_000;

/**
 * Best-effort close timer. It fires a worker wake exactly when a viewed market
 * reaches its resolution time and repeats at most once a minute while a result
 * is still pending. The GitHub Actions scan schedule and manual dispatch remain
 * the durable fallback when no browser is open.
 */
export function useMarketCloseWake(markets: readonly CloseWakeMarket[] | undefined) {
  const lastDueWake = useRef(0);
  useEffect(() => {
    if (!markets?.length) return;
    let timer: number | undefined;
    const wakeDue = () => {
      lastDueWake.current = Date.now();
      void requestWorkerWake("market-close-due", { force: true });
      timer = window.setTimeout(wakeDue, DUE_WAKE_INTERVAL_MS);
    };
    const plan = planCloseWake(markets, Date.now());
    if (plan.kind === "none") return;
    const now = Date.now();
    if (plan.kind === "due" || plan.at <= now) {
      const elapsed = now - lastDueWake.current;
      if (elapsed < DUE_WAKE_INTERVAL_MS) {
        timer = window.setTimeout(wakeDue, DUE_WAKE_INTERVAL_MS - elapsed);
      } else {
        wakeDue();
      }
      return () => { if (timer !== undefined) window.clearTimeout(timer); };
    }
    const delay = plan.at - now;
    if (delay > MAX_TIMER_MS) return;
    timer = window.setTimeout(() => {
      wakeDue();
    }, delay);
    return () => { if (timer !== undefined) window.clearTimeout(timer); };
  }, [markets]);
}
