import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { formatMarketList, marketOpen, parseTelegramCommand, telegramChatAllowed } from "../scripts/telegram-bot.ts";
import type { PublicMarket } from "../src/lib/public.ts";
import { canonicalTerms, hashTerms } from "../src/lib/terms.ts";
import { Journal } from "../src/server/journal.ts";

const terms: PublicMarket["terms"] = {
  version: 1, question: "Will the test pass?", source_kind: "official", source_url: "https://example.com/result",
  source_event_id: "result-1", resolution_rule: "YES if the test passes.", void_rule: "VOID if cancelled.",
  closes_at: 2_000, resolves_at: 2_100, resolve_by: 2_200,
};

function market(id: string, closesAt: number, outcome?: PublicMarket["outcome"]): PublicMarket {
  return {
    id, creator: "curator", kind: "Pooled", termsHash: id.padEnd(64, "0"), terms, closesAt,
    resolvesAt: closesAt + 60, resolveBy: closesAt + 120, state: outcome ? "SETTLED" : "OPEN", outcome,
  };
}

test("Telegram commands accept bot suffixes and reject non-commands", () => {
  assert.deepEqual(parseTelegramCommand(" /MaRkEt@VerdictBot 42 "), { name: "market", args: ["42"] });
  assert.deepEqual(parseTelegramCommand("/portfolio GABC"), { name: "portfolio", args: ["GABC"] });
  assert.equal(parseTelegramCommand("hello"), undefined);
  assert.equal(parseTelegramCommand("/"), undefined);
  assert.equal(parseTelegramCommand(undefined), undefined);
});

test("Telegram chat authorization is deny-by-default", () => {
  assert.equal(telegramChatAllowed(-1001, "-1001, 2002"), true);
  assert.equal(telegramChatAllowed(2002, "-1001, 2002"), true);
  assert.equal(telegramChatAllowed(3003, "-1001, 2002"), false);
  assert.equal(telegramChatAllowed(3003, ""), false);
  assert.equal(telegramChatAllowed(3003, undefined), false);
});

