import { randomBytes } from "node:crypto";
import { Address, StrKey } from "@stellar/stellar-sdk";
import { formatUsdc, parseUsdc } from "../lib/amounts.ts";
import type { AppConfig } from "../lib/config.ts";
import { publicConfig } from "../lib/server-config.ts";
import { displayTime, type PublicMarket } from "../lib/public.ts";
import { marketCategory } from "../lib/categories.ts";
import {
  readMarket, readOperatorGrant, readPosition, readVaultAccount, type ChainMarket, type OperatorGrant, type Side,
} from "../lib/stellar.ts";
import { meaningfulMarketFigures, quoteTrade } from "../lib/trading.ts";
import { bindSharedVault, sharedJournal } from "./shared-journal.ts";
import { marketCatalogFromJournal, withCategory } from "./market-catalog.ts";
import { operatorBuy, operatorClaim, operatorSellAll } from "./operator-trading.ts";
import { recordOperatorTrade } from "./portfolio-sync.ts";
import type { JournalStore } from "./journal-store.ts";
import type { TelegramIntent, UserProfile } from "./journal.ts";

export type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    from?: { first_name?: string; username?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from?: { id?: number; first_name?: string; username?: string };
    message?: {
      message_id: number;
      chat: { id: number; type: string };
      text?: string;
    };
    data?: string;
    chat_instance?: string;
  };
};

export type Command = { name: string; args: string[] };
export type TelegramButton = { text: string; url?: string; callback_data?: string; web_app?: { url: string } };
export type Reply = { text: string; buttons?: TelegramButton[][] };
export type CommandReply = { reply?: Reply; allowlisted: boolean };

export class TelegramApiError extends Error {
  constructor(readonly method: string, readonly status: number, message: string) {
    super(message);
    this.name = "TelegramApiError";
  }
}

export const TELEGRAM_COMMANDS = [
  { command: "start", description: "Open Verdict and see every command" },
  { command: "markets", description: "Browse live open markets" },
  { command: "market", description: "Pick a market, trade, sell, or collect" },
  { command: "portfolio", description: "Balance and positions for a linked wallet" },
  { command: "profile", description: "Your linked Verdict profile" },
  { command: "review", description: "GenLayer review and settlement state" },
  { command: "withdraw", description: "One-tap passkey withdrawal in the Mini App" },
  { command: "link", description: "Finish linking Telegram from Settings" },
  { command: "help", description: "Show the command center" },
] as const;

const maxMessage = 3_900;
const USDC_STROOPS = 10_000_000n;
const QUOTE_AMOUNTS = [1, 5, 10, 25] as const;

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
  return new URL(configured).origin;
}

export function telegramChatAllowed(chatId: number, configured = process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
  const raw = configured?.trim();
  if (!raw) return false;
  return new Set(raw.split(",").map((value) => value.trim()).filter(Boolean)).has(String(chatId));
}

export function telegramChatAccess(chatId: number, type: string, configured = process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
  return type === "private" || telegramChatAllowed(chatId, configured);
}

async function storedCatalog(): Promise<PublicMarket[] | undefined> {
  // Tests and fixtures do not configure a deployment journal. In hosted and
  // local deployments, reading the shared journal directly avoids a fragile
  // serverless self-HTTP call before every Telegram command.
  if (!process.env.DATABASE_URL && !process.env.APP_DB_PATH) return undefined;
  try {
    const journal = sharedJournal();
    const { vault } = publicConfig();
    if (vault) await bindSharedVault(journal, vault);
    const markets = await marketCatalogFromJournal(journal);
    return markets.length ? markets.map(withCategory) : undefined;
  } catch (error) {
    console.warn("Telegram catalog read from the shared journal failed; falling back to HTTP.",
      error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return undefined;
  }
}

async function catalog(origin: string, fetchImpl: typeof fetch) {
  const stored = await storedCatalog();
  if (stored) return stored;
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
  return `<b>Open markets</b>\n\n${lines.join("\n\n")}\n\nUse /market to pick one and trade from chat.`;
}

function marketUrl(origin: string, id: string) {
  return origin + "/markets/" + encodeURIComponent(id);
}

function shortAddress(value: string) {
  return value.length > 12 ? value.slice(0, 5) + "…" + value.slice(-5) : value;
}

function shortTx(hash?: string) {
  return hash && hash.length > 16 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash || "";
}

function friendlyError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/OperatorLimit/i.test(message)) return "That trade exceeds your Telegram trading limits. Each trade is capped at 25 USDC and the daily limit is 100 USDC by default.";
  if (/OperatorNotSet|WrongOperator|OperatorExpired|not configured|not enabled/i.test(message)) return "Telegram trading needs to be enabled again in Settings.";
  if (/InsufficientBalance|insufficient balance|Not enough USDC/i.test(message)) return "Not enough USDC in your vault balance. Deposit more first.";
  if (/MarketClosed/i.test(message)) return "This market is closed for trading.";
  if (/Slippage/i.test(message)) return "The price moved beyond the 1% slippage limit. Open the market again for a fresh quote.";
  if (/InsufficientShares|no .* shares/i.test(message)) return "You do not have shares to sell.";
  if (/AlreadyClaimed/i.test(message)) return "That payout was already collected.";
  if (/NoPosition/i.test(message)) return "There is no position to collect in this market.";
  if (/Unsettled/i.test(message)) return "This market has not been settled yet.";
  return message.slice(0, 220) || "The action could not complete.";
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

