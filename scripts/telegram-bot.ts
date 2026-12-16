import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Address } from "@stellar/stellar-sdk";
import { formatUsdc } from "../src/lib/amounts.ts";
import { publicConfig } from "../src/lib/server-config.ts";
import { displayTime, type PublicMarket } from "../src/lib/public.ts";
import { readMarket, readPosition, readVaultAccount } from "../src/lib/stellar.ts";
import { marketFigures } from "../src/lib/trading.ts";
import { dispatchWorkerWake } from "../src/server/wake.ts";

type TelegramUpdate = {
  update_id: number;
  message?: { message_id: number; chat: { id: number; type: string }; from?: { first_name?: string; username?: string }; text?: string };
};

type Command = { name: string; args: string[] };
type Reply = { text: string; buttons?: { text: string; url: string }[][] };

const maxMessage = 3_900;
const offsetPath = process.env.TELEGRAM_OFFSET_PATH || ".data/telegram-offset.json";

export function parseTelegramCommand(text: string | undefined): Command | undefined {
  const value = text?.trim();
  if (!value?.startsWith("/")) return undefined;
  const [head, ...args] = value.split(/\s+/);
  const name = head.slice(1).split("@", 1)[0].toLowerCase();
  if (!name) return undefined;
  return { name, args };
}

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function clip(value: string) {
  return value.length > maxMessage ? value.slice(0, maxMessage - 18) + "\n…truncated" : value;
}

export function marketOpen(market: PublicMarket, now = Date.now()) {
  return !market.outcome && now < market.closesAt * 1000;
}

function apiOrigin() {
  const value = process.env.APP_ORIGIN?.trim();
  if (!value) throw new Error("APP_ORIGIN is not configured.");
  return new URL(value).toString().replace(/\/$/, "");
}

async function catalog() {
  const response = await fetch(apiOrigin() + "/api/markets", { signal: AbortSignal.timeout(12_000), cache: "no-store" });
  if (!response.ok) throw new Error(`The market service returned HTTP ${response.status}.`);
  return await response.json() as PublicMarket[];
}

async function marketSummary(market: PublicMarket) {
  try {
    const config = publicConfig();
    if (!config.vault) return "Live figures unavailable";
    const chain = await readMarket(config, market.id);
    if (!chain || chain.termsHash !== market.termsHash) return "Commitment check pending";
    const figures = marketFigures(chain);
    return [figures ? `Yes ${figures.yes}${market.kind === "Amm" ? "¢" : "%"} · No ${figures.no}${market.kind === "Amm" ? "¢" : "%"}` : "No liquidity yet",
      `${formatUsdc(chain.collateral)} USDC in market`].join(" · ");
  } catch {
    return "Live figures temporarily unavailable";
  }
}

export async function formatMarketList(
  markets: PublicMarket[],
  summarize: (market: PublicMarket) => Promise<string> = marketSummary,
  now = Date.now(),
) {
  const selected = markets.filter(market => marketOpen(market, now)).sort((a, b) => a.closesAt - b.closesAt).slice(0, 8);
  if (!selected.length) return "No open markets right now. Check back after the curator publishes one.";
  const lines = await Promise.all(selected.map(async (market, index) => {
    const summary = await summarize(market);
    return `${index + 1}. <b>${escape(market.terms.question)}</b>\n   <code>#${market.id}</code> · ${escape(summary)}\n   Closes ${escape(displayTime(market.closesAt))}`;
  }));
  return `<b>Open markets</b>\n\n${lines.join("\n\n")}\n\nUse /market &lt;id&gt; for rules and receipts.`;
}

function marketUrl(id: string) {
  return apiOrigin() + "/markets/" + encodeURIComponent(id);
}

async function marketReply(id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /market 1." };
  const market = (await catalog()).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the published catalog.` };
  const summary = await marketSummary(market);
  const status = market.outcome ? `${market.outcome} won` : marketOpen(market) ? "Trading open" : "Waiting for the verified result";
  return {
    text: `<b>${escape(market.terms.question)}</b>\n\n${escape(summary)}\nStatus: ${escape(status)}\nCloses: ${escape(displayTime(market.closesAt))}\nReview starts: ${escape(displayTime(market.resolvesAt))}\nRefund deadline: ${escape(displayTime(market.resolveBy))}\n\n<b>Resolution rule</b>\n${escape(market.terms.resolution_rule)}`,
    buttons: [[{ text: "Open on Verdict", url: marketUrl(market.id) }], [{ text: "Official source", url: market.terms.source_url }]],
  };
}

async function portfolioReply(address: string): Promise<Reply> {
  try { Address.fromString(address); } catch { return { text: "Send a valid Stellar G… or C… address." }; }
  const config = publicConfig();
  if (!config.vault) return { text: "The Stellar vault is not configured." };
  const [account, markets] = await Promise.all([readVaultAccount(config, address), catalog()]);
  const lines: string[] = [];
  for (let index = 0; index < markets.length; index += 4) {
    const batch = markets.slice(index, index + 4);
    const positions = await Promise.allSettled(batch.map((market) => readPosition(config, address, market.id)));
    positions.forEach((position, offset) => {
      if (position.status !== "fulfilled" || position.value.yes + position.value.no === 0n) return;
      const market = batch[offset];
      const sides = [position.value.yes ? `${formatUsdc(position.value.yes)} Yes` : "", position.value.no ? `${formatUsdc(position.value.no)} No` : ""].filter(Boolean).join(" · ");
      lines.push(`• <b>${escape(market.terms.question)}</b>\n  ${escape(sides)}${position.value.claimed ? " · collected" : market.outcome ? " · ready to collect" : ""}`);
    });
  }
  return {
    text: `<b>Portfolio</b>\n<code>${escape(address)}</code>\n\nAvailable: <b>${formatUsdc(account.balance)} USDC</b>\nAccount #${account.id || "not registered"}\n\n${lines.length ? lines.join("\n") : "No open positions found."}`,
    buttons: [[{ text: "Open portfolio", url: apiOrigin() + "/portfolio" }]],
  };
}

