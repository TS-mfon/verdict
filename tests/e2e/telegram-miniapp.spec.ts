import { expect, test } from "@playwright/test";
import { SorobanDataBuilder, StrKey } from "@stellar/stellar-sdk";
import { SMART_ACCOUNT_DEFAULTS } from "../../src/lib/config.ts";
import { i128 } from "../../src/lib/stellar.ts";

const vault = StrKey.encodeContract(new Uint8Array(32).fill(7));
const linkedOwner = StrKey.encodeContract(new Uint8Array(32).fill(9));
const walletOwner = "GDFH6PR6Q4MK45SL4EVRX2EOCOQRKCAWHVRYFGWIITSFBN7YU4HLHWJY";
const rpcUrl = "https://rpc.miniapp.test";

function config() {
  return {
    vault, curator: "", relay: "", rpcUrl, genlayerExplorer: "",
    smartAccount: { enabled: true, rpcUrl, ...SMART_ACCOUNT_DEFAULTS },
  };
}

function session(owner: string, canWithdrawWithPasskey: boolean) {
  return {
    owner, canWithdrawWithPasskey, config: config(),
    profile: { owner, username: "ada_trader", displayName: "Ada Trader", linked: true },
    telegram: { id: 8336837732, username: "ada" },
  };
}

async function mockTelegram(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const target = window as unknown as { PublicKeyCredential?: unknown; Telegram?: unknown };
    target.PublicKeyCredential ??= function PublicKeyCredential() {};
    target.Telegram = {
      WebApp: {
        initData: "query_id=fixture&auth_date=1800000000&user=%7B%22id%22%3A8336837732%7D&hash=fixture",
        ready() {}, expand() {}, close() {}, setHeaderColor() {}, setBackgroundColor() {}, openLink() {},
        BackButton: { show() {}, hide() {}, onClick() {}, offClick() {} },
        HapticFeedback: { notificationOccurred() {}, impactOccurred() {} },
      },
    };
  });
}

async function mockApis(
  page: import("@playwright/test").Page,
  sessionHandler: (attempt: number) => { status: number; body: unknown },
  onSessionRequest?: (initData: string) => void,
) {
  let attempts = 0;
  await page.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({
    contentType: "application/javascript",
    body: "window.Telegram=window.Telegram||{WebApp:{initData:'',ready(){},expand(){},close(){},setHeaderColor(){},setBackgroundColor(){},BackButton:{show(){},hide(){},onClick(){},offClick(){}}}};",
  }));
  await page.route("**/api/config", route => route.fulfill({ json: config() }));
  await page.route("**/api/telegram/miniapp/session", route => {
    onSessionRequest?.(String((route.request().postDataJSON() as { initData?: string } | null)?.initData ?? ""));
    const reply = sessionHandler(attempts++);
    return route.fulfill({ status: reply.status, json: reply.body });
  });
  await page.route(rpcUrl + "/**", async route => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
    }
    const { method, id } = route.request().postDataJSON() as { method: string; id: number };
    if (method !== "simulateTransaction") return route.fulfill({ status: 500, json: { error: "unexpected" } });
    const result = {
      latestLedger: 100, minResourceFee: "100",
      transactionData: new SorobanDataBuilder().build().toXdr("base64"),
      results: [{ xdr: i128(75_000_000n).toXdr("base64"), auth: [] }],
    };
    return route.fulfill({ json: { jsonrpc: "2.0", id, result }, headers: { "access-control-allow-origin": "*" } });
  });
}

test("Telegram Mini App shows linked identity, vault balance, and the passkey unlock gate", async ({ page }) => {
  await mockTelegram(page);
  let received = "";
  await mockApis(page, () => ({ status: 200, body: session(linkedOwner, true) }), initData => { received = initData; });
  await page.goto("/tg/withdraw");
  await expect(page.getByRole("heading", { name: "Approve with your passkey" })).toBeVisible();
  await expect(page.locator(".tg-balance-card")).toContainText("7.5");
  await expect(page.locator(".tg-profile-card")).toContainText("Ada Trader");
  await expect(page.locator(".tg-profile-card")).toContainText("@ada_trader");
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toBeVisible();
  await expect(page.getByRole("banner")).toHaveCount(0);
  expect(received).toContain("query_id=fixture");
});

test("Telegram Mini App boots from the launch hash even when the Telegram SDK is unavailable", async ({ page }) => {
  await page.addInitScript(() => {
    const target = window as unknown as { PublicKeyCredential?: unknown; Telegram?: unknown };
    delete target.Telegram;
    target.PublicKeyCredential ??= function PublicKeyCredential() {};
  });
  let received = "";
  await mockApis(page, () => ({ status: 200, body: session(linkedOwner, true) }), initData => { received = initData; });
  const initData = "query_id=fixture&auth_date=1800000000&user=%7B%22id%22%3A8336837732%7D&hash=fixture";
  await page.goto(`/tg/withdraw#tgWebAppData=${encodeURIComponent(initData)}`);
  await expect(page.getByRole("heading", { name: "Approve with your passkey" })).toBeVisible();
  expect(received).toBe(initData);
});

test("Telegram Mini App explains that G-wallet accounts withdraw in the browser", async ({ page }) => {
  await mockTelegram(page);
  await mockApis(page, () => ({ status: 200, body: session(walletOwner, false) }));
  await page.goto("/tg/withdraw");
  await expect(page.getByRole("heading", { name: "Use your Stellar wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open portfolio" })).toBeVisible();
  await expect(page.getByText("One-tap passkey withdrawals are available for Verdict passkey smart accounts.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock with passkey" })).toHaveCount(0);
});

test("Telegram Mini App guides an unlinked chat back to Settings", async ({ page }) => {
  await mockTelegram(page);
  await mockApis(page, () => ({ status: 404, body: { error: "Link Telegram from Verdict Settings first, then reopen this Mini App.", code: "not-linked" } }));
  await page.goto("/tg/withdraw");
  await expect(page.getByRole("heading", { name: "Link Telegram first" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Settings" })).toBeVisible();
});

test("Telegram Mini App recovers from a temporary session failure with retry", async ({ page }) => {
  await mockTelegram(page);
  await mockApis(page, attempt => attempt === 0
    ? { status: 503, body: { error: "Your Verdict account is temporarily unavailable. Try again shortly.", code: "unavailable" } }
    : { status: 200, body: session(linkedOwner, true) });
  await page.goto("/tg/withdraw");
  await expect(page.getByRole("heading", { name: "We could not open your vault" })).toBeVisible();
  await expect(page.locator(".tg-state p[role=alert]")).toContainText("temporarily unavailable");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Approve with your passkey" })).toBeVisible();
});

test("Telegram Mini App tells browser visitors to open it from Telegram", async ({ page }) => {
  await mockApis(page, () => ({ status: 503, body: { error: "unexpected" } }));
  await page.goto("/tg/withdraw");
  await expect(page.getByRole("heading", { name: "Open this inside Telegram" })).toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole("link", { name: "Open web portfolio" })).toBeVisible();
});
