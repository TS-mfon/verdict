import { pathToFileURL } from "node:url";
import { TELEGRAM_COMMANDS, telegramApi } from "../src/server/telegram.ts";

export async function configureTelegramWebhook(options: {
  token: string;
  origin: string;
  secret: string;
  publicBaseUrl?: string;
}) {
  const origin = options.origin.trim().replace(/\/$/, "");
  if (!/^https:\/\//.test(origin)) throw new Error("APP_ORIGIN must be an HTTPS URL.");
  const webhook = origin + "/api/telegram/webhook";
  await telegramApi(options.token, "setWebhook", {
    url: webhook,
    secret_token: options.secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
    max_connections: 40,
  });
  await telegramApi(options.token, "setMyCommands", { commands: TELEGRAM_COMMANDS });
  const bot = (options.publicBaseUrl || "https://verdict-markets.vercel.app").replace(/\/$/, "");
  await telegramApi(options.token, "setChatMenuButton", {
    menu_button: { type: "web_app", text: "Open Verdict", web_app: { url: bot + "/markets" } },
  }).catch(async () => {
    await telegramApi(options.token, "setChatMenuButton", { menu_button: { type: "commands" } });
  });
  return { webhook, commands: TELEGRAM_COMMANDS.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  const origin = process.env.APP_ORIGIN?.trim() ?? "";
  if (!token || !secret || !origin) {
    console.error("TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, and APP_ORIGIN are required.");
    process.exitCode = 1;
  } else {
    configureTelegramWebhook({ token, secret, origin }).then(result => {
      console.log(`Telegram webhook configured at ${result.webhook}; ${result.commands} commands registered.`);
    }).catch(error => {
      console.error(error instanceof Error ? error.message : "Telegram setup failed.");
      process.exitCode = 1;
    });
  }
}
