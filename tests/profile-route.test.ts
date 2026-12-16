import assert from "node:assert/strict";
import test from "node:test";

const vault = "CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M";
const owner = "GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN";
const other = "GDSL47C2UQO6BSPGQG3UQNU2XM2WPL527XAGLCEVKFQTAKAE5BF76SXK";

test("profile routes validate owners, persist edits, and reject duplicate usernames", async (t) => {
  const previousDb = process.env.APP_DB_PATH;
  const previousVault = process.env.NEXT_PUBLIC_STELLAR_VAULT;
  process.env.APP_DB_PATH = ":memory:";
  process.env.NEXT_PUBLIC_STELLAR_VAULT = vault;
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  t.after(() => {
    forgetSharedJournal();
    if (previousDb === undefined) delete process.env.APP_DB_PATH;
    else process.env.APP_DB_PATH = previousDb;
    if (previousVault === undefined) delete process.env.NEXT_PUBLIC_STELLAR_VAULT;
    else process.env.NEXT_PUBLIC_STELLAR_VAULT = previousVault;
  });
  const route = await import("../src/app/api/profile/route.ts");

  const invalid = await route.GET(new Request("http://localhost/api/profile?owner=nope"));
  assert.equal(invalid.status, 400);

  const saved = await route.PUT(new Request("http://localhost/api/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner, username: "alice", displayName: "Alice", bio: "macro" }),
  }));
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { profile: { username: string } }).profile.username, "alice");

  const read = await route.GET(new Request("http://localhost/api/profile?owner=" + owner));
  assert.equal(read.status, 200);
  assert.equal((await read.json() as { profile: { displayName: string } }).profile.displayName, "Alice");

  const duplicate = await route.PUT(new Request("http://localhost/api/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner: other, username: "alice" }),
  }));
  assert.equal(duplicate.status, 409);

  const oversized = await route.PUT(new Request("http://localhost/api/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner, avatar: "data:image/png;base64," + "A".repeat(1_700_000) }),
  }));
  assert.equal(oversized.status, 413);
});
