export const CONFIRMATION_WINDOW_MS = 60_000;
export const CONFIRMATION_GLOBAL_MAX = 120;
export const CONFIRMATION_KEY_MAX = 30;
export const CONFIRMATION_MAX_IN_FLIGHT = 8;

export type ConfirmationTicket =
  | { allowed: true }
  | { allowed: false; reason: "busy" | "key" | "global"; retryAfter: number };

type KeyBucket = { count: number; resetAt: number };

/**
 * Bounds unauthenticated publication confirmations before they reach Stellar
 * RPC. Headers may be spoofed, so the global bucket is the hard ceiling.
 */
export class ConfirmationLimiter {
  private readonly keys = new Map<string, KeyBucket>();
  private global: number[] = [];
  private inFlight = 0;

  reserve(key: string, now = Date.now()): ConfirmationTicket {
    for (const [candidate, bucket] of this.keys) {
      if (bucket.resetAt <= now) this.keys.delete(candidate);
    }
    this.global = this.global.filter(at => now - at < CONFIRMATION_WINDOW_MS);
    if (this.inFlight >= CONFIRMATION_MAX_IN_FLIGHT) return { allowed: false, reason: "busy", retryAfter: 3 };
    if (this.global.length >= CONFIRMATION_GLOBAL_MAX) return { allowed: false, reason: "global", retryAfter: 10 };
    const bucket = this.keys.get(key) ?? { count: 0, resetAt: now + CONFIRMATION_WINDOW_MS };
    if (bucket.count >= CONFIRMATION_KEY_MAX) {
      return { allowed: false, reason: "key", retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000)) };
    }
    this.inFlight += 1;
    this.global.push(now);
    this.keys.set(key, { count: bucket.count + 1, resetAt: bucket.resetAt });
    return { allowed: true };
  }

  release() {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  reset() {
    this.keys.clear();
    this.global = [];
    this.inFlight = 0;
  }
}

export const confirmationLimiter = new ConfirmationLimiter();
