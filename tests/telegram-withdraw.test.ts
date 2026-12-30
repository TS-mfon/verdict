import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Networks, SorobanDataBuilder, StrKey } from "@stellar/stellar-sdk";
import { i128 } from "../src/lib/stellar.ts";
import { Journal } from "../src/server/journal.ts";
import { rpcServer } from "./worker/rpc-fixture.ts";

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const contractOwner = StrKey.encodeContract(Buffer.alloc(32, 9));
const telegramOwner = StrKey.encodeContract(Buffer.alloc(32, 13));
const ORIGIN = "https://verdict.example";

// A deterministic G-account for the extension-wallet branch.
const G_OWNER = "GDFH6PR6Q4MK45SL4EVRX2EOCOQRKCAWHVRYFGWIITSFBN7YU4HLHWJY";

async function setup(t: TestContext, smartAccounts: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "verdict-tg-withdraw-"));
  const path = join(directory, "markets.sqlite");
  const rpcUrl = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    if (method === "simulateTransaction") {
      return {
        latestLedger: 100,
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder().build().toXdr("base64"),
        results: [{ xdr: i128(75_000_000n).toXdr("base64"), auth: [] }],
      };
    }
    throw new Error("Unexpected Stellar RPC method " + method);
  });
  const previous = process.env;
  process.env = {
    ...previous,
    APP_DB_PATH: path,
    NEXT_PUBLIC_STELLAR_VAULT: vault,
    NEXT_PUBLIC_STELLAR_RPC_URL: rpcUrl,
    NEXT_PUBLIC_SMART_ACCOUNTS: smartAccounts ? "true" : "false",
  };
  const journal = new Journal(path);
  journal.bindVault(vault);
  for (const [owner, chatId, username] of [
    [contractOwner, "101", "passkey_trader"],
    [G_OWNER, "202", "wallet_trader"],
    [telegramOwner, "303", "unlinked_trader"],
  ] as const) {
    journal.saveProfile(owner, { username });
    journal.createTelegramLink(owner, "code_" + chatId, Math.floor(Date.now() / 1_000) + 600);
    journal.consumeTelegramLink("code_" + chatId, chatId, username);
  }
  journal.close();
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();
  t.after(async () => {
    forgetSharedJournal();
    process.env = previous;
    await rm(directory, { recursive: true, force: true });
  });
}

function privateUpdate(chatId: number, text = "/withdraw") {
  return { update_id: 1, message: { message_id: 1, chat: { id: chatId, type: "private" }, text } };
}

function hasMiniAppButton(buttons: { web_app?: { url: string } }[][] | undefined) {
  return !!buttons?.some(row => row.some(button => button.web_app?.url === ORIGIN + "/tg/withdraw"));
}

test("Telegram /withdraw refuses group chats and unlinked chats", async (t) => {
  await setup(t, true);
  const { commandReply } = await import("../src/server/telegram.ts");
  const group = await commandReply({ name: "withdraw", args: [] },
    { update_id: 1, message: { message_id: 1, chat: { id: 101, type: "group" }, text: "/withdraw" } },
    { origin: ORIGIN });
  assert.match(group!.text, /private chat/i);
  assert.equal(group!.buttons, undefined);

  const unlinked = await commandReply({ name: "withdraw", args: [] }, privateUpdate(999), { origin: ORIGIN });
  assert.match(unlinked!.text, /not linked/i);
  assert.equal(hasMiniAppButton(unlinked!.buttons), false);
  assert.equal(unlinked!.buttons?.[0][0].url, ORIGIN + "/settings");
});

test("Telegram /withdraw gives a passkey smart account a Mini App button without an operator grant", async (t) => {
  await setup(t, true);
  const { commandReply } = await import("../src/server/telegram.ts");
  const reply = await commandReply({ name: "withdraw", args: [] }, privateUpdate(101), { origin: ORIGIN });
  assert.match(reply!.text, /7\.5 USDC/);
  assert.match(reply!.text, /one-tap passkey approval/i);
  assert.equal(hasMiniAppButton(reply!.buttons), true);
  assert.equal(reply!.buttons?.[0][0].web_app?.url, ORIGIN + "/tg/withdraw");

  const portfolio = await commandReply({ name: "portfolio", args: [] }, privateUpdate(101, "/portfolio"), {
    origin: ORIGIN,
    fetchImpl: (async () => Response.json([])) as typeof fetch,
  });
  assert.equal(hasMiniAppButton(portfolio!.buttons), true);
});

test("Telegram /withdraw falls back to the browser portfolio when passkey accounts are disabled", async (t) => {
  await setup(t, false);
  const { commandReply } = await import("../src/server/telegram.ts");
  const reply = await commandReply({ name: "withdraw", args: [] }, privateUpdate(101), { origin: ORIGIN });
  assert.match(reply!.text, /not enabled/i);
  assert.equal(hasMiniAppButton(reply!.buttons), false);
  assert.equal(reply!.buttons?.[0][0].url, ORIGIN + "/portfolio?view=withdraw");
});

test("Telegram /withdraw sends a Stellar G-wallet owner to the browser portfolio", async (t) => {
  await setup(t, true);
  const { commandReply } = await import("../src/server/telegram.ts");
  const reply = await commandReply({ name: "withdraw", args: [] }, privateUpdate(202), { origin: ORIGIN });
  assert.match(reply!.text, /7\.5 USDC/);
  assert.match(reply!.text, /Stellar wallet/i);
  assert.equal(hasMiniAppButton(reply!.buttons), false);
  assert.equal(reply!.buttons?.[0][0].url, ORIGIN + "/portfolio?view=withdraw");
});

test("Telegram /portfolio keeps web_app buttons out of group chats", async (t) => {
  await setup(t, true);
  const { commandReply } = await import("../src/server/telegram.ts");
  const reply = await commandReply({ name: "portfolio", args: [contractOwner] }, {
    update_id: 1,
    message: { message_id: 1, chat: { id: 101, type: "group" }, text: `/portfolio ${contractOwner}` },
  }, {
    origin: ORIGIN,
    fetchImpl: (async () => Response.json([])) as typeof fetch,
  });
  assert.equal(hasMiniAppButton(reply!.buttons), false);
  assert.equal(reply!.buttons?.some(row => row.some(button => button.url?.includes("/portfolio?view=withdraw"))), true);
});
