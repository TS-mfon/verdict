import { useSyncExternalStore } from "react";

const storageKey = "verdict-watchlist";
const empty: string[] = [];
let cache: string[] | undefined;
let bound = false;
const listeners = new Set<() => void>();

function valid(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && /^[1-9][0-9]{0,19}$/.test(item));
}

function notify() {
  for (const listener of listeners) listener();
}

function bindStorage() {
  if (bound || typeof window === "undefined") return;
  bound = true;
  window.addEventListener("storage", event => {
    if (event.key !== storageKey) return;
    cache = undefined;
    notify();
  });
}

export function readWatchlist(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage) {
  try {
    const value: unknown = JSON.parse(storage?.getItem(storageKey) ?? "[]");
    return valid(value) ? [...new Set(value)] : [];
  } catch {
    return [];
  }
}

export function watchedMarketIds() {
  if (typeof window === "undefined") return empty;
  bindStorage();
  cache ??= readWatchlist();
  return cache;
}

export function toggleWatchedMarket(id: string) {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return watchedMarketIds();
  const current = watchedMarketIds();
  const next = current.includes(id) ? current.filter(value => value !== id) : [...current, id];
  cache = next;
  try { window.localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* browsing without storage */ }
  notify();
  return next;
}

function subscribe(listener: () => void) {
  bindStorage();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWatchlist() {
  const ids = useSyncExternalStore(subscribe, watchedMarketIds, () => empty);
  return { ids, watching: new Set(ids), toggle: toggleWatchedMarket };
}
