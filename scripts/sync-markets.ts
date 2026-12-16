import { publicConfig } from "../src/lib/server-config.ts";
import { openJournal } from "../src/server/journal-store.ts";
import { syncPolymarketMarkets, type MarketSyncOptions } from "../src/server/market-sync.ts";

function flag(name: string) {
  const prefix = `--${name}=`;
  return process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length);
}

function enabled(name: string) {
  if (process.argv.includes(`--no-${name}`)) return false;
  if (process.argv.includes(`--${name}`)) return true;
  return undefined;
}

async function main() {
  const config = publicConfig();
  if (!config.vault) throw new Error("Configure NEXT_PUBLIC_STELLAR_VAULT before syncing markets.");
  const ids = (flag("ids") ?? process.env.POLYMARKET_SYNC_IDS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean);
  const limit = Number(flag("limit") ?? process.env.POLYMARKET_SYNC_LIMIT ?? "8");
  if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error("Set --limit to an integer from 1 to 40.");
  const createMissing = enabled("create") ?? process.env.MARKET_SYNC_CREATE !== "false";
  if (createMissing && !process.env.STELLAR_CURATOR_SECRET) {
    throw new Error("Set STELLAR_CURATOR_SECRET or run with --no-create to refresh metadata only.");
  }
  const staleOnly = process.argv.includes("--if-stale");
  const minIntervalMinutes = Number(flag("minutes") ?? process.env.MARKET_SYNC_MIN_INTERVAL_MINUTES ?? "55");
  if (!Number.isFinite(minIntervalMinutes) || minIntervalMinutes < 1) {
    throw new Error("Set the minimum sync interval to at least one minute.");
  }

  const journal = openJournal();
  try {
    await journal.bindVault(config.vault);
    if (staleOnly && !ids.length) {
      const metadata = await journal.listMarketMetadata();
      const newest = metadata.reduce((latest, entry) => Math.max(latest, entry.syncedAt), 0);
      const ageMinutes = newest ? (Date.now() / 1_000 - newest) / 60 : Infinity;
      if (newest && ageMinutes < minIntervalMinutes) {
        console.log(JSON.stringify({
          skipped: true,
          reason: "catalog-fresh",
          ageMinutes: Math.round(ageMinutes * 10) / 10,
          nextRunInMinutes: Math.max(0, Math.round((minIntervalMinutes - ageMinutes) * 10) / 10),
          markets: metadata.length,
        }, null, 2));
        return;
      }
    }
    const options: MarketSyncOptions = { ids, limit, createMissing };
    const summary = await syncPolymarketMarkets(journal, options);
    console.log(JSON.stringify({ ...summary, ids: ids.length ? ids : undefined, limit: ids.length ? undefined : limit }, null, 2));
    if (!summary.fetched || (summary.errors.length && !summary.updated)) process.exitCode = 1;
  } finally {
    await journal.close();
  }
}

await main();
