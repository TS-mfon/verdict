import { parseHistoryRange } from "../../../../lib/history.ts";
import { publicConfig } from "../../../../lib/server-config.ts";
import { bindSharedVault, sharedJournal } from "../../../../server/shared-journal.ts";
import { loadMarketHistoryMap } from "../../../../server/market-history.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const search = new URL(request.url).searchParams;
  const ids = [...new Set((search.get("ids") ?? "").split(",").map(value => value.trim()).filter(value => /^[1-9][0-9]{0,19}$/.test(value)))].slice(0, 8);
  if (!ids.length) return Response.json({ histories: {} });
  const range = parseHistoryRange(search.get("range"));
  const { vault } = publicConfig();
  if (!vault) return Response.json({ error: "The Stellar vault is not configured." }, { status: 503 });
  try {
    const journal = sharedJournal();
    await bindSharedVault(journal, vault);
    const histories = await loadMarketHistoryMap(journal, await journal.listMarketMetadata(), ids, range);
    return Response.json({ histories, range }, {
      headers: { "Cache-Control": "public, s-maxage=90, stale-while-revalidate=300" },
    });
  } catch {
    const histories = await loadMarketHistoryMap(null, [], ids, range);
    return Response.json({ histories, range }, {
      headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=120" },
    });
  }
}
