import { Address } from "@stellar/stellar-sdk";
import { formatUsdc } from "../lib/amounts.ts";
import { publicConfig } from "../lib/server-config.ts";
import { displayTime, type PublicMarket } from "../lib/public.ts";
import { marketCategory } from "../lib/categories.ts";
import { readMarket, readPosition, readVaultAccount } from "../lib/stellar.ts";
import { meaningfulMarketFigures } from "../lib/trading.ts";
import { dispatchWorkerWake } from "./wake.ts";
import { bindSharedVault, sharedJournal } from "./shared-journal.ts";
import type { JournalStore } from "./journal-store.ts";

export type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    from?: { first_name?: string; username?: string };
    text?: string;
  };
};

export type Command = { name: string; args: string[] };
export type Reply = { text: string; buttons?: { text: string; url: string }[][] };
export type CommandReply = { reply?: Reply; allowlisted: boolean };

export const TELEGRAM_COMMANDS = [
  { command: "start", description: "Open Verdict and see every command" },
  { command: "markets", description: "Browse live open markets" },
  { command: "market", description: "Rules, odds, and receipts for one market" },
  { command: "portfolio", description: "Balance and positions for a linked wallet" },
  { command: "profile", description: "Your linked Verdict profile" },
  { command: "review", description: "GenLayer review and settlement state" },
  { command: "link", description: "Finish linking Telegram from Settings" },
  { command: "wake", description: "Ask the settlement worker to run now" },
  { command: "help", description: "Show the command center" },
] as const;

const maxMessage = 3_900;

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

export function clip(value: string) {
  return value.length > maxMessage ? value.slice(0, maxMessage - 18) + "\n…truncated" : value;
}

export function marketOpen(market: PublicMarket, now = Date.now()) {
  return !market.outcome && now < market.closesAt * 1000;
}

function originOf(value?: string) {
  const configured = value?.trim() || process.env.APP_ORIGIN?.trim();
  if (!configured) throw new Error("APP_ORIGIN is not configured.");
  return new URL(configured).toString().replace(/\/$/, "");
}

export function telegramChatAllowed(chatId: number, configured = process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
  const raw = configured?.trim();
  if (!raw) return false;
  return new Set(raw.split(",").map((value) => value.trim()).filter(Boolean)).has(String(chatId));
}

export function telegramChatAccess(chatId: number, type: string, configured = process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
  return type === "private" || telegramChatAllowed(chatId, configured);
}

async function catalog(origin: string, fetchImpl: typeof fetch) {
  const response = await fetchImpl(origin + "/api/markets", {
    signal: AbortSignal.timeout(12_000), cache: "no-store", headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`The market service returned HTTP ${response.status}.`);
  return await response.json() as PublicMarket[];
}

async function marketSummary(market: PublicMarket) {
  try {
    const config = publicConfig();
    if (!config.vault) return "Live figures unavailable";
    const chain = await readMarket(config, market.id);
    if (!chain || chain.termsHash !== market.termsHash) return "Commitment check pending";
    const figures = meaningfulMarketFigures(chain);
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
    const category = marketCategory(market.metadata?.category).label;
    return `${index + 1}. <b>${escape(market.terms.question)}</b>\n   <code>#${market.id}</code> · ${escape(category)} · ${escape(summary)}\n   Closes ${escape(displayTime(market.closesAt))}`;
  }));
  return `<b>Open markets</b>\n\n${lines.join("\n\n")}\n\nUse /market &lt;id&gt; for rules and receipts.`;
}

function marketUrl(origin: string, id: string) {
  return origin + "/markets/" + encodeURIComponent(id);
}