type OwnerAccess =
  | { ok: true; profile: UserProfile; config: AppConfig; grant: OperatorGrant; journal: JournalStore }
  | { ok: false; reply: Reply };

async function linkedOwnerAccess(chatId: number, origin: string): Promise<OwnerAccess> {
  const journal = await profileStore();
  const profile = journal ? await journal.getProfileByTelegram(String(chatId)) : undefined;
  if (!journal || !profile) {
    return {
      ok: false,
      reply: {
        text: "This chat is not linked yet. Open Settings, connect Telegram, then tap the link.",
        buttons: [[{ text: "Open settings", url: origin + "/settings" }]],
      },
    };
  }
  const config = publicConfig();
  if (!config.vault || !config.operator) {
    return { ok: false, reply: { text: "Telegram trading is not configured on this deployment." } };
  }
  const grant = await readOperatorGrant(config, profile.owner).catch(() => null);
  if (!grant || grant.operator !== config.operator || grant.expiresAt <= Date.now() / 1_000) {
    return {
      ok: false,
      reply: {
        text: "Telegram trading is not enabled for this account. Enable it once in Settings with your passkey or wallet, then come back here.",
        buttons: [[{ text: "Enable Telegram trading", url: origin + "/settings" }]],
      },
    };
  }
  return { ok: true, profile, config, grant, journal };
}

function chainFigures(chain: ChainMarket) {
  return meaningfulMarketFigures(chain);
}

function publicOdds(market: PublicMarket) {
  const yes = Number(market.metadata?.yesPrice);
  return Number.isFinite(yes) && yes >= 0 && yes <= 1 ? Math.round(yes * 100) : null;
}

async function marketSelectorReply(origin: string, fetchImpl: typeof fetch, page = 0): Promise<Reply> {
  const all = await catalog(origin, fetchImpl);
  const open = all.filter(market => marketOpen(market)).sort((a, b) => {
    const category = marketCategory(a.metadata?.category).label.localeCompare(marketCategory(b.metadata?.category).label);
    return category || a.closesAt - b.closesAt;
  });
  if (!open.length) return { text: "No open markets right now. The hourly Polymarket sync will publish new markets here." };
  const pageSize = 8;
  const pages = Math.max(1, Math.ceil(open.length / pageSize));
  const current = Math.min(Math.max(0, Math.trunc(page)), pages - 1);
  const selected = open.slice(current * pageSize, (current + 1) * pageSize);
  const rows: TelegramButton[][] = selected.map(market => {
    const category = marketCategory(market.metadata?.category).label;
    const yes = publicOdds(market);
    const question = market.terms.question.length > 42 ? market.terms.question.slice(0, 41) + "…" : market.terms.question;
    return [{
      text: `${category} · ${question}${yes === null ? "" : ` · YES ${yes}%`}`,
      callback_data: `m:${market.id}`,
    }];
  });
  if (pages > 1) {
    const nav: TelegramButton[] = [];
    if (current > 0) nav.push({ text: "‹ Previous", callback_data: `mp:${current - 1}` });
    if (current < pages - 1) nav.push({ text: "Next ›", callback_data: `mp:${current + 1}` });
    rows.push(nav);
  }
  rows.push([{ text: "Open full market desk", url: origin + "/markets" }]);
  return {
    text: `<b>Choose a market</b>\n\n${open.length} open market${open.length === 1 ? "" : "s"} · Page ${current + 1} of ${pages}\nTap a market to trade YES or NO from this chat.`,
    buttons: rows,
  };
}

