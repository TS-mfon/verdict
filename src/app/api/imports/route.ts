import { SourceUnavailable, FeedThrottle } from "../../../lib/source.ts";
import { fetchMarketImport, listPolymarketImports } from "../../../lib/imports.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const source = url.searchParams.get("source");
  const id = url.searchParams.get("id") ?? "";
  if (source !== "polymarket" && source !== "kalshi") {
    return Response.json({ error: "Choose Polymarket or Kalshi." }, { status: 400 });
  }
  try {
    if (source === "polymarket" && !id) {
      const version = url.searchParams.get("version");
      if (version !== "v1" && version !== "v2") return Response.json({ error: "Choose Polymarket V1 or V2." }, { status: 400 });
      return Response.json(await listPolymarketImports(version));
    }
    return Response.json(await fetchMarketImport(source, id));
  } catch (error) {
    if (error instanceof FeedThrottle) return Response.json({ error: error.message }, {
      status: 429, headers: { "Retry-After": String(error.retryAfter) },
    });
    if (error instanceof SourceUnavailable) {
      console.warn("Market import source was unavailable.", error.message);
      return Response.json({ error: error.message }, { status: 502 });
    }
    return Response.json({ error: error instanceof Error ? error.message : "Market import failed." }, { status: 400 });
  }
}
