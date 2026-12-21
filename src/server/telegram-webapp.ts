import { createHmac, timingSafeEqual } from "node:crypto";

export type TelegramWebAppUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  is_premium?: boolean;
  photo_url?: string;
};

export type TelegramWebAppAuth = {
  user: TelegramWebAppUser;
  authDate: number;
  queryId?: string;
  chatType?: string;
  chatInstance?: string;
  startParam?: string;
};

export type InitDataErrorCode = "malformed" | "invalid-signature" | "expired" | "wrong-chat";

export class TelegramInitDataError extends Error {
  constructor(readonly code: InitDataErrorCode, message: string) {
    super(message);
  }
}

export const INIT_DATA_MAX_AGE_SECONDS = 600;
const FUTURE_SKEW_SECONDS = 30;
const MAX_INIT_DATA_LENGTH = 8_192;

function reject(code: InitDataErrorCode, message: string): never {
  throw new TelegramInitDataError(code, message);
}

function parseFields(initData: string): Map<string, string> {
  if (typeof initData !== "string" || !initData || initData.length > MAX_INIT_DATA_LENGTH) {
    reject("malformed", "Telegram sign-in data is missing or too large.");
  }
  const fields = new Map<string, string>();
  for (const part of initData.split("&")) {
    if (!part) continue;
    const separator = part.indexOf("=");
    if (separator <= 0) reject("malformed", "Telegram sign-in data is malformed.");
    const key = decodeURIComponent(part.slice(0, separator));
    const value = decodeURIComponent(part.slice(separator + 1));
    if (!key || fields.has(key)) reject("malformed", "Telegram sign-in data contains duplicate fields.");
    fields.set(key, value);
  }
  return fields;
}

/**
 * Validates Telegram WebApp initData per the documented HMAC-SHA256 scheme.
 * The bot token is used only as an HMAC key and never leaves this function.
 */
export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  now = Math.floor(Date.now() / 1_000),
): TelegramWebAppAuth {
  if (!botToken) reject("malformed", "Telegram sign-in is not configured.");
  const fields = parseFields(initData);
  const hash = fields.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) reject("malformed", "Telegram sign-in data is missing its signature.");
  const pairs = [...fields.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`);
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(pairs.join("\n")).digest();
  const received = Buffer.from(hash, "hex");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    reject("invalid-signature", "Telegram sign-in could not be verified.");
  }
  const authDate = Number(fields.get("auth_date"));
  if (!Number.isInteger(authDate) || authDate <= 0) reject("malformed", "Telegram sign-in has no valid timestamp.");
  if (authDate > now + FUTURE_SKEW_SECONDS) reject("expired", "Telegram sign-in timestamp is in the future.");
  if (now - authDate > INIT_DATA_MAX_AGE_SECONDS) reject("expired", "Telegram sign-in has expired. Reopen the Mini App.");
  const chatType = fields.get("chat_type");
  if (chatType && chatType !== "private") {
    reject("wrong-chat", "Withdrawals are only available in a private chat with Verdict.");
  }
  const rawUser = fields.get("user");
  if (!rawUser) reject("malformed", "Telegram sign-in has no user.");
  let user: Partial<TelegramWebAppUser>;
  try {
    user = JSON.parse(rawUser) as Partial<TelegramWebAppUser>;
  } catch {
    reject("malformed", "Telegram sign-in user is malformed.");
  }
  if (!user || typeof user !== "object" || !Number.isSafeInteger(user.id) || (user.id as number) <= 0) {
    reject("malformed", "Telegram sign-in user is malformed.");
  }
  return {
    user: user as TelegramWebAppUser,
    authDate,
    queryId: fields.get("query_id"),
    chatType,
    chatInstance: fields.get("chat_instance"),
    startParam: fields.get("start_param"),
  };
}

/** Builds a signed initData string for tests and local Mini App fixtures. */
export function signTelegramInitData(
  fields: Record<string, string>,
  botToken: string,
): string {
  const entries = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheck = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(dataCheck).digest("hex");
  const encoded = entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  encoded.push("hash=" + hash);
  return encoded.join("&");
}