async function marketReply(origin: string, fetchImpl: typeof fetch, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /market 1, or send /market to pick from the list." };
  const market = (await catalog(origin, fetchImpl)).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the published catalog.` };
  const summary = await marketSummary(market);
  const status = market.outcome ? `${market.outcome} won` : marketOpen(market) ? "Trading open" : "Waiting for the verified result";
  const category = marketCategory(market.metadata?.category).label;
  const buttons: TelegramButton[][] = [];
  if (marketOpen(market)) buttons.push([{ text: "Trade in Telegram", callback_data: `m:${market.id}` }]);
  buttons.push([{ text: "Open on Verdict", url: marketUrl(origin, market.id) }]);
  buttons.push([{ text: "Official source", url: market.terms.source_url }]);
  return {
    text: `<b>${escape(market.terms.question)}</b>\n\n${escape(category)} · ${escape(summary)}\nStatus: ${escape(status)}\nCloses: ${escape(displayTime(market.closesAt))}\nReview starts: ${escape(displayTime(market.resolvesAt))}\nRefund deadline: ${escape(displayTime(market.resolveBy))}\n\n<b>Resolution rule</b>\n${escape(market.terms.resolution_rule)}`,
    buttons,
  };
}

async function marketCardReply(origin: string, fetchImpl: typeof fetch, chatId: number, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID." };
  const market = (await catalog(origin, fetchImpl)).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the published catalog.` };
  const config = publicConfig();
  if (!config.vault) return { text: "The Stellar vault is not configured." };
  const chain = await readMarket(config, id).catch(() => null);
  if (!chain || chain.termsHash !== market.termsHash) {
    return { text: "This market is still syncing with Stellar. Try again in a moment." };
  }
  const access = await linkedOwnerAccess(chatId, origin);
  const figures = chainFigures(chain);
  const category = marketCategory(market.metadata?.category).label;
  const status = chain.outcome ? `${chain.outcome} won` : marketOpen(market) ? "Trading open" : "Closed — awaiting settlement";
  const lines = [
    `<b>${escape(market.terms.question)}</b>`,
    `${escape(category)} · ${market.kind === "Amm" ? "AMM" : "Pooled"} · ${escape(status)}`,
    figures ? `Yes ${figures.yes}${market.kind === "Amm" ? "¢" : "%"} · No ${figures.no}${market.kind === "Amm" ? "¢" : "%"}` : "No live price yet",
    `Closes ${escape(displayTime(market.closesAt))} · Review ${escape(displayTime(market.resolvesAt))}`,
    `${formatUsdc(chain.collateral)} USDC in market`,
  ];
  const buttons: TelegramButton[][] = [];
  if (!access.ok) {
    return {
      text: lines.join("\n") + `\n\n${escape(access.reply.text)}`,
      buttons: access.reply.buttons ?? [[{ text: "Open on Verdict", url: marketUrl(origin, market.id) }]],
    };
  }
  const [position, account] = await Promise.all([
    readPosition(access.config, access.profile.owner, id).catch(() => ({ yes: 0n, no: 0n, claimed: false })),
    readVaultAccount(access.config, access.profile.owner).catch(() => ({ id: 0n, balance: 0n })),
  ]);
  lines.push(`Balance: <b>${formatUsdc(account.balance)} USDC</b>`);
  const holdings = [
    position.yes > 0n ? `${formatUsdc(position.yes)} YES` : "",
    position.no > 0n ? `${formatUsdc(position.no)} NO` : "",
  ].filter(Boolean).join(" · ");
  lines.push(`Position: ${holdings || "none"}${position.claimed ? " · collected" : ""}`);
  lines.push(`Telegram allowance: ${formatUsdc(access.grant.spent)} / ${formatUsdc(access.grant.dailyLimit)} USDC today · ${formatUsdc(access.grant.perTradeLimit)} per trade`);
  if (marketOpen(market)) {
    buttons.push([{ text: "Buy YES", callback_data: `s:${id}:Y` }, { text: "Buy NO", callback_data: `s:${id}:N` }]);
    const sells: TelegramButton[] = [];
    if (chain.kind === "Amm" && position.yes > 0n) sells.push({ text: "Sell all YES", callback_data: `sl:${id}:Y` });
    if (chain.kind === "Amm" && position.no > 0n) sells.push({ text: "Sell all NO", callback_data: `sl:${id}:N` });
    if (sells.length) buttons.push(sells);
  } else if (chain.outcome && (position.yes > 0n || position.no > 0n) && !position.claimed) {
    buttons.push([{ text: "Collect payout", callback_data: `c:${id}` }]);
  }
  buttons.push([{ text: "Back to markets", callback_data: "mp:0" }]);
  buttons.push([{ text: "Open on Verdict", url: marketUrl(origin, id) }]);
  return { text: lines.join("\n"), buttons };
}

