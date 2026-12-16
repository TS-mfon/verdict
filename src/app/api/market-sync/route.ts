import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { publicConfig } from "../../../lib/server-config.ts";
import { dispatchMarketSync } from "../../../server/wake.ts";
import { wakeLimiter } from "../../../server/wake-limiter.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1_024;

export async function POST(request: Request) {
  const config = publicConfig();
  const key = (request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim() || "anonymous").slice(0, 128);
  let owner = "";
  let limit: number | undefined;
  let force = false;
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES, AbortSignal.any([request.signal, AbortSignal.timeout(4_000)]));
    const body = text ? JSON.parse(text) as { owner?: unknown; limit?: unknown; force?: unknown } : {};
    owner = typeof body.owner === "string" ? body.owner.trim() : "";
    if (typeof body.limit === "number" && Number.isInteger(body.limit)) limit = body.limit;
    force = body.force === true;
  } catch (error) {
    return error instanceof BodyTooLarge
      ? Response.json({ queued: false, error: "The sync request is too large." }, { status: 413 })
      : Response.json({ queued: false, error: "Invalid sync request." }, { status: 400 });
  }
  if (!config.curator || owner !== config.curator) {
    return Response.json({ queued: false, error: "Connect the configured curator wallet to sync markets." }, { status: 403 });
  }
  const claim = wakeLimiter.check("market-sync:" + key);
  if (claim.status !== "allowed") {
    return Response.json({ queued: false, scheduled: true, reason: claim.status }, {
      status: claim.status === "duplicate" ? 202 : 429,
      headers: "retryAfter" in claim ? { "Retry-After": String(claim.retryAfter) } : undefined,
    });
  }
  const result = await dispatchMarketSync({
    repository: process.env.GITHUB_REPOSITORY ?? "",
    token: process.env.GITHUB_DISPATCH_TOKEN ?? "",
    limit,
    force,
  }).catch(() => ({ dispatched: false as const, reason: "dispatch-failed" }));
  if (!result.dispatched) {
    wakeLimiter.release("market-sync:" + key);
    return Response.json({ queued: false, scheduled: true, reason: "dispatch-unavailable" }, { status: 202 });
  }
  wakeLimiter.recordDispatch();
  return Response.json({ queued: true }, { status: 202 });
}
