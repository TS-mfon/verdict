import type { MarketTerms } from "./terms.ts";

export type PublicMarket = {
  id: string;
  creator: string;
  kind: "Pooled" | "Amm";
  termsHash: string;
  terms: MarketTerms;
  closesAt: number;
  resolvesAt: number;
  resolveBy: number;
  state: string;
  sourceTxHash?: string;
  settlementTx?: string;
  genlayerTx?: string;
  evidenceHash?: string;
  evidence?: string;
  outcome?: "YES" | "NO" | "VOID";
  error?: string;
};

export type PublicWithdrawal = {
  id: string;
  amount: string;
  destinationDomain: number;
  sourceTxHash: string;
  state: string;
  destinationAmount?: string;
  destinationTxHash?: string;
};

export const sourceLabel = { official: "Official source", polymarket: "Polymarket", kalshi: "Kalshi" } as const;

export function displayTime(seconds: number) {
  return new Intl.DateTimeFormat("en", {
    month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZone: "UTC", timeZoneName: "short",
  }).format(seconds * 1000);
}

export function timeUntil(seconds: number, now = Date.now()) {
  const remaining = seconds * 1000 - now;
  if (remaining <= 0) return "Closed";
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return minutes + "m";
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return hours + "h";
  return Math.ceil(hours / 24) + "d";
}
