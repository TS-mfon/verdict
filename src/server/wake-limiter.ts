export const WAKE_KEY_WINDOW_MS = 10_000;
export const WAKE_GLOBAL_WINDOW_MS = 60_000;
export const WAKE_GLOBAL_MAX = 8;
export const WAKE_MAX_KEYS = 512;

export type WakeClaim =
  | { status: "allowed" }
  | { status: "duplicate"; retryAfter: number }
  | { status: "global-limit"; retryAfter: number };

/**
 * Bounds both header-keyed retries and the total number of GitHub dispatches.
 * Client-supplied forwarding headers can be rotated, so the global bucket is
 * the security boundary; the per-key bucket only smooths duplicate callers.
 */
export class WakeLimiter {
  private recent = new Map<string, number>();
  private dispatches: number[] = [];
  private reservations = 0;

  check(key: string, now = Date.now()): WakeClaim {
    for (const [candidate, at] of this.recent) {
      if (now - at >= WAKE_KEY_WINDOW_MS) this.recent.delete(candidate);
    }
    this.dispatches = this.dispatches.filter(at => now - at < WAKE_GLOBAL_WINDOW_MS);

    const last = this.recent.get(key);
    if (last !== undefined && now - last < WAKE_KEY_WINDOW_MS) {
      return { status: "duplicate", retryAfter: Math.max(1, Math.ceil((WAKE_KEY_WINDOW_MS - (now - last)) / 1_000)) };
    }
    if (this.dispatches.length + this.reservations >= WAKE_GLOBAL_MAX) {
      const oldest = this.dispatches[0] ?? now;
      return { status: "global-limit", retryAfter: Math.max(1, Math.ceil((WAKE_GLOBAL_WINDOW_MS - (now - oldest)) / 1_000)) };
    }
    this.reservations += 1;
    if (!this.recent.has(key) && this.recent.size >= WAKE_MAX_KEYS) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    this.recent.set(key, now);
    return { status: "allowed" };
  }

  recordDispatch(now = Date.now()) {
    this.reservations = Math.max(0, this.reservations - 1);
    this.dispatches.push(now);
  }

  release(key: string) {
    this.reservations = Math.max(0, this.reservations - 1);
    this.recent.delete(key);
  }

  reset() {
    this.recent.clear();
    this.dispatches = [];
    this.reservations = 0;
  }
}

export const wakeLimiter = new WakeLimiter();
