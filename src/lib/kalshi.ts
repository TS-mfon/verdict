import { readFeedJson } from "./gamma.ts";
import { FeedThrottle, SourceUnavailable } from "./source.ts";

const CACHE_TTL_MS = 60_000;
const MAX_CACHED = 64;
const MAX_IN_FLIGHT = 4;
const REQUEST_GAP_MS = 250;
const ORIGIN = "https://api.elections.kalshi.com";

export class KalshiThrottle extends FeedThrottle {
  constructor(readonly retryAfter: number) {
    super(retryAfter, "Kalshi asked us to slow down. Try again in " + retryAfter + " seconds.");
  }
}

function retryDelay(header: string | null, now: number) {
  if (header === null) return 5_000;
  const seconds = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - now;
  return Number.isSafeInteger(seconds) ? Math.max(1_000, seconds) : 5_000;
}

export class KalshiFeed {
  private readonly cache = new Map<string, { value: unknown; until: number }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private nextRequestAt = 0;
  private cooldownUntil = 0;

  constructor(
    private readonly fetcher = fetch,
    private readonly now = Date.now,
    private readonly wait = (delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay)),
  ) {}

  async read(url: string): Promise<unknown> {
    const cached = this.cache.get(url);
    if (cached && this.now() < cached.until) {
      this.cache.delete(url);
      this.cache.set(url, cached);
      return cached.value;
    }
    this.cache.delete(url);
    const pending = this.inFlight.get(url);
    if (pending) return pending;
    this.checkCooldown();
    if (this.inFlight.size >= MAX_IN_FLIGHT) throw new KalshiThrottle(2);
    const request = this.load(url);
    this.inFlight.set(url, request);
    try {
      const value = await request;
      if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(url, { value, until: this.now() + CACHE_TTL_MS });
      return value;
    } finally {
      this.inFlight.delete(url);
    }
  }

  private checkCooldown() {
    const seconds = Math.ceil((this.cooldownUntil - this.now()) / 1_000);
    if (seconds > 0) throw new KalshiThrottle(seconds);
  }

  private async load(url: string) {
    const endpoint = new URL(url);
    if (endpoint.origin !== ORIGIN) throw new Error("Use the Kalshi market API.");
    const now = this.now();
    const start = Math.max(now, this.nextRequestAt);
    this.nextRequestAt = start + REQUEST_GAP_MS;
    if (start > now) await this.wait(start - now);
    this.checkCooldown();
    let response: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await this.fetcher(url, {
          headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        break;
      } catch {
        if (attempt === 2) throw new SourceUnavailable();
        await this.wait(500 * (attempt + 1));
        this.checkCooldown();
      }
    }
    if (!response) throw new SourceUnavailable();
    const retryAfter = response.headers.get("Retry-After");
    if (response.status === 429 || (response.status === 503 && retryAfter !== null)) {
      const observedAt = this.now();
      this.cooldownUntil = Math.max(this.cooldownUntil, observedAt + retryDelay(retryAfter, observedAt));
      await response.body?.cancel();
      this.checkCooldown();
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 500) throw new SourceUnavailable();
      throw new Error("Kalshi could not return this listing.");
    }
    return readFeedJson(response, 300_000);
  }
}

export const kalshiFeed = new KalshiFeed();
