import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { dispatchWorkerWake } from "../../../server/wake.ts";
import { wakeLimiter } from "../../../server/wake-limiter.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 2_048;
function clientKey(request: Request) {
  const value = request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim()
    || request.headers.get("x-real-ip")?.trim()
    || "anonymous";
  return value.slice(0, 128);
}

export async function POST(request: Request) {
  const now = Date.now();
  const key = clientKey(request);
  const claim = wakeLimiter.check(key, now);
  if (claim.status === "duplicate") {
    return Response.json({ queued: false, scheduled: true, reason: "recently-requested" }, { status: 202 });
  }
  if (claim.status === "global-limit") {
    return Response.json({ queued: false, scheduled: false, reason: "rate-limited" }, {
      status: 429, headers: { "Retry-After": String(claim.retryAfter) },
    });
  }

  let reason = "transaction confirmed";
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES, AbortSignal.any([request.signal, AbortSignal.timeout(4_000)]));
    if (text) {
      const body: unknown = JSON.parse(text);
      if (body && typeof body === "object" && "reason" in body && typeof body.reason === "string") reason = body.reason;
    }
  } catch (error) {
    wakeLimiter.release(key);
    if (error instanceof BodyTooLarge) {
      return Response.json({ queued: false, error: "The wake request is too large." }, { status: 413 });
    }
    return Response.json({ queued: false, error: "Invalid wake request." }, { status: 400 });
  }
  const result = await dispatchWorkerWake({
    repository: process.env.GITHUB_REPOSITORY ?? "",
    token: process.env.GITHUB_DISPATCH_TOKEN ?? "",
    reason,
  }).catch((error: unknown) => {
    console.warn("Worker wake dispatch failed.", error instanceof Error ? error.message : error);
    return { dispatched: false as const, reason: "dispatch-failed" };
  });
  if (!result.dispatched) {
    // A failed upstream call costs no Actions minutes, so it must not consume
    // capacity that a real dispatch could use. Keep the provider reason out of
    // the response; the scheduled worker remains the durable fallback.
    wakeLimiter.release(key);
    return Response.json({ queued: false, scheduled: true, reason: "dispatch-unavailable" }, { status: 202 });
  }
  wakeLimiter.recordDispatch(Date.now());
  return Response.json({ queued: true }, { status: 202 });
}
