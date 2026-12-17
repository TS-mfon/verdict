import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { publicConfig } from "../src/lib/server-config.ts";
import { bindSharedVault, sharedJournal } from "../src/server/shared-journal.ts";
import { drainTelegramUpdates } from "../src/server/telegram-outbox.ts";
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
      offset, timeout: once ? 15 : 25, limit: 50, allowed_updates: ["message", "callback_query"],
    }) as TelegramUpdate[];
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      await handleTelegramUpdate(update, token);
    }
    writeOffset(offset);
  } while (!once && !process.env.TELEGRAM_STOP);
}

export async function drainTelegramOutbox(limit = 25) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required.");
  const origin = process.env.APP_ORIGIN?.trim();
  if (!origin) throw new Error("APP_ORIGIN is required to drain Telegram updates.");
  const journal = sharedJournal();
  const { vault } = publicConfig();
  if (vault) await bindSharedVault(journal, vault);
  return drainTelegramUpdates(journal, { token, origin, limit });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const task = process.argv.includes("--drain")
    ? drainTelegramOutbox().then((result) => {
        console.log(`Telegram outbox drained: ${result.processed} replied, ${result.failed} retried, ${result.claimed} claimed.`);
        if (result.failed > 0) process.exitCode = 1;
      })
    : runTelegramBot({ once: process.argv.includes("--once") });
  task.catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Telegram bot failed.");
    process.exitCode = 1;
  });
}