async function amountChooserReply(origin: string, fetchImpl: typeof fetch, chatId: number, id: string, sideCode: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id) || (sideCode !== "Y" && sideCode !== "N")) return { text: "That market button is invalid. Open /market to choose again." };
  const side: Side = sideCode === "Y" ? "Yes" : "No";
  const access = await linkedOwnerAccess(chatId, origin);
  if (!access.ok) return access.reply;
  const market = (await catalog(origin, fetchImpl)).find(row => row.id === id);
  if (!market || !marketOpen(market)) return { text: "This market is closed for trading.", buttons: [[{ text: "Back to markets", callback_data: "mp:0" }]] };
  const chain = await readMarket(access.config, id).catch(() => null);
  if (!chain || chain.termsHash !== market.termsHash) return { text: "This market is still syncing with Stellar." };
  const account = await readVaultAccount(access.config, access.profile.owner).catch(() => ({ id: 0n, balance: 0n }));
  const allowed = QUOTE_AMOUNTS.filter(value => BigInt(value) * USDC_STROOPS <= access.grant.perTradeLimit);
  if (!allowed.length) return { text: "Your Telegram per-trade limit is too low to place an order. Update it in Settings." };
  const rows: TelegramButton[][] = allowed.map(value => [{
    text: `${side} with ${value} USDC`,
    callback_data: `q:${id}:${sideCode}:${value}`,
  }]);
  rows.push([{ text: "‹ Back to market", callback_data: `m:${id}` }]);
  return {
    text: `<b>${escape(market.terms.question)}</b>\n\nChoose how much USDC to put on <b>${side}</b>.\nVault balance: <b>${formatUsdc(account.balance)} USDC</b>\nLimit: ${formatUsdc(access.grant.perTradeLimit)} per trade · ${formatUsdc(access.grant.dailyLimit)} per day`,
    buttons: rows,
  };
}

async function tradeQuoteReply(origin: string, fetchImpl: typeof fetch, chatId: number, id: string, sideCode: string, amountText: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id) || (sideCode !== "Y" && sideCode !== "N") || !/^[1-9]\d{0,2}$/.test(amountText)) {
    return { text: "That order button is no longer valid. Open /market to start again." };
  }
  const side: Side = sideCode === "Y" ? "Yes" : "No";
  const amount = parseUsdc(amountText);
  if (amount > 100n * USDC_STROOPS) return { text: "Telegram orders are limited to 100 USDC." };
  const access = await linkedOwnerAccess(chatId, origin);
  if (!access.ok) return access.reply;
  const market = (await catalog(origin, fetchImpl)).find(row => row.id === id);
  if (!market || !marketOpen(market)) return { text: "This market is closed for trading.", buttons: [[{ text: "Back to markets", callback_data: "mp:0" }]] };
  const chain = await readMarket(access.config, id).catch(() => null);
  if (!chain || chain.termsHash !== market.termsHash) return { text: "This market is still syncing with Stellar." };
  const quote = quoteTrade(chain, side, "Buy", amount);
  if (!quote) return { text: "This market does not have enough liquidity for that order yet." };
  const account = await readVaultAccount(access.config, access.profile.owner).catch(() => ({ id: 0n, balance: 0n }));
  const nonce = randomBytes(5).toString("hex");
  const estimate = chain.kind === "Amm"
    ? `Estimated shares: <b>${formatUsdc(quote.shares)} ${side}</b>\nSlippage protection: 1%`
    : `Estimated payout if ${side} wins: <b>${formatUsdc(quote.payout)} USDC</b>`;
  return {
    text: `<b>Confirm ${side} order</b>\n\n${escape(market.terms.question)}\n\nSpend: <b>${formatUsdc(amount)} USDC</b>\n${estimate}\nVault balance: ${formatUsdc(account.balance)} USDC\n\nThis uses your enabled Telegram trading allowance. Withdrawals always require your passkey or wallet.`,
    buttons: [
      [{ text: `Confirm ${side} · ${amountText} USDC`, callback_data: `ok:${id}:${sideCode}:${amountText}:${nonce}` }],
      [{ text: "Choose another amount", callback_data: `s:${id}:${sideCode}` }],
      [{ text: "Back to market", callback_data: `m:${id}` }],
    ],
  };
}

function existingIntentReply(intent: TelegramIntent): Reply {
  if (intent.status === "done") {
    return {
      text: `<b>Order already completed</b>\n\nThis confirmation was already processed${intent.txHash ? ` in transaction <code>${escape(shortTx(intent.txHash))}</code>` : ""}.`,
      buttons: [[{ text: "Back to market", callback_data: `m:${intent.marketId}` }]],
    };
  }
  if (intent.status === "processing") {
    return {
      text: intent.txHash
        ? `<b>Order submitted</b>\nStellar is confirming transaction <code>${escape(shortTx(intent.txHash))}</code>. Check your portfolio shortly.`
        : "This order is already being processed. Please wait a moment.",
      buttons: [[{ text: "Back to market", callback_data: `m:${intent.marketId}` }]],
    };
  }
  return {
    text: "This confirmation already failed. Open the market again to request a fresh quote.",
    buttons: [[{ text: "Back to market", callback_data: `m:${intent.marketId}` }]],
  };
}

