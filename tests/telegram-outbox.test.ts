import assert from "node:assert/strict";
import test from "node:test";
import { Journal } from "../src/server/journal.ts";
import { LocalJournal } from "../src/server/journal-store.ts";
import { drainTelegramUpdates } from "../src/server/telegram-outbox.ts";

const fixtureToken = "fixture-token";

function helpUpdate(updateId: number) {
  return {
    update_id: updateId,
    message: {
      message_id: 1,
      chat: { id: 123456, type: "private" },
      from: { first_name: "Ada" },
      text: "/help",
    },
  };
}

test("Telegram outbox claims are atomic and stale leases are recovered", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  const payload = JSON.stringify(helpUpdate(7));

  assert.equal(await store.enqueueTelegramUpdate(7, payload, 1_000), "queued");
  assert.equal(await store.enqueueTelegramUpdate(7, payload, 1_000), "queued");
  const first = await store.claimTelegramUpdate(7, 1_000, 500);
  assert.equal(first?.attempts, 1);
  assert.equal(await store.enqueueTelegramUpdate(7, payload, 1_100), "processing");
  assert.equal(await store.claimTelegramUpdate(7, 1_100, 500), undefined);

  const reclaimed = await store.claimTelegramUpdate(7, 1_600, 500);
  assert.equal(reclaimed?.attempts, 2);
  await assert.rejects(() => store.completeTelegramUpdate(7, first!.claimToken, 1_650), /claim was lost/i);
  await store.completeTelegramUpdate(7, reclaimed!.claimToken, 1_700);
  assert.equal(await store.enqueueTelegramUpdate(7, payload, 1_800), "done");
  assert.deepEqual(await store.claimTelegramUpdates(10, 1_800, 500), []);
});

test("Telegram outbox respects retry backoff and stops after the attempt ceiling", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  const payload = JSON.stringify(helpUpdate(8));

  await store.enqueueTelegramUpdate(8, payload, 1_000);
  const first = await store.claimTelegramUpdate(8, 1_000, 500);
  await store.failTelegramUpdate(8, first!.claimToken, "temporary", 1_000, 2_000, 2);
  assert.deepEqual(await store.claimTelegramUpdates(10, 1_999, 500), []);
  const retry = await store.claimTelegramUpdates(10, 2_000, 500);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].attempts, 2);
  await store.failTelegramUpdate(8, retry[0].claimToken, "still failing", 2_000, 3_000, 2);
  assert.equal(await store.enqueueTelegramUpdate(8, payload, 3_000), "failed");
  assert.deepEqual(await store.claimTelegramUpdates(10, 10_000, 500), []);
});

test("draining a queued command replies exactly once", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: {} });
    throw new Error("Unexpected request: " + url);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  await store.enqueueTelegramUpdate(11, JSON.stringify(helpUpdate(11)), Date.now());
  const first = await drainTelegramUpdates(store, { token: fixtureToken, origin: "https://example.com" });
  assert.deepEqual(first, { claimed: 1, processed: 1, failed: 0 });
  const second = await drainTelegramUpdates(store, { token: fixtureToken, origin: "https://example.com" });
  assert.deepEqual(second, { claimed: 0, processed: 0, failed: 0 });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /sendMessage$/);
});

test("a failed reply stays visible to the wake worker for retry", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: "temporary outage" }), { status: 502 });
  t.after(() => { globalThis.fetch = originalFetch; });

  await store.enqueueTelegramUpdate(12, JSON.stringify(helpUpdate(12)), Date.now());
  const first = await drainTelegramUpdates(store, { token: fixtureToken, origin: "https://example.com" });
  assert.deepEqual(first, { claimed: 1, processed: 0, failed: 1 });
  const later = await store.claimTelegramUpdates(10, Date.now() + 10_000, 60_000);
  assert.equal(later.length, 1);
  assert.equal(later[0].attempts, 2);
});

test("Telegram trade intents are created once and keep their terminal state", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  const intent = {
    id: "chat:1:Yes:5:abcdef12",
    chatId: "chat",
    owner: "GOWNER",
    marketId: "1",
    side: "Yes" as const,
    amount: "50000000",
    status: "processing" as const,
    expiresAt: 2_000,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
  assert.equal(await store.createTelegramIntent(intent), true);
  assert.equal(await store.createTelegramIntent(intent), false);
  await store.finishTelegramIntent(intent.id, { status: "done", txHash: "abc", shares: "90000000", updatedAt: 1_100 });
  const saved = await store.getTelegramIntent(intent.id);
  assert.equal(saved?.status, "done");
  assert.equal(saved?.txHash, "abc");
  assert.equal(saved?.shares, "90000000");
});
