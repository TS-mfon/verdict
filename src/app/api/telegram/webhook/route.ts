import { createHash, timingSafeEqual } from "node:crypto";
import { BodyTooLarge, readBoundedText } from "../../../../lib/bounded-body.ts";
import { publicConfig } from "../../../../lib/server-config.ts";
import { bindSharedVault, sharedJournal } from "../../../../server/shared-journal.ts";
import { enqueueTelegramOutbox, processQueuedTelegramUpdate } from "../../../../server/telegram-outbox.ts";
import { handleTelegramUpdate, type TelegramUpdate } from "../../../../server/telegram.ts";
import { dispatchTelegramWake, type WakeResult } from "../../../../server/wake.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_UPDATE_BYTES = 64 * 1024;

function deploymentOrigin(request: Request) {
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1") return url.origin;
    } catch {
      console.warn("Ignoring invalid APP_ORIGIN for the Telegram webhook.");
    }
  }
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim();
  const host = forwardedHost || request.headers.get("host")?.trim();
  if (host) {
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim();
    const proto = forwardedProto || (/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host) ? "http" : "https");
    return `${proto}://${host}`;
  }
  return new URL(request.url).origin;
}

function sameSecret(provided: string, expected: string) {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

async function outboxStore() {
  try {
    const journal = sharedJournal();
    const { vault } = publicConfig();
    if (vault) await bindSharedVault(journal, vault);
    return journal;
  } catch (error) {
    console.error("Telegram outbox unavailable.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return undefined;
  }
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

  const origin = deploymentOrigin(request);
  const wake = () => dispatchTelegramWake({
    repository: process.env.GITHUB_REPOSITORY ?? "",
    token: process.env.GITHUB_DISPATCH_TOKEN ?? "",
    updateId: update.update_id,
  }).catch((error: unknown): WakeResult => {
    console.warn("Telegram wake dispatch failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return { dispatched: false, reason: "dispatch-failed" };
  });

  const journal = await outboxStore();
  let dispatch: Promise<WakeResult> | undefined;
  if (journal) {
    try {
      const state = await enqueueTelegramOutbox(journal, update);
      if (state === "queued") dispatch = wake();
      await processQueuedTelegramUpdate(journal, update, { token, origin });
    } catch (error) {
      console.error("Telegram webhook outbox failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
      dispatch ??= wake();
      await handleTelegramUpdate(update, token, { origin }).catch((failure: unknown) => {
        console.error("Telegram webhook fallback failed.", failure instanceof Error ? failure.message.slice(0, 200) : "unknown");
      });
    }
  } else {
    dispatch = wake();
    await handleTelegramUpdate(update, token, { origin }).catch((failure: unknown) => {
      console.error("Telegram webhook failed.", failure instanceof Error ? failure.message.slice(0, 200) : "unknown");
    });
  }
  await dispatch;
  return Response.json({ ok: true });
}

export function GET() {
  return Response.json({ ok: true, service: "verdict-telegram-webhook" });
}
