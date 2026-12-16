import { parseHistoryRange } from "../../../../../lib/history.ts";
import { publicConfig } from "../../../../../lib/server-config.ts";
import { bindSharedVault, sharedJournal } from "../../../../../server/shared-journal.ts";
import { loadMarketHistory, snapshotMarket } from "../../../../../server/market-history.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return Response.json({ error: "Unknown market." }, { status: 400 });
  const range = parseHistoryRange(new URL(request.url).searchParams.get("range"));
  const { vault } = publicConfig();
  if (!vault) return Response.json({ error: "The Stellar vault is not configured." }, { status: 503 });
  try {
    const journal = sharedJournal();
    await bindSharedVault(journal, vault);
    const metadata = (await journal.listMarketMetadata()).find(row => row.marketId === id) ?? snapshotMarket(id)?.metadata;
    if (!metadata) return Response.json({ points: [], source: "stored", range }, {
      headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=240" },
    });
    const result = await loadMarketHistory(journal, metadata, range);
    return Response.json({ ...result, range }, {
      headers: { "Cache-Control": "public, s-maxage=90, stale-while-revalidate=300" },
    });
  } catch {
    const metadata = snapshotMarket(id)?.metadata;
    const result = metadata ? await loadMarketHistory(null, metadata, range) : { points: [], source: "stored" as const };
    return Response.json({ ...result, range }, {
      headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120" },
    });
  }
}
