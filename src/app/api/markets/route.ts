import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { parseTerms, canonicalTerms, hashTerms, objectRecord } from "../../../lib/terms.ts";
import { publicConfig } from "../../../lib/server-config.ts";
import { assertTestnet, newStellarRpc } from "../../../lib/stellar.ts";
import { verifiedMarket, verifySignedCreation } from "../../../lib/publication.ts";
import { unstable_cache } from "next/cache";
import type { JournalStore } from "../../../server/journal-store.ts";
import { bindSharedVault, sharedJournal } from "../../../server/shared-journal.ts";
import { confirmationLimiter } from "../../../server/confirmation-limiter.ts";
import { dispatchMarketSync, dispatchWorkerTerms } from "../../../server/wake.ts";
import type { AppConfig } from "../../../lib/config.ts";
import type { PublicMarket } from "../../../lib/public.ts";
import catalogSnapshot from "../../../data/catalog-snapshot.json";
import { categorizeMarket } from "../../../lib/categories.ts";
import { after } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_PUBLICATION_BYTES = 128 * 1024;
const CATALOG_TIMEOUT_MS = 6_500;
const CATALOG_FRESH_FOR_SECONDS = 55 * 60;
let lastRefreshRequest = 0;
// A build-time snapshot keeps the first visit after a cold deployment useful
// while the shared Postgres journal wakes up. It is never used in place of a
// successful live read, and the live catalog replaces it on the next request.
const fallbackCatalog = (catalogSnapshot as unknown as PublicMarket[])
  .filter(market => market && typeof market.id === "string" && market.terms);

function withCategory(market: PublicMarket): PublicMarket {
  if (!market.metadata || market.metadata.category) return market;
  const category = categorizeMarket({
    question: market.terms.question,
    eventTitle: market.metadata.eventTitle,
    slug: market.metadata.slug,
  });
  return { ...market, metadata: { ...market.metadata, category: category.slug, categoryLabel: category.label } };
}

class CatalogTimeoutError extends Error {}

function requestStaleRefresh(markets: PublicMarket[]) {
  const newest = markets.reduce((latest, market) => Math.max(latest, market.metadata?.syncedAt ?? 0), 0);
  if (newest && Date.now() / 1_000 - newest < CATALOG_FRESH_FOR_SECONDS) return;
  if (Date.now() - lastRefreshRequest < CATALOG_FRESH_FOR_SECONDS * 1_000) return;
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_DISPATCH_TOKEN ?? "";
  if (!repository || !token) return;
  lastRefreshRequest = Date.now();
  try {
    after(async () => {
      const result = await dispatchMarketSync({ repository, token, limit: 8 })
        .catch(() => ({ dispatched: false as const, reason: "dispatch-failed" }));
      if (!result.dispatched) console.warn("Catalog refresh was not dispatched.", result.reason);
    });
  } catch {
    // Direct route-handler tests and non-request invocations cannot schedule
    // post-response work; the next real request will try again.
    lastRefreshRequest = 0;
  }
}

function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CatalogTimeoutError("Catalog read timed out.")), milliseconds);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

function clientKey(request: Request) {
  return (request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim()
    || request.headers.get("x-real-ip")?.trim()
    || "anonymous").slice(0, 128);
}

async function withJournal<T>(vault: string, operation: (journal: JournalStore) => Promise<T>): Promise<T> {
  const journal = sharedJournal();
  await bindSharedVault(journal, vault);
  return operation(journal);
}

async function loadMarketCatalog(vault: string) {
  return withJournal(vault, async journal => {
    const [rows, metadata] = await Promise.all([journal.listMarkets(), journal.listMarketMetadata()]);
    const terms = await journal.getTermsMany(rows.map(row => row.termsHash));
    const live = new Map(metadata.map(entry => [entry.marketId, entry]));
    return rows.map(row => {
      const canonical = terms.get(row.termsHash);
      if (!canonical) return undefined;
      try { return { ...row, terms: parseTerms(JSON.parse(canonical)), metadata: live.get(row.id) }; }
      catch {
        console.warn("Market %s has invalid stored terms.", row.id);
        return undefined;
      }
    }).filter(value => value !== undefined);
  });
}

const cachedMarketCatalog = unstable_cache(loadMarketCatalog, ["verdict-market-catalog"], {
  revalidate: 60,
  tags: ["market-catalog"],
});

function journalUnavailable(error?: unknown) {
  const source = error instanceof Error ? error : undefined;
  const code = source && "code" in source ? String((source as Error & { code?: unknown }).code ?? "") : "";
  const detail = (source?.message ?? "")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[database]")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\s+/g, " ")
    .slice(0, 240);
  console.error("The market service could not open or update its Stellar journal.",
    JSON.stringify({ name: source?.name, code, detail }));
  return Response.json({ error: "Markets are temporarily unavailable. Try again shortly." }, { status: 503 });
}

export async function GET() {
  const { vault } = publicConfig();
  if (!vault) return Response.json({ error: "The Stellar vault is not configured." }, { status: 503 });
  const isProduction = process.env.NODE_ENV === "production";
  let markets: PublicMarket[];
  let snapshot = false;
  try {
    markets = await within(isProduction ? cachedMarketCatalog(vault) : loadMarketCatalog(vault), CATALOG_TIMEOUT_MS);
  } catch (error) {
    if (!fallbackCatalog.length) return journalUnavailable(error);
    snapshot = true;
    markets = fallbackCatalog;
    console.warn("Serving the bundled market snapshot while the journal recovers.",
      error instanceof CatalogTimeoutError ? "timeout" : "journal-error");
  }
  markets = markets.map(withCategory);
  requestStaleRefresh(markets);
  const maxAge = snapshot ? 10 : 30;
  const staleWhileRevalidate = snapshot ? 120 : 300;
  return Response.json(markets, {
    headers: {
      "Cache-Control": `public, s-maxage=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`,
      "CDN-Cache-Control": `public, s-maxage=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`,
      "Vercel-CDN-Cache-Control": `public, s-maxage=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`,
      "X-Verdict-Catalog": snapshot ? "snapshot" : "live",
    },
  });
}

