import { createHash, timingSafeEqual } from "node:crypto";
import { BodyTooLarge, readBoundedText } from "../../../../lib/bounded-body.ts";
import { handleTelegramUpdate, type TelegramUpdate } from "../../../../server/telegram.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_UPDATE_BYTES = 64 * 1024;

function sameSecret(provided: string, expected: string) {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  if (!token || !secret) return Response.json({ ok: false }, { status: 503 });
  const provided = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!provided || !sameSecret(provided, secret)) return Response.json({ ok: false }, { status: 401 });

  let update: TelegramUpdate;
  try {
    const text = await readBoundedText(request.body, MAX_UPDATE_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    update = JSON.parse(text) as TelegramUpdate;
    if (!update || typeof update.update_id !== "number") throw new Error("Invalid update");
  } catch (error) {
    return Response.json({ ok: false }, { status: error instanceof BodyTooLarge ? 413 : 400 });
  }

  try {
    await handleTelegramUpdate(update, token, {
      origin: process.env.APP_ORIGIN?.trim() || new URL(request.url).origin,
    });
  } catch (error) {
    console.error("Telegram webhook failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
  }
  return Response.json({ ok: true });
}

export function GET() {
  return Response.json({ ok: true, service: "verdict-telegram-webhook" });
}