async function executeBuy(origin: string, chatId: number, id: string, sideCode: string, amountText: string, nonce: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id) || (sideCode !== "Y" && sideCode !== "N") || !/^[1-9]\d{0,2}$/.test(amountText) || !/^[a-f0-9]{8,16}$/.test(nonce)) {
    return { text: "That confirmation is invalid. Open /market to start again." };
  }
  const side: Side = sideCode === "Y" ? "Yes" : "No";
  const amount = parseUsdc(amountText);
  const access = await linkedOwnerAccess(chatId, origin);
  if (!access.ok) return access.reply;
  const now = Math.floor(Date.now() / 1_000);
  const intentId = `${chatId}:${id}:${side}:${amountText}:${nonce}`;
  const created = await access.journal.createTelegramIntent({
    id: intentId,
    chatId: String(chatId),
    owner: access.profile.owner,
    marketId: id,
    side,
    amount: amount.toString(),
    status: "processing",
    expiresAt: now + 600,
    createdAt: now,
    updatedAt: now,
  });
  if (!created) {
    const existing = await access.journal.getTelegramIntent(intentId);
    return existing ? existingIntentReply(existing) : { text: "This order was already submitted." };
  }
  try {
    const result = await operatorBuy({ owner: access.profile.owner, marketId: id, side, amount });
    await recordOperatorTrade(access.journal, {
      owner: access.profile.owner, marketId: id, side, action: "Buy", usdc: amount, shares: result.shares,
      txHash: result.txHash, observedAt: result.observedAt, ledger: result.ledger,
    });
    await access.journal.finishTelegramIntent(intentId, {
      status: "done",
      txHash: result.txHash,
      shares: result.shares.toString(),
      updatedAt: Math.floor(Date.now() / 1_000),
    });
    const detail = result.kind === "Amm"
      ? `Bought <b>${formatUsdc(result.shares)} ${side}</b> shares for ${formatUsdc(amount)} USDC.`
      : `Staked <b>${formatUsdc(amount)} USDC</b> on ${side}.`;
    return {
      text: `<b>Order confirmed</b>\n\n${escape(detail)}\nTransaction: <code>${escape(shortTx(result.txHash))}</code>\n\nPayouts are credited to your vault balance when the market settles.`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }], [{ text: "Open portfolio", url: origin + "/portfolio" }]],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const pending = /^Confirmation is pending\. Check Stellar transaction ([a-f0-9]{64})/i.exec(message);
    if (pending) {
      await access.journal.finishTelegramIntent(intentId, {
        status: "processing",
        txHash: pending[1],
        error: "Confirmation pending",
        updatedAt: Math.floor(Date.now() / 1_000),
      });
      return {
        text: `<b>Order submitted</b>\nStellar is still confirming transaction <code>${escape(shortTx(pending[1]))}</code>. Do not submit it again; check your portfolio shortly.`,
        buttons: [[{ text: "Open portfolio", url: origin + "/portfolio" }], [{ text: "Back to market", callback_data: `m:${id}` }]],
      };
    }
    const friendly = friendlyError(error);
    await access.journal.finishTelegramIntent(intentId, {
      status: "failed",
      error: message,
      updatedAt: Math.floor(Date.now() / 1_000),
    }).catch(() => undefined);
    return {
      text: `<b>Order did not go through</b>\n\n${escape(friendly)}`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }]],
    };
  }
}

async function executeSellAll(origin: string, chatId: number, id: string, sideCode: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id) || (sideCode !== "Y" && sideCode !== "N")) return { text: "That sell button is invalid." };
  const side: Side = sideCode === "Y" ? "Yes" : "No";
  const access = await linkedOwnerAccess(chatId, origin);
  if (!access.ok) return access.reply;
  try {
    const result = await operatorSellAll({ owner: access.profile.owner, marketId: id, side });
    await recordOperatorTrade(access.journal, {
      owner: access.profile.owner, marketId: id, side, action: "Sell", usdc: result.amount, shares: result.shares,
      txHash: result.txHash, observedAt: result.observedAt, ledger: result.ledger,
    });
    return {
      text: `<b>Position sold</b>\n\nSold all ${side} shares for <b>${formatUsdc(result.amount)} USDC</b>.\nTransaction: <code>${escape(shortTx(result.txHash))}</code>`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }], [{ text: "Open portfolio", url: origin + "/portfolio" }]],
    };
  } catch (error) {
    return {
      text: `<b>Could not sell</b>\n\n${escape(friendlyError(error))}`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }]],
    };
  }
}

