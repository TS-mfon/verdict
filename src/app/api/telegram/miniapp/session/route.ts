import { StrKey } from "@stellar/stellar-sdk";
import { BodyTooLarge, readBoundedText } from "../../../../../lib/bounded-body.ts";
import { publicProfile } from "../../../../../lib/profile.ts";
import { publicConfig } from "../../../../../lib/server-config.ts";
import { bindSharedVault, sharedJournal } from "../../../../../server/shared-journal.ts";
import { TelegramInitDataError, verifyTelegramInitData } from "../../../../../server/telegram-webapp.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;

function errorResponse(message: string, status: number, code?: string) {
  return Response.json(code ? { error: message, code } : { error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  if (!token) return errorResponse("Telegram is not configured on this deployment.", 503, "telegram-unconfigured");
  let initData = "";
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    const body = JSON.parse(text) as { initData?: unknown };
    initData = typeof body?.initData === "string" ? body.initData : "";
  } catch (error) {
    return errorResponse(error instanceof BodyTooLarge ? "The request is too large." : "Check the request and try again.",
      error instanceof BodyTooLarge ? 413 : 400);
  }
  if (!initData) return errorResponse("Open this page from inside Telegram.", 400, "init-data-missing");
  let auth;
  try {
    auth = verifyTelegramInitData(initData, token);
  } catch (error) {
    if (error instanceof TelegramInitDataError) {
      const status = error.code === "invalid-signature" ? 401 : error.code === "wrong-chat" ? 403 : 400;
      return errorResponse(error.message, status, error.code);
    }
    return errorResponse("Telegram sign-in could not be verified.", 400, "malformed");
  }
  const { vault } = publicConfig();
  if (!vault) return errorResponse("The Stellar vault is not configured.", 503, "vault-unconfigured");
  try {
    const journal = sharedJournal();
    await bindSharedVault(journal, vault);
    const profile = await journal.getProfileByTelegram(String(auth.user.id));
    if (!profile) {
      return errorResponse("Link Telegram from Verdict Settings first, then reopen this Mini App.", 404, "not-linked");
    }
    return Response.json({
      owner: profile.owner,
      profile: publicProfile(profile),
      config: publicConfig(),
      canWithdrawWithPasskey: StrKey.isValidContract(profile.owner),
      telegram: { id: auth.user.id, username: auth.user.username, firstName: auth.user.first_name },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Telegram Mini App session unavailable.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return errorResponse("Your Verdict account is temporarily unavailable. Try again shortly.", 503, "unavailable");
  }
}
