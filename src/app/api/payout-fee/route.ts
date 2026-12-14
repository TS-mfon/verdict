import { readBoundedText } from "../../../lib/bounded-body.ts";
import { withdrawalFeeRate } from "../../../lib/cashout.ts";
import { CCTP_ROUTES } from "../../../lib/config.ts";

export const runtime = "nodejs";

type DestinationDomain = (typeof CCTP_ROUTES)[number]["domain"];
type CachedFee = { basisPoints: Promise<string>; expiresAt: number };
const FEE_UNAVAILABLE = "The transfer fee is temporarily unavailable. Try again.";
const FEE_CACHE_TTL = 30_000;
const CIRCLE_FEE_API = (process.env.CIRCLE_FEE_BASE_URL || "https://iris-api-sandbox.circle.com").replace(/\/+$/, "");
let fees: Partial<Record<DestinationDomain, CachedFee>> = {};

async function fetchBasisPoints(destination: DestinationDomain) {
  const signal = AbortSignal.timeout(4_000);
  const response = await fetch(`${CIRCLE_FEE_API}/v2/burn/USDC/fees/27/${destination}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Circle returned HTTP ${response.status}.`);
  }
  const body = await readBoundedText(response.body, 4_096, signal);

  // Preserve Circle's decimal digits before JSON parsing can round them to a Number.
  const schedule: unknown = JSON.parse(body, (key: string, value: unknown, context?: { source: string }) =>
    key === "minimumFee" && typeof value === "number" ? context?.source : value,
  );
  if (!Array.isArray(schedule)) throw new Error("Circle did not return a fee schedule.");

  const standard = schedule.filter(fee => fee?.finalityThreshold === 2000);
  const basisPoints: unknown = standard[0]?.minimumFee;
  if (standard.length !== 1 || typeof basisPoints !== "string") throw new Error("Circle did not return a valid Standard Transfer fee.");

  withdrawalFeeRate(basisPoints);
  return basisPoints;
}

function getBasisPoints(destination: DestinationDomain) {
  const cached = fees[destination];
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.basisPoints;

  const entry: CachedFee = {
    expiresAt: now + FEE_CACHE_TTL,
    basisPoints: fetchBasisPoints(destination).catch((error: unknown) => {
      if (fees[destination] === entry) fees = { ...fees, [destination]: undefined };
      console.warn(`Circle fee lookup failed for destination ${destination}.`, error instanceof Error ? error.message : error);
      throw error;
    }),
  };
  fees = { ...fees, [destination]: entry };
  return entry.basisPoints;
}

export async function GET(request: Request) {
  const selected = new URL(request.url).searchParams.getAll("destination");
  const route = CCTP_ROUTES.find(({ domain }) => String(domain) === selected[0]);
  if (selected.length !== 1 || !route) {
    return Response.json({ error: "Choose Base Sepolia or Arbitrum Sepolia." }, { status: 400 });
  }

  try {
    const basisPoints = await getBasisPoints(route.domain);
    return Response.json({ basisPoints });
  } catch {
    return Response.json({ error: FEE_UNAVAILABLE }, { status: 503 });
  }
}