async function executeClaim(origin: string, chatId: number, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "That claim button is invalid." };
  const access = await linkedOwnerAccess(chatId, origin);
  if (!access.ok) return access.reply;
  try {
    const result = await operatorClaim({ owner: access.profile.owner, marketId: id });
    return {
      text: `<b>Payout collected</b>\n\n${formatUsdc(result.amount)} USDC was credited to your vault balance.\nTransaction: <code>${escape(shortTx(result.txHash))}</code>`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }], [{ text: "Open portfolio", url: origin + "/portfolio" }]],
    };
  } catch (error) {
    return {
      text: `<b>Could not collect payout</b>\n\n${escape(friendlyError(error))}`,
      buttons: [[{ text: "Back to market", callback_data: `m:${id}` }]],
    };
  }
}

async function portfolioReply(origin: string, fetchImpl: typeof fetch, address: string, allowMiniApp = true): Promise<Reply> {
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
    buttons: withdrawButtons(origin, address, allowMiniApp).concat([[{ text: "Positions and P&L", url: origin + "/positions" }]]),
  };
}

function withdrawButtons(origin: string, address: string, allowMiniApp = true): TelegramButton[][] {
  if (allowMiniApp && StrKey.isValidContract(address)) {
    return [
      [{ text: "Withdraw with passkey", web_app: { url: origin + "/tg/withdraw" } }],
      [{ text: "Open portfolio", url: origin + "/portfolio?view=withdraw" }],
    ];
  }
  return [[{ text: "Open portfolio", url: origin + "/portfolio?view=withdraw" }]];
}

async function withdrawReply(origin: string, chatId: number, chatType: string): Promise<Reply> {
  if (chatType !== "private") {
    return { text: "Withdrawals are only available in a private chat with Verdict." };
  }
  const journal = await profileStore();
  const profile = journal ? await journal.getProfileByTelegram(String(chatId)) : undefined;
  if (!journal || !profile) {
    return {
      text: "This chat is not linked yet. Open Settings, connect Telegram, then tap the link.",
      buttons: [[{ text: "Open settings", url: origin + "/settings" }]],
    };
  }
  const config = publicConfig();
  if (!config.vault) return { text: "The Stellar vault is not configured on this deployment." };
  const account = await readVaultAccount(config, profile.owner).catch(() => undefined);
  const balance = account ? `<b>${formatUsdc(account.balance)} USDC</b>` : "temporarily unavailable";
  if (StrKey.isValidContract(profile.owner)) {
    const enabled = config.smartAccount?.enabled;
    const text = `<b>Withdraw from your vault</b>\n\nAvailable: ${balance}\nAccount: <code>${escape(profile.owner)}</code>\n\nOpen the Mini App to withdraw to a Stellar wallet or another chain with a one-tap passkey approval. No seed phrase is needed, and withdrawals always require your passkey.`;
    if (!enabled) {
      return {
        text: `<b>Withdraw from your vault</b>\n\nAvailable: ${balance}\nAccount: <code>${escape(profile.owner)}</code>\n\nPasskey withdrawals are not enabled on this deployment. Open the portfolio to withdraw with your wallet.`,
        buttons: [[{ text: "Open portfolio", url: origin + "/portfolio?view=withdraw" }]],
      };
    }
    return {
      text,
      buttons: [[{ text: "Withdraw with passkey", web_app: { url: origin + "/tg/withdraw" } }],
        [{ text: "Open portfolio", url: origin + "/portfolio?view=withdraw" }]],
    };
  }
  return {
    text: `<b>Withdraw from your vault</b>\n\nAvailable: ${balance}\nAccount: <code>${escape(profile.owner)}</code>\n\nThis account is a Stellar wallet. Open the portfolio to approve the withdrawal with your wallet. One-tap passkey withdrawals apply to passkey smart accounts.`,
    buttons: [[{ text: "Open portfolio", url: origin + "/portfolio?view=withdraw" }]],
  };
}

async function reviewReply(origin: string, fetchImpl: typeof fetch, id: string): Promise<Reply> {
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return { text: "Use a numeric market ID, for example /review 1." };
  const market = (await catalog(origin, fetchImpl)).find((row) => row.id === id);
  if (!market) return { text: `Market #${id} is not in the catalog.` };
  const text = `<b>Review status · #${escape(id)}</b>\n\nState: <b>${escape(market.state)}</b>\n${market.outcome ? `Final result: <b>${escape(market.outcome)}</b>` : "No finalized result yet."}\n${market.error ? `\nLast worker note: ${escape(market.error)}` : ""}\n\nGenLayer treats UNDETERMINED, canceled, and failed reviews as terminal. After the refund deadline anyone can make the market refundable with <code>void_expired</code>.`;
  return { text, buttons: [[{ text: "Open market", url: marketUrl(origin, market.id) }]] };
}