async function marketReply(origin: string, fetchImpl: typeof fetch, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /market 1." };
  const market = (await catalog(origin, fetchImpl)).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the published catalog.` };
  const summary = await marketSummary(market);
  const status = market.outcome ? `${market.outcome} won` : marketOpen(market) ? "Trading open" : "Waiting for the verified result";
  const category = marketCategory(market.metadata?.category).label;
  return {
    text: `<b>${escape(market.terms.question)}</b>\n\n${escape(category)} · ${escape(summary)}\nStatus: ${escape(status)}\nCloses: ${escape(displayTime(market.closesAt))}\nReview starts: ${escape(displayTime(market.resolvesAt))}\nRefund deadline: ${escape(displayTime(market.resolveBy))}\n\n<b>Resolution rule</b>\n${escape(market.terms.resolution_rule)}`,
    buttons: [[{ text: "Open on Verdict", url: marketUrl(origin, market.id) }], [{ text: "Official source", url: market.terms.source_url }]],
  };
}

async function portfolioReply(origin: string, fetchImpl: typeof fetch, address: string): Promise<Reply> {
  try { Address.fromString(address); } catch { return { text: "Send a valid Stellar G… or C… address, or link Telegram from Settings." }; }
  const config = publicConfig();
  if (!config.vault) return { text: "The Stellar vault is not configured." };
  const [account, markets] = await Promise.all([readVaultAccount(config, address), catalog(origin, fetchImpl)]);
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
    buttons: [[{ text: "Open portfolio", url: origin + "/portfolio" }], [{ text: "Positions and P&L", url: origin + "/positions" }]],
  };
}

async function reviewReply(origin: string, fetchImpl: typeof fetch, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /review 1." };
  const market = (await catalog(origin, fetchImpl)).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the catalog.` };
  const text = `<b>Review status · #${escape(id)}</b>\n\nState: <b>${escape(market.state)}</b>\n${market.outcome ? `Final result: <b>${market.outcome}</b>` : "No finalized result yet."}\n${market.error ? `\nLast worker note: ${escape(market.error)}` : ""}\n\nGenLayer treats UNDETERMINED, canceled, and failed reviews as terminal. After the refund deadline anyone can make the market refundable with <code>void_expired</code>.`;
  return { text, buttons: [[{ text: "Open market", url: marketUrl(origin, market.id) }]] };
}

async function wake() {
  const result = await dispatchWorkerWake({
    repository: process.env.GITHUB_REPOSITORY || "",
    token: process.env.GITHUB_DISPATCH_TOKEN || "",
    reason: "telegram wake",
  });
  if (result.dispatched) return "Worker wake dispatched. GitHub Actions will pick it up shortly.";
  try {
    const origin = originOf();
    const response = await fetch(origin + "/api/wake", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "telegram wake" }), signal: AbortSignal.timeout(8_000) });
    return response.ok ? "Worker wake accepted. The scheduled worker is also active." : "Wake endpoint is unavailable; the scheduled worker remains the fallback.";
  } catch {
    return "Could not reach the wake endpoint. The scheduled worker remains the fallback.";
  }
}

async function profileStore(): Promise<JournalStore | undefined> {
  try {
    const journal = sharedJournal();
    const { vault } = publicConfig();
    if (vault) await bindSharedVault(journal, vault);
    return journal;
  } catch {
    return undefined;
  }
}

function linkedProfileText(profile: {
  owner: string; username?: string; displayName?: string; telegramUsername?: string; bio?: string;
}, origin: string): Reply {
  const display = profile.displayName || (profile.username ? "@" + profile.username : "Your profile");
  return {
    text: `<b>${escape(display)}</b>\n${profile.username ? `@${escape(profile.username)}\n` : ""}${profile.bio ? escape(profile.bio) + "\n" : ""}\nLinked wallet\n<code>${escape(profile.owner)}</code>\nTelegram ${profile.telegramUsername ? "@" + escape(profile.telegramUsername) : "connected"}`,
    buttons: [[{ text: "Open profile", url: origin + "/profile" }, { text: "Positions", url: origin + "/positions" }],
      [{ text: "Portfolio", url: origin + "/portfolio" }]],
  };
}

function helpReply(origin: string): Reply {
  return {
    text: `<b>Verdict command center</b>\nThe prediction market that settles itself.\n\n${TELEGRAM_COMMANDS.map(command => `/${command.command}${command.command === "market" || command.command === "review" ? " &lt;id&gt;" : command.command === "link" ? " &lt;code&gt;" : command.command === "portfolio" ? " [G… or C…]" : ""} — ${command.description}`).join("\n")}\n\nDeposits sit in one Stellar vault. GenLayer reviews the published source and Stellar releases winning balances immediately.`,
    buttons: [[{ text: "Open markets", url: origin + "/markets" }, { text: "My profile", url: origin + "/profile" }]],
  };
}

