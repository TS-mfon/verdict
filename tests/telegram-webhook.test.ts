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
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_WEBHOOK_SECRET = headerValue;
  process.env.APP_ORIGIN = "https://example.com";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = previousToken;
    if (previousSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET; else process.env.TELEGRAM_WEBHOOK_SECRET = previousSecret;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = previousOrigin;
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

  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  assert.equal((await route.POST(request(update, headerValue))).status, 503);
});
