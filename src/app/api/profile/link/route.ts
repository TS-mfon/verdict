import { randomBytes } from "node:crypto";
import { BodyTooLarge, readBoundedText } from "../../../../lib/bounded-body.ts";
import { validProfileOwner } from "../../../../lib/profile.ts";
import { bindSharedVault, sharedJournal } from "../../../../server/shared-journal.ts";
import { publicConfig } from "../../../../lib/server-config.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const LINK_SECONDS = 15 * 60;

function botUsername() {
  return (process.env.TELEGRAM_BOT_USERNAME || process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || "verdictmarketbot")
    .replace(/^@/, "").trim() || "verdictmarketbot";
}

async function store() {
  const journal = sharedJournal();
  const { vault } = publicConfig();
  if (vault) await bindSharedVault(journal, vault);
  return journal;
}

export async function POST(request: Request) {
  let owner = "";
  try {
    const text = await readBoundedText(request.body, 2_048, AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]));
    const body: unknown = text ? JSON.parse(text) : {};
    owner = body && typeof body === "object" && "owner" in body && typeof body.owner === "string" ? body.owner.trim() : "";
  } catch (error) {
    return error instanceof BodyTooLarge
      ? Response.json({ error: "The link request is too large." }, { status: 413 })
      : Response.json({ error: "Invalid link request." }, { status: 400 });
  }
  if (!validProfileOwner(owner)) return Response.json({ error: "Connect a valid Stellar account first." }, { status: 400 });
  const code = randomBytes(12).toString("base64url");
  const expires = Math.floor(Date.now() / 1_000) + LINK_SECONDS;
  try {
    await (await store()).createTelegramLink(owner, code, expires);
    return Response.json({
      code,
      expires,
      url: `https://t.me/${botUsername()}?start=${encodeURIComponent("link_" + code)}`,
    });
  } catch {
    return Response.json({ error: "Telegram linking is temporarily unavailable." }, { status: 503 });
  }
}

export async function DELETE(request: Request) {
  const owner = new URL(request.url).searchParams.get("owner")?.trim() ?? "";
  if (!validProfileOwner(owner)) return Response.json({ error: "Connect a valid Stellar account first." }, { status: 400 });
  try {
    await (await store()).clearTelegramLink(owner);
    return Response.json({ ok: true });
  } catch {
    return Response.json({ error: "Telegram linking is temporarily unavailable." }, { status: 503 });
  }
}