test("open market formatting is ordered, escaped, summarized, and capped", async () => {
  const rows = [
    market("2", 2_000), market("1", 1_000), market("3", 3_000, "YES"), market("4", 4_000),
    ...Array.from({ length: 8 }, (_, index) => market(String(index + 5), 5_000 + index)),
  ];
  const requested: string[] = [];
  const text = await formatMarketList(rows, async row => {
    requested.push(row.id);
    return row.id === "1" ? "Yes 61% · <unsafe>" : "No liquidity yet";
  }, 10_000);
  assert.deepEqual(requested, ["1", "2", "4", "5", "6", "7", "8", "9"]);
  assert.match(text, /<b>Open markets<\/b>/);
  assert.match(text, /Yes 61% · &lt;unsafe&gt;/);
  assert.match(text, /<code>#1<\/code>/);
  assert.doesNotMatch(text, /#3/);
  assert.ok(text.indexOf("#1") < text.indexOf("#2"));
  assert.equal(await formatMarketList([market("9", 1_000, "NO")], async () => "unused", 10_000),
    "No open markets right now. Check back after the curator publishes one.");
});

test("market openness is based on the outcome and review cutoff", () => {
  assert.equal(marketOpen(market("1", 2), 1_000), true);
  assert.equal(marketOpen(market("1", 2), 2_000), false);
  assert.equal(marketOpen(market("1", 2_000, "VOID"), 1_000), false);
});

test("Telegram exposes a complete command center and private-chat access", async () => {
  const { TELEGRAM_COMMANDS, telegramChatAccess } = await import("../src/server/telegram.ts");
  assert.deepEqual(TELEGRAM_COMMANDS.map(command => command.command), ["start", "markets", "market", "portfolio", "profile", "review", "withdraw", "link", "help"]);
  assert.equal(new Set(TELEGRAM_COMMANDS.map(command => command.command)).size, TELEGRAM_COMMANDS.length);
  assert.equal(telegramChatAccess(123, "private"), true);
  assert.equal(telegramChatAccess(123, "group", ""), false);
  assert.equal(telegramChatAccess(123, "group", "123"), true);
});

test("Telegram /market without an id returns tappable market selection buttons", async () => {
  const { commandReply } = await import("../src/server/telegram.ts");
  const closesAt = Math.floor(Date.now() / 1_000) + 3_600;
  const reply = await commandReply(
    { name: "market", args: [] },
    { update_id: 1, message: { message_id: 1, chat: { id: 7, type: "private" }, text: "/market" } },
    {
      origin: "https://verdict.example",
      fetchImpl: (async () => Response.json([market("42", closesAt)])) as typeof fetch,
    },
  );
  assert.match(reply!.text, /Choose a market/);
  assert.deepEqual(reply!.buttons?.[0][0].callback_data, "m:42");
  assert.equal(reply!.buttons?.some(row => row.some(button => button.callback_data === "m:42")), true);
});

test("Telegram callback queries edit the message and answer the callback", async () => {
  const { handleTelegramUpdate } = await import("../src/server/telegram.ts");
  const closesAt = Math.floor(Date.now() / 1_000) + 3_600;
  const originalFetch = globalThis.fetch;
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: {} });
    if (url === "https://verdict.example/api/markets") return Response.json([market("42", closesAt)]);
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;
  try {
    await handleTelegramUpdate({
      update_id: 2,
      callback_query: {
        id: "callback-1",
        data: "mp:0",
        message: { message_id: 9, chat: { id: 7, type: "private" } },
      },
    }, "fixture-token", { origin: "https://verdict.example" });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(calls.some(call => call.url.endsWith("/answerCallbackQuery")));
  const edit = calls.find(call => call.url.endsWith("/editMessageText"));
  assert.ok(edit);
  assert.equal(edit!.body.chat_id, 7);
  assert.equal(edit!.body.message_id, 9);
  assert.match(String(edit!.body.text), /Choose a market/);
});

function assertBalancedTelegramHtml(text: string) {
  const stack: string[] = [];
  for (const match of text.matchAll(/<(\/?)([a-z][a-z0-9-]*)(?:\s[^>]*)?>/gi)) {
    const [, closing, rawName] = match;
    const name = rawName.toLowerCase();
    if (closing) assert.equal(stack.pop(), name, `unexpected closing tag </${name}> in ${text}`);
    else stack.push(name);
  }
  assert.deepEqual(stack, [], `unclosed Telegram HTML tag in ${text}`);
}

test("Telegram help and command replies emit balanced HTML", async () => {
  const { commandReply } = await import("../src/server/telegram.ts");
  const update = {
    update_id: 1,
    message: { message_id: 1, chat: { id: 8336837732, type: "private" }, text: "/help" },
  };
  for (const name of ["start", "help"]) {
    const reply = await commandReply({ name, args: [] }, update, { origin: "https://verdict.example" });
    assert.ok(reply);
    assertBalancedTelegramHtml(reply!.text);
    assert.match(reply!.text, /\/link \[code\]/);
    assert.doesNotMatch(reply!.text, /<code> —/);
  }
});

test("Telegram retries a rejected rich reply as readable plain text", async () => {
  const { sendReply } = await import("../src/server/telegram.ts");
  const originalFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    bodies.push(body);
    if (bodies.length === 1) {
      return Response.json({ ok: false, description: "Bad Request: can't parse entities: Unclosed start tag" }, { status: 400 });
    }
    return Response.json({ ok: true, result: { message_id: 1 } });
  }) as typeof fetch;
  try {
    await sendReply("fixture-token", 7, {
      text: "<b>Verdict command center</b>\nTry /link now.",
      buttons: [[{ text: "Open", url: "https://verdict.example/profile" }]],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].parse_mode, "HTML");
  assert.equal(bodies[1].parse_mode, undefined);
  assert.equal(bodies[1].text, "Verdict command center\nTry /link now.");
  assert.ok(bodies[1].reply_markup);
});

test("Telegram commands read the live catalog from the shared journal without self-HTTP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "verdict-telegram-catalog-"));
  const path = join(directory, "markets.sqlite");
  const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
  const closesAt = Math.floor(Date.now() / 1_000) + 3_600;
  const published = {
    ...terms,
    question: "Will the journal catalog load?",
    closes_at: closesAt,
    resolves_at: closesAt,
    resolve_by: closesAt + 3_600,
  };
  const termsHash = await hashTerms(published);
  const journal = new Journal(path);
  journal.bindVault(vault);
  journal.putTerms(termsHash, canonicalTerms(published));
  journal.recordConfirmedMarket({
    id: "77", creator: "curator", kind: "Amm", termsHash, closesAt,
    resolvesAt: closesAt, resolveBy: closesAt + 3_600, sourceTxHash: "77".repeat(32),
  });
  journal.close();
  const previous = process.env;
  process.env = { ...previous, APP_DB_PATH: path, NEXT_PUBLIC_STELLAR_VAULT: vault };
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  t.after(async () => {
    forgetSharedJournal();
    process.env = previous;
    await rm(directory, { recursive: true, force: true });
  });

  const { commandReply } = await import("../src/server/telegram.ts");
  const reply = await commandReply({ name: "market", args: [] }, {
    update_id: 5,
    message: { message_id: 1, chat: { id: 7, type: "private" }, text: "/market" },
  }, {
    origin: "https://verdict.example",
    fetchImpl: (async () => { throw new Error("self-HTTP should not be used"); }) as typeof fetch,
  });
  assert.match(reply!.text, /Choose a market/);
  assert.equal(reply!.buttons?.[0][0].callback_data, "m:77");
});
