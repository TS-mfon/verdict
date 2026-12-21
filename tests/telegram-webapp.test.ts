import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { signTelegramInitData, TelegramInitDataError, verifyTelegramInitData } from "../src/server/telegram-webapp.ts";
import { Journal } from "../src/server/journal.ts";

const token = ["123456", "fixture-bot-token"].join(":");
const now = 1_800_000_000;

function initData(overrides: Record<string, string> = {}, at = now) {
  return signTelegramInitData({
    auth_date: String(at),
    chat_type: "private",
    query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
    user: JSON.stringify({ id: 8336837732, first_name: "Ada", username: "ada" }),
    ...overrides,
  }, token);
}

test("Telegram initData validates a correctly signed private payload", () => {
  const auth = verifyTelegramInitData(initData(), token, now);
  assert.equal(auth.user.id, 8336837732);
  assert.equal(auth.user.username, "ada");
  assert.equal(auth.chatType, "private");
  assert.equal(auth.authDate, now);
});

test("Telegram initData rejects tampering, wrong tokens, and stale or future timestamps", () => {
  const good = initData();
  const tampered = good.replace("ada", "mallory");
  assert.throws(() => verifyTelegramInitData(tampered, token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "invalid-signature");
  assert.throws(() => verifyTelegramInitData(good, "999:other-token", now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "invalid-signature");
  assert.throws(() => verifyTelegramInitData(initData({}, now - 601), token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "expired");
  assert.throws(() => verifyTelegramInitData(initData({}, now + 60), token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "expired");
});

test("Telegram initData rejects malformed, duplicate, missing-user, and non-private payloads", () => {
  assert.throws(() => verifyTelegramInitData("", token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "malformed");
  assert.throws(() => verifyTelegramInitData(initData() + "&user=duplicate", token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "malformed");
  assert.throws(() => verifyTelegramInitData(signTelegramInitData({ auth_date: String(now) }, token), token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "malformed");
  assert.throws(() => verifyTelegramInitData(signTelegramInitData({
    auth_date: String(now), user: JSON.stringify({ first_name: "No id" }),
  }, token), token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "malformed");
  assert.throws(() => verifyTelegramInitData(initData({ chat_type: "group" }), token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "wrong-chat");
});

test("Telegram initData rejects a hash computed with the wrong secret derivation", () => {
  const fields = { auth_date: String(now), user: JSON.stringify({ id: 1 }) };
  const dataCheck = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const wrong = createHmac("sha256", token).update(dataCheck).digest("hex");
  const payload = Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).concat("hash=" + wrong).join("&");
  assert.throws(() => verifyTelegramInitData(payload, token, now),
    (error: unknown) => error instanceof TelegramInitDataError && error.code === "invalid-signature");
});

test("Mini App session route verifies initData and resolves the linked profile", async (t: TestContext) => {
  const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
  const owner = StrKey.encodeContract(Buffer.alloc(32, 9));
  const directory = await mkdtemp(join(tmpdir(), "verdict-miniapp-"));
  const path = join(directory, "markets.sqlite");
  const previous = process.env;
  process.env = { ...previous, APP_DB_PATH: path, NEXT_PUBLIC_STELLAR_VAULT: vault, TELEGRAM_BOT_TOKEN: token,
    NEXT_PUBLIC_SMART_ACCOUNTS: "true" };
  const journal = new Journal(path);
  journal.bindVault(vault);
  journal.saveProfile(owner, { username: "ada", displayName: "Ada" });
  journal.createTelegramLink(owner, "linkcode", Math.floor(Date.now() / 1_000) + 600);
  journal.consumeTelegramLink("linkcode", "8336837732", "ada");
  journal.close();
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  t.after(async () => {
    forgetSharedJournal();
    process.env = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const route = await import("../src/app/api/telegram/miniapp/session/route.ts");
  const post = (body: unknown) => route.POST(new Request("https://verdict.example/api/telegram/miniapp/session", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));

  assert.equal((await post({})).status, 400);
  assert.equal((await post({ initData: "bad" })).status, 400);
  const valid = await post({ initData: initData({}, Math.floor(Date.now() / 1_000)) });
  assert.equal(valid.status, 200);
  const body = await valid.json() as { owner: string; canWithdrawWithPasskey: boolean; profile: { username: string } };
  assert.equal(body.owner, owner);
  assert.equal(body.canWithdrawWithPasskey, true);
  assert.equal(body.profile.username, "ada");

  const stale = await post({ initData: initData({}, Math.floor(Date.now() / 1_000) - 3_600) });
  assert.equal(stale.status, 400);
  const unlinked = await post({ initData: initData({ user: JSON.stringify({ id: 42 }) }, Math.floor(Date.now() / 1_000)) });
  assert.equal(unlinked.status, 404);
});
