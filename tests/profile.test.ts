import assert from "node:assert/strict";
import test from "node:test";
import { avatarDataUrl, profileInput, publicProfile, usernameProblem, validProfileOwner } from "../src/lib/profile.ts";
import { Journal } from "../src/server/journal.ts";
import { LocalJournal } from "../src/server/journal-store.ts";

const owner = "GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN";
const other = "GDSL47C2UQO6BSPGQG3UQNU2XM2WPL527XAGLCEVKFQTAKAE5BF76SXK";
const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lw5G6wAAAABJRU5ErkJggg==";

test("profile input validates usernames, display names, bios, and owners", () => {
  assert.equal(validProfileOwner(owner), true);
  assert.equal(validProfileOwner("not-an-address"), false);
  assert.equal(usernameProblem("verdict"), "That username is reserved.");
  assert.match(usernameProblem("A"), /3–24/);
  assert.match(usernameProblem("bad-name"), /lowercase/);
  const input = profileInput({ owner, username: "  Trader_01 ", displayName: "  Ada   Lovelace ", bio: " hi ", avatar: tinyPng });
  assert.equal(input.username, "trader_01");
  assert.equal(input.displayName, "Ada Lovelace");
  assert.equal(input.bio, "hi");
  assert.throws(() => profileInput({ owner, username: "admin" }), /reserved/);
});

test("avatar validation enforces the 1 MB ceiling and image types", () => {
  assert.equal(avatarDataUrl(tinyPng), tinyPng);
  assert.throws(() => avatarDataUrl("data:text/plain;base64,aGVsbG8="), /PNG, JPEG, or WebP/);
  const oversized = "data:image/png;base64," + "A".repeat(1_400_000);
  assert.throws(() => avatarDataUrl(oversized), /under 1 MB/);
});

test("profiles persist, update, and never expose the private chat id publicly", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  const saved = await journal.saveProfile(owner, { username: "alice", displayName: "Alice", bio: "macro", avatar: tinyPng });
  assert.equal(saved.username, "alice");
  assert.equal((await journal.findProfileByUsername("alice"))?.owner, owner);
  const updated = await journal.saveProfile(owner, { displayName: "Alice B." });
  assert.equal(updated.displayName, "Alice B.");
  assert.equal(updated.username, "alice");
  await assert.rejects(() => journal.saveProfile(other, { username: "alice" }));
  await journal.createTelegramLink(owner, "code_123", Math.floor(Date.now() / 1_000) + 60);
  const linkedOwner = await journal.consumeTelegramLink("code_123", "8336837732", "just");
  assert.equal(linkedOwner, owner);
  const linked = await journal.getProfileByTelegram("8336837732");
  assert.equal(linked?.username, "alice");
  const view = publicProfile(linked!);
  assert.equal(view.linked, true);
  assert.equal("telegramChatId" in view, false);
  await journal.clearTelegramLink(owner);
  assert.equal(await journal.getProfileByTelegram("8336837732"), undefined);
});

test("expired Telegram links cannot be consumed", async (t) => {
  const journal = new LocalJournal(new Journal(":memory:"));
  t.after(() => journal.close());
  await journal.createTelegramLink(owner, "expired", 100);
  assert.equal(await journal.consumeTelegramLink("expired", "1", "name", 101), undefined);
});