export async function commandReply(command: Command, update: TelegramUpdate, options: {
  origin?: string;
  fetchImpl?: typeof fetch;
  allowlisted?: boolean;
} = {}): Promise<Reply | undefined> {
  const origin = originOf(options.origin);
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowlisted = options.allowlisted ?? telegramChatAllowed(update.message?.chat.id ?? 0);
  switch (command.name) {
    case "start": {
      const payload = command.args[0] ?? "";
      if (payload.startsWith("link_")) {
        const journal = await profileStore();
        const owner = journal ? await journal.consumeTelegramLink(payload.slice(5), String(update.message?.chat.id ?? ""), update.message?.from?.username)
          .catch(() => undefined) : undefined;
        if (!owner) return { text: "That link expired or was already used. Open Settings and generate a new Telegram link." };
        const profile = await journal?.getProfile(owner);
        return {
          text: `<b>Telegram linked.</b>\n\nYour private chat is now connected to <code>${escape(owner)}</code>${profile?.username ? ` (@${escape(profile.username)})` : ""}.\n\nTry /portfolio, /markets, or /profile.`,
          buttons: [[{ text: "Open profile", url: origin + "/profile" }]],
        };
      }
      return helpReply(origin);
    }
    case "help": return helpReply(origin);
    case "markets": return { text: await formatMarketList(await catalog(origin, fetchImpl)) };
    case "market": return marketReply(origin, fetchImpl, command.args[0] ?? "");
    case "portfolio": {
      let address = command.args[0] ?? "";
      if (!address) {
        const journal = await profileStore();
        address = journal ? (await journal.getProfileByTelegram(String(update.message?.chat.id ?? "")))?.owner ?? "" : "";
      }
      return address ? portfolioReply(origin, fetchImpl, address)
        : { text: "Link Telegram from Settings, or send /portfolio with your Stellar G… or C… address.", buttons: [[{ text: "Open settings", url: origin + "/settings" }]] };
    }
    case "profile": {
      const journal = await profileStore();
      const profile = journal ? await journal.getProfileByTelegram(String(update.message?.chat.id ?? "")) : undefined;
      return profile ? linkedProfileText(profile, origin)
        : { text: "This chat is not linked yet. Open Settings, choose Link Telegram, then tap the link.", buttons: [[{ text: "Open settings", url: origin + "/settings" }]] };
    }
    case "link": {
      const code = command.args[0] ?? "";
      const journal = await profileStore();
      const owner = code && journal ? await journal.consumeTelegramLink(code.replace(/^link_/, ""), String(update.message?.chat.id ?? ""), update.message?.from?.username)
        .catch(() => undefined) : undefined;
      if (!owner) return { text: "Send /link with the code shown in Settings. Codes expire after 15 minutes." };
      return { text: `<b>Telegram linked.</b>\n<code>${escape(owner)}</code>\n\nTry /portfolio or /profile.`, buttons: [[{ text: "Open profile", url: origin + "/profile" }]] };
    }
    case "review": return reviewReply(origin, fetchImpl, command.args[0] ?? "");
    case "wake":
      return allowlisted ? { text: await wake() } : { text: "This command is limited to Verdict operators." };
    default: return { text: `Unknown command /${command.name}. Try /help.` };
  }
}

export async function telegramApi(token: string, method: string, body: unknown) {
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

export async function sendReply(token: string, chatId: number, reply: Reply) {
  return telegramApi(token, "sendMessage", {
    chat_id: chatId,
    text: clip(reply.text),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(reply.buttons ? { reply_markup: { inline_keyboard: reply.buttons } } : {}),
  });
}

export async function handleTelegramUpdate(update: TelegramUpdate, token: string, options: { origin?: string; fetchImpl?: typeof fetch } = {}) {
  const message = update.message;
  if (!message?.text) return;
  const command = parseTelegramCommand(message.text);
  if (!command) return;
  const allowlisted = telegramChatAllowed(message.chat.id);
  if (!telegramChatAccess(message.chat.id, message.chat.type)) {
    if (command.name === "start") {
      await telegramApi(token, "sendMessage", {
        chat_id: message.chat.id,
        text: `Verdict is available in private chat. Your chat ID is <code>${message.chat.id}</code>. Ask the operator to allowlist it, then try again.`,
        parse_mode: "HTML",
      }).catch(() => {});
    }
    return;
  }
  try {
    const response = await commandReply(command, update, { ...options, allowlisted });
    if (response) await sendReply(token, message.chat.id, response);
  } catch (error) {
    console.error(`Telegram command /${command.name}:`, error instanceof Error ? error.message : error);
    try {
      await telegramApi(token, "sendMessage", {
        chat_id: message.chat.id,
        text: "That command could not complete. Try /help or open the app.",
        parse_mode: "HTML",
      });
    } catch {
      throw error;
    }
  }
}
