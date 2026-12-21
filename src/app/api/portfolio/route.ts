import { StrKey } from "@stellar/stellar-sdk";
import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { publicConfig } from "../../../lib/server-config.ts";
import { JournalDeploymentMismatch } from "../../../server/journal.ts";
import { readPortfolio, syncPortfolioTrade, TradeLookupError } from "../../../server/portfolio.ts";
import { bindSharedVault, sharedJournal } from "../../../server/shared-journal.ts";
import { TradeVerificationError } from "../../../server/trade-verification.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;

function validOwner(value: string) {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

function unavailable(error: unknown) {
  console.error("Portfolio ledger unavailable.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
  return Response.json({ error: "Portfolio history is temporarily unavailable. Try again shortly." }, { status: 503 });
}

export async function GET(request: Request) {
  const owner = new URL(request.url).searchParams.get("owner")?.trim() ?? "";
  if (!validOwner(owner)) return Response.json({ error: "Provide a valid Stellar account or smart account." }, { status: 400 });
  const { vault } = publicConfig();
  if (!vault) return Response.json({ error: "The Stellar vault is not configured." }, { status: 503 });
  try {
    const journal = sharedJournal();
    await bindSharedVault(journal, vault);
    const { trades, costBook } = await readPortfolio(journal, owner);
    return Response.json({ owner, vault, trades, costBook }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof JournalDeploymentMismatch) return Response.json({ error: error.message }, { status: 503 });
    return unavailable(error);
  }
}

export async function POST(request: Request) {
  let body: { owner?: unknown; txHash?: unknown };
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    body = JSON.parse(text) as { owner?: unknown; txHash?: unknown };
  } catch (error) {
    return Response.json({ error: error instanceof BodyTooLarge ? "The request is too large." : "Check the request and try again." },
      { status: error instanceof BodyTooLarge ? 413 : 400 });
  }
  const owner = typeof body?.owner === "string" ? body.owner.trim() : "";
  const txHash = typeof body?.txHash === "string" ? body.txHash.trim().replace(/^0x/i, "").toLowerCase() : "";
  if (!validOwner(owner)) return Response.json({ error: "Provide a valid Stellar account or smart account." }, { status: 400 });
  if (!/^[a-f0-9]{64}$/.test(txHash)) return Response.json({ error: "Provide a valid Stellar transaction hash." }, { status: 400 });
  const config = publicConfig();
  if (!config.vault) return Response.json({ error: "The Stellar vault is not configured." }, { status: 503 });
  try {
    const journal = sharedJournal();
    await bindSharedVault(journal, config.vault);
    const result = await syncPortfolioTrade(journal, { owner, txHash, vault: config.vault, operator: config.operator });
    return Response.json({
      owner, vault: config.vault, trade: result.trade, created: result.created,
      trades: result.trades, costBook: result.costBook,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof JournalDeploymentMismatch) return Response.json({ error: error.message }, { status: 503 });
    if (error instanceof TradeLookupError) {
      return Response.json({ error: error.message }, { status: error.kind === "not-found" ? 404 : 503 });
    }
    if (error instanceof TradeVerificationError) {
      const status = error.code === "not-found" ? 404 : error.code === "failed-transaction" ? 422 : 400;
      return Response.json({ error: error.message, code: error.code }, { status });
    }
    return unavailable(error);
  }
}