async function reviewReply(id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /review 1." };
  const market = (await catalog()).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the catalog.` };
  const text = `<b>Review status · #${escape(id)}</b>\n\nState: <b>${escape(market.state)}</b>\n${market.outcome ? `Final result: <b>${market.outcome}</b>` : "No finalized result yet."}\n${market.error ? `\nLast worker note: ${escape(market.error)}` : ""}\n\nGenLayer treats UNDETERMINED, canceled, and failed reviews as terminal. After the refund deadline anyone can make the market refundable with <code>void_expired</code>.`;
  return { text, buttons: [[{ text: "Open market", url: marketUrl(market.id) }]] };
}

async function dispatch() {
  const result = await dispatchWorkerWake({
    repository: process.env.GITHUB_REPOSITORY || "",
    token: process.env.GITHUB_DISPATCH_TOKEN || "",
    reason: "telegram wake",
  });
  if (result.dispatched) return "Worker wake dispatched. GitHub Actions will pick it up shortly.";
  try {
    const response = await fetch(apiOrigin() + "/api/wake", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "telegram wake" }), signal: AbortSignal.timeout(8_000) });
    return response.ok ? "Worker wake accepted. The scheduled worker is also active." : "Wake endpoint is unavailable; the scheduled worker remains the fallback.";
  } catch {
    return "Could not reach the wake endpoint. The scheduled worker remains the fallback.";
  }
}

async function reply(command: Command, update: TelegramUpdate): Promise<Reply | undefined> {
  switch (command.name) {
    case "start":
    case "help":
      return { text: `<b>Verdict</b>\nThe prediction market that settles itself.\n\n/markets — open questions\n/market &lt;id&gt; — rules and receipts\n/portfolio &lt;G… or C…&gt; — balance and positions\n/review &lt;id&gt; — GenLayer settlement state\n/wake — ask GitHub Actions to process now\n\nDeposits sit in one Stellar vault. GenLayer reviews the published source and Stellar releases winning balances immediately.`, buttons: [[{ text: "Open Verdict", url: apiOrigin() }]] };
    case "markets": return { text: await formatMarketList(await catalog()) };
    case "market": return marketReply(command.args[0] ?? "");
    case "portfolio": return portfolioReply(command.args[0] ?? "");
    case "review": return reviewReply(command.args[0] ?? "");
    case "wake": return { text: await dispatch() };
    default: return { text: `Unknown command /${command.name}. Try /help.` };
  }
}

export function telegramChatAllowed(chatId: number, configured = process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
  const raw = configured?.trim();
  if (!raw) return false;
  return new Set(raw.split(",").map((value) => value.trim()).filter(Boolean)).has(String(chatId));
}

async function telegram(method: string, body: unknown) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required.");
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
  if (!response.ok || !payload?.ok) throw new Error(payload?.description || `Telegram returned HTTP ${response.status}.`);
  return payload.result;
}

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
  let offset = readOffset();
  do {
    const updates = await telegram("getUpdates", {
      offset, timeout: once ? 15 : 25, limit: 50, allowed_updates: ["message"],
    }) as TelegramUpdate[];
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      const message = update.message;
      if (!message?.text) continue;
      const command = parseTelegramCommand(message.text);
      if (!command) continue;
      if (!telegramChatAllowed(message.chat.id)) {
        if (command.name === "start") {
          await telegram("sendMessage", {
            chat_id: message.chat.id,
            text: `Verdict is in private beta. Your chat ID is <code>${message.chat.id}</code>. Ask the operator to allowlist it, then send /start again.`,
            parse_mode: "HTML",
          }).catch(() => {});
        }
        continue;
      }
      try {
        const response = await reply(command, update);
        if (!response) continue;
        await telegram("sendMessage", {
          chat_id: message.chat.id,
          text: clip(response.text),
          parse_mode: "HTML",
          disable_web_page_preview: true,
          ...(response.buttons ? { reply_markup: { inline_keyboard: response.buttons } } : {}),
        });
      } catch (error) {
        console.error(`Telegram command /${command.name}:`, error instanceof Error ? error.message : error);
        await telegram("sendMessage", { chat_id: message.chat.id, text: "That command could not complete. Try /help or open the app.", parse_mode: "HTML" }).catch(() => {});
      }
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