function linkedProfileText(profile: {
  owner: string; username?: string; displayName?: string; telegramUsername?: string; bio?: string;
}, origin: string): Reply {
  const display = profile.displayName || (profile.username ? "@" + profile.username : "Your profile");
  return {
    text: `<b>${escape(display)}</b>\n${profile.username ? `@${escape(profile.username)}\n` : ""}${profile.bio ? escape(profile.bio) + "\n" : ""}\nLinked wallet\n<code>${escape(profile.owner)}</code>\nTelegram ${profile.telegramUsername ? "@" + escape(profile.telegramUsername) : "connected"}`,
    buttons: [[{ text: "Open profile", url: origin + "/profile" }, { text: "Positions", url: origin + "/positions" }],
      [{ text: "Settings", url: origin + "/settings" }]],
  };
}

function helpReply(origin: string): Reply {
  const usage = (name: string) => name === "market" || name === "review" ? " [id]"
    : name === "portfolio" ? " [G… or C…]" : name === "link" ? " [code]" : "";
  return {
    text: `<b>Verdict command center</b>\nThe prediction market that settles itself.\n\n${TELEGRAM_COMMANDS.map(command => `/${command.command}${usage(command.command)} — ${command.description}`).join("\n")}\n\nDeposits sit in one Stellar vault. GenLayer reviews the published source and Stellar releases winning balances immediately.`,
    buttons: [[{ text: "Browse markets", callback_data: "mp:0" }, { text: "My profile", url: origin + "/profile" }]],
  };
}

export async function commandReply(command: Command, update: TelegramUpdate, options: {
  origin?: string;
  fetchImpl?: typeof fetch;
  allowlisted?: boolean;
} = {}): Promise<Reply | undefined> {
  const origin = originOf(options.origin);
  const fetchImpl = options.fetchImpl ?? fetch;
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
          text: `<b>Telegram linked.</b>\n\nYour private chat is now connected to <code>${escape(owner)}</code>${profile?.username ? ` (@${escape(profile.username)})` : ""}.\n\nTry /market to trade or /portfolio to check your balance.`,
          buttons: [[{ text: "Open profile", url: origin + "/profile" }],
            StrKey.isValidContract(owner) ? [{ text: "Withdraw with passkey", web_app: { url: origin + "/tg/withdraw" } }]
              : [{ text: "Enable Telegram trading", url: origin + "/settings" }]],
        };
      }
      return helpReply(origin);
    }
    case "help": return helpReply(origin);
    case "markets": {
      return {
        text: await formatMarketList(await catalog(origin, fetchImpl)),
        buttons: [[{ text: "Pick a market", callback_data: "mp:0" }, { text: "Open markets", url: origin + "/markets" }]],
      };
    }
    case "market": return command.args[0]
      ? marketReply(origin, fetchImpl, command.args[0])
      : marketSelectorReply(origin, fetchImpl);
    case "portfolio": {
      let address = command.args[0] ?? "";
      if (!address) {
        const journal = await profileStore();
        address = journal ? (await journal.getProfileByTelegram(String(update.message?.chat.id ?? "")))?.owner ?? "" : "";
      }
      return address ? portfolioReply(origin, fetchImpl, address, update.message?.chat.type === "private")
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
      return { text: `<b>Telegram linked.</b>\n<code>${escape(owner)}</code>\n\nTry /market or /portfolio.`, buttons: [[{ text: "Open profile", url: origin + "/profile" }]] };
    }
    case "review": return reviewReply(origin, fetchImpl, command.args[0] ?? "");
    case "withdraw": {
      const chat = update.message?.chat;
      if (!chat) return { text: "Open /withdraw in a private chat with Verdict." };
      return withdrawReply(origin, chat.id, chat.type);
    }
    default: return { text: `Unknown command /${escape(command.name)}. Try /help.` };
  }
}

async function callbackReply(origin: string, fetchImpl: typeof fetch, chatId: number, chatType: string, data: string): Promise<Reply | undefined> {
  const writeRequiresPrivate = /^(?:ok|sl|c):/.test(data);
  if (writeRequiresPrivate && chatType !== "private") {
    return { text: "Trading and payouts are available only in a private chat with Verdict." };
  }
  if (data.startsWith("mp:")) {
    const page = Number(data.slice(3));
    return marketSelectorReply(origin, fetchImpl, Number.isInteger(page) && page >= 0 ? page : 0);
  }
  if (data.startsWith("m:")) return marketCardReply(origin, fetchImpl, chatId, data.slice(2));
  if (data.startsWith("s:")) {
    const [, id, side] = data.split(":");
    return amountChooserReply(origin, fetchImpl, chatId, id ?? "", side ?? "");
  }
  if (data.startsWith("q:")) {
    const [, id, side, amount] = data.split(":");
    return tradeQuoteReply(origin, fetchImpl, chatId, id ?? "", side ?? "", amount ?? "");
  }
  if (data.startsWith("ok:")) {
    const [, id, side, amount, nonce] = data.split(":");
    return executeBuy(origin, chatId, id ?? "", side ?? "", amount ?? "", nonce ?? "");
  }
  if (data.startsWith("sl:")) {
    const [, id, side] = data.split(":");
    return executeSellAll(origin, chatId, id ?? "", side ?? "");
  }
  if (data.startsWith("c:")) return executeClaim(origin, chatId, data.slice(2));
  return { text: "That button is no longer valid. Open /market to choose a market." };
}

