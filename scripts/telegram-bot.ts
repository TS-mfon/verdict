import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatMarketList, handleTelegramUpdate, marketOpen, parseTelegramCommand, telegramApi, telegramChatAllowed,
  type TelegramUpdate,
} from "../src/server/telegram.ts";

export { formatMarketList, marketOpen, parseTelegramCommand, telegramChatAllowed };

const offsetPath = process.env.TELEGRAM_OFFSET_PATH || ".data/telegram-offset.json";

function readOffset() {
  if (!existsSync(offsetPath)) return 0;
  try {
    const value = JSON.parse(readFileSync(offsetPath, "utf8")) as { offset?: unknown };
    return Number.isSafeInteger(value.offset) && Number(value.offset) >= 0 ? Number(value.offset) : 0;
  } catch { return 0; }
}

function writeOffset(offset: number) {
  mkdirSync(dirname(offsetPath), { recursive: true });
  writeFileSync(offsetPath, JSON.stringify({ offset, updatedAt: new Date().toISOString() }, null, 2));
}

export async function runTelegramBot({ once = true } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required.");
  let offset = readOffset();
  do {
    const updates = await telegramApi(token, "getUpdates", {
      offset, timeout: once ? 15 : 25, limit: 50, allowed_updates: ["message"],
    }) as TelegramUpdate[];
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      await handleTelegramUpdate(update, token);
    }
    writeOffset(offset);
  } while (!once && !process.env.TELEGRAM_STOP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTelegramBot({ once: process.argv.includes("--once") }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Telegram bot failed.");
    process.exitCode = 1;
  });
}