async function readPublication(request: Request) {
  try {
    const body = await readBoundedText(request.body, MAX_PUBLICATION_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    const data = objectRecord(JSON.parse(body));
    const terms = parseTerms(data.terms);
    const { txHash, envelope, staged } = data;
    if (typeof txHash !== "string" || !/^[a-f0-9]{64}$/.test(txHash)
      || (envelope !== undefined && (typeof envelope !== "string" || !envelope || envelope.length > 64_000))
      || (staged !== undefined && typeof staged !== "boolean")) {
      throw new Error("Invalid publication proof.");
    }
    return { terms, txHash, envelope, staged: staged === true, hash: await hashTerms(terms) };
  } catch (error) {
    return error instanceof BodyTooLarge
      ? Response.json({ error: "The market terms are too large." }, { status: 413 })
      : Response.json({ error: "Check the market terms and Stellar approval." }, { status: 400 });
  }
}

type Publication = Exclude<Awaited<ReturnType<typeof readPublication>>, Response>;

async function relayTerms(termsHash: string, terms: string) {
  const result = await dispatchWorkerTerms({
    repository: process.env.GITHUB_REPOSITORY ?? "",
    token: process.env.GITHUB_DISPATCH_TOKEN ?? "",
    termsHash,
    terms,
  }).catch((error: unknown) => {
    console.warn("Terms relay failed.", error instanceof Error ? error.message : error);
    return { dispatched: false as const, reason: "relay-failed" };
  });
  if (!result.dispatched) console.warn("Terms were not relayed to the settlement worker.", result.reason);
  return result.dispatched;
}

async function confirmPublication(config: AppConfig, publication: Publication, key: string) {
  const { vault, curator, rpcUrl } = config;
  const { txHash, terms, hash } = publication;
  const ticket = confirmationLimiter.reserve(key);
  if (!ticket.allowed) {
    return Response.json({ error: "Stellar confirmation is busy. Try again shortly." }, { status: 429, headers: { "Retry-After": "5" } });
  }
  try {
    try {
      const existing = await withJournal(vault, async journal =>
        (await journal.markets()).find(market => market.sourceTxHash === txHash && market.termsHash === hash));
      if (existing) return Response.json({ id: existing.id, relayed: await relayTerms(hash, canonicalTerms(terms)) });
    } catch (error) { return journalUnavailable(error); }
    let receipt;
    try {
      const client = newStellarRpc(process.env.STELLAR_RPC_URL || rpcUrl);
      await assertTestnet(client);
      receipt = await client.getTransaction(txHash);
    } catch {
      return Response.json({ error: "Stellar confirmation is temporarily unavailable." }, { status: 503 });
    }
    if (receipt.status === "NOT_FOUND") return Response.json({ error: "Wait for the market creation transaction to confirm." }, { status: 409 });
    if (receipt.status !== "SUCCESS") return Response.json({ error: "Stellar did not create this market." }, { status: 400 });

    let market;
    try { market = verifiedMarket(receipt, txHash, vault, curator, terms, hash); }
    catch { return Response.json({ error: "The Stellar receipt does not confirm these market terms." }, { status: 400 }); }
    const canonical = canonicalTerms(terms);
    try {
      await withJournal(vault, async journal => {
        await journal.putTerms(hash, canonical);
        await journal.recordConfirmedMarket(market);
      });
      return Response.json({ id: market.id, relayed: await relayTerms(hash, canonical) });
    } catch { return journalUnavailable(); }
  } finally {
    confirmationLimiter.release();
  }
}

async function stagePublication(config: AppConfig, publication: Publication, key: string) {
  const ticket = confirmationLimiter.reserve(key);
  if (!ticket.allowed) {
    return Response.json({ error: "Publication is busy. Try again shortly." }, { status: 429, headers: { "Retry-After": "5" } });
  }
  try {
    const { envelope, txHash, terms, hash } = publication;
    try { verifySignedCreation(envelope!, txHash, config.vault, config.curator, terms, hash); }
    catch { return Response.json({ error: "The Stellar approval does not match these market terms and curator." }, { status: 400 }); }
    const canonical = canonicalTerms(terms);
    try {
      await withJournal(config.vault, journal => journal.putTerms(hash, canonical));
      return Response.json({ staged: true, relayed: await relayTerms(hash, canonical) }, { status: 202 });
    } catch { return journalUnavailable(); }
  } finally {
    confirmationLimiter.release();
  }
}

export async function POST(request: Request) {
  const config = publicConfig();
  if (!config.vault || !config.curator) return Response.json({ error: "Configure the Stellar vault and curator." }, { status: 503 });
  const key = clientKey(request);
  const publication = await readPublication(request);
  if (publication instanceof Response) return publication;
  const { envelope, staged, txHash, terms, hash } = publication;
  if (staged && !envelope) {
    return Response.json({ error: "Staging requires a signed curator approval." }, { status: 400 });
  }
  if (!envelope) return confirmPublication(config, publication, key);
  return stagePublication(config, publication, key);
}