export async function telegramApi(token: string, method: string, body: unknown) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
  if (!response.ok || !payload?.ok) {
    throw new TelegramApiError(method, response.status, payload?.description || `Telegram returned HTTP ${response.status}.`);
  }
  return payload.result;
}

function stripTelegramHtml(value: string) {
  return value
    .replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|span|a)(?:\s[^>]*)?>/gi, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export async function sendReply(token: string, chatId: number, reply: Reply) {
  const body = {
    chat_id: chatId,
    text: clip(reply.text),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(reply.buttons ? { reply_markup: { inline_keyboard: reply.buttons } } : {}),
  };
  try {
    return await telegramApi(token, "sendMessage", body);
  } catch (error) {
    if (!(error instanceof TelegramApiError) || error.status >= 500 || error.status === 429) throw error;
    console.warn("Telegram rejected a rich reply; retrying safely.", error.message.slice(0, 200));
    const description = error.message;
    const parseIssue = /entit|parse|tag|html/i.test(description);
    const buttonIssue = /button|url|markup|keyboard|web_app|callback/i.test(description);
    const useHtml = buttonIssue && !parseIssue;
    const useButtons = parseIssue && !buttonIssue && Boolean(reply.buttons);
    return await telegramApi(token, "sendMessage", {
      chat_id: chatId,
      text: clip(useHtml ? reply.text : stripTelegramHtml(reply.text)),
      disable_web_page_preview: true,
      ...(useHtml ? { parse_mode: "HTML" } : {}),
      ...(useButtons && reply.buttons ? { reply_markup: { inline_keyboard: reply.buttons } } : {}),
    });
  }
}

async function editReply(token: string, chatId: number, messageId: number, reply: Reply) {
  try {
    return await telegramApi(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: clip(reply.text),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(reply.buttons ? { reply_markup: { inline_keyboard: reply.buttons } } : {}),
    });
  } catch (error) {
    if (error instanceof Error && /message is not modified/i.test(error.message)) return undefined;
    return sendReply(token, chatId, reply);
  }
}

async function handleCallbackUpdate(update: TelegramUpdate, token: string, options: { origin?: string; fetchImpl?: typeof fetch }) {
  const query = update.callback_query;
  if (!query) return;
  const message = query.message;
  if (!message) {
    await telegramApi(token, "answerCallbackQuery", { callback_query_id: query.id }).catch(() => undefined);
    return;
  }
  const chatId = message.chat.id;
  if (!telegramChatAccess(chatId, message.chat.type)) {
    await telegramApi(token, "answerCallbackQuery", { callback_query_id: query.id }).catch(() => undefined);
    return;
  }
  await telegramApi(token, "answerCallbackQuery", { callback_query_id: query.id }).catch(() => undefined);
  try {
    const response = await callbackReply(originOf(options.origin), options.fetchImpl ?? fetch, chatId, message.chat.type, query.data ?? "");
    if (response) await editReply(token, chatId, message.message_id, response);
  } catch (error) {
    console.error("Telegram callback:", error instanceof Error ? error.message : error);
    await editReply(token, chatId, message.message_id, {
      text: "That action could not complete. Open /market to try again.",
    }).catch(() => undefined);
  }
}

export async function handleTelegramUpdate(update: TelegramUpdate, token: string, options: { origin?: string; fetchImpl?: typeof fetch } = {}) {
  if (update.callback_query) {
    await handleCallbackUpdate(update, token, options);
    return;
  }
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
  let response: Reply | undefined;
  try {
    response = await commandReply(command, update, { ...options, allowlisted });
  } catch (error) {
    console.error(`Telegram command /${command.name}:`, error instanceof Error ? error.message : error);
    try {
      await telegramApi(token, "sendMessage", {
        chat_id: message.chat.id,
        text: "That command could not complete. Try /help or open the app.",
        disable_web_page_preview: true,
      });
    } catch {
      throw error;
    }
    return;
  }
  if (!response) return;
  try {
    await sendReply(token, message.chat.id, response);
  } catch (error) {
    console.error(`Telegram reply for /${command.name}:`, error instanceof Error ? error.message : error);
    if (error instanceof TelegramApiError && error.status >= 400 && error.status < 500 && error.status !== 429) return;
    throw error;
  }
}
