import assert from "node:assert/strict";
import test from "node:test";

const headerValue = "fixture-header-value";

function request(body: unknown, provided?: string) {
  return new Request("https://example.com/api/telegram/webhook", {
    method: "POST",
    headers: provided === undefined ? {} : { "x-telegram-bot-api-secret-token": provided },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("telegram webhook enforces its secret and update shape", async (t) => {
  const previousToken = process.env.TELEGRAM_BOT_TOKEN;
  const previousSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const previousOrigin = process.env.APP_ORIGIN;
  const previousDb = process.env.APP_DB_PATH;
  const previousRepository = process.env.GITHUB_REPOSITORY;
  const previousDispatchToken = process.env.GITHUB_DISPATCH_TOKEN;
  const previousAllowed = process.env.TELEGRAM_ALLOWED_CHAT_IDS;
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_WEBHOOK_SECRET = headerValue;
  process.env.APP_ORIGIN = "https://example.com";
  process.env.APP_DB_PATH = ":memory:";
  process.env.GITHUB_REPOSITORY = "verdict-labs/verdict";
  process.env.GITHUB_DISPATCH_TOKEN = "fixture-dispatch-token";
  process.env.TELEGRAM_ALLOWED_CHAT_IDS = "8336837732";
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  const originalFetch = globalThis.fetch;
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: {} });
    if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 });
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    forgetSharedJournal();
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = previousToken;
    if (previousSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET; else process.env.TELEGRAM_WEBHOOK_SECRET = previousSecret;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = previousOrigin;
    if (previousDb === undefined) delete process.env.APP_DB_PATH; else process.env.APP_DB_PATH = previousDb;
    if (previousRepository === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = previousRepository;
    if (previousDispatchToken === undefined) delete process.env.GITHUB_DISPATCH_TOKEN; else process.env.GITHUB_DISPATCH_TOKEN = previousDispatchToken;
    if (previousAllowed === undefined) delete process.env.TELEGRAM_ALLOWED_CHAT_IDS; else process.env.TELEGRAM_ALLOWED_CHAT_IDS = previousAllowed;
  });
  const route = await import("../src/app/api/telegram/webhook/route.ts");

  assert.equal((await route.POST(request({ update_id: 1 }))).status, 401);
  assert.equal((await route.POST(request({ update_id: 1 }, "wrong"))).status, 401);
  assert.equal((await route.POST(request("{", headerValue))).status, 400);
  assert.equal((await route.POST(request("x".repeat(70_000), headerValue))).status, 413);

  const update = {
    update_id: 42,
    message: { message_id: 1, chat: { id: 8336837732, type: "private" }, from: { first_name: "Ada" }, text: "/help" },
  };
  assert.equal((await route.POST(request(update, headerValue))).status, 200);
  const telegramCalls = calls.filter(call => call.url.startsWith("https://api.telegram.org/"));
  const dispatches = calls.filter(call => call.url.endsWith("/dispatches"));
  assert.equal(telegramCalls.length, 1);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].body.event_type, "telegram-wake");
  assert.equal((dispatches[0].body.client_payload as { updateId: number }).updateId, 42);

  assert.equal((await route.POST(request(update, headerValue))).status, 200);
  assert.equal(calls.filter(call => call.url.startsWith("https://api.telegram.org/")).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith("/dispatches")).length, 1);

  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  assert.equal((await route.POST(request(update, headerValue))).status, 503);
});
