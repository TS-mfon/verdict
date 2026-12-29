import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { muxedDepositAddress } from "../../src/lib/stellar.ts";
import { expect, test } from "@playwright/test";

const now = Math.floor(Date.now() / 1000);
const creator = Keypair.random().publicKey();
const vault = StrKey.encodeContract(new Uint8Array(32).fill(5));
test.beforeEach(async ({ page }) => {
  await page.route("**/api/config", route => route.fulfill({ json: {
    vault: "", curator: "", relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "",
  } }));
});
const fixture = (id: string, kind: "Pooled" | "Amm", question: string, outcome?: "YES") => ({
  id, kind, creator, state: outcome ? "SETTLED" : "OPEN", outcome,
  termsHash: "a".repeat(64),
  closesAt: now + (outcome ? -3600 : 3600), resolvesAt: now + 5000, resolveBy: now + 10_000,
  terms: {
    version: 1, question, source_kind: "official", source_url: "https://example.com/results", source_event_id: id,
    resolution_rule: "Use the official published result.", void_rule: "Void a canceled event.",
    closes_at: now + (outcome ? -3600 : 3600), resolves_at: now + 5000, resolve_by: now + 10_000,
  },
});

test("filter and search the catalog, then open a tradable market and switch to selling", async ({ page }) => {
  await page.route("**/api/markets", route => route.fulfill({ json: [
    fixture("1", "Pooled", "Will North win the final?"),
    fixture("2", "Amm", "Will Harbor win on Saturday?"),
  ] }));
  await page.goto("/markets");
  await expect(page.getByRole("heading", { name: "Prediction markets" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Will North/ })).toBeVisible();
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await page.getByRole("button", { name: "Tradable", exact: true }).click();
  await expect(page.getByRole("link", { name: /Will North/ })).toHaveCount(0);
  await page.getByRole("searchbox").fill("missing");
  await expect(page.getByRole("heading", { name: "No matching markets" })).toBeVisible();
  await page.getByRole("searchbox").fill("Harbor");
  await page.getByRole("link", { name: /Will Harbor/ }).click();
  await expect(page.getByRole("heading", { name: "Trade shares" })).toBeVisible();
  await page.getByRole("button", { name: "Sell", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Shares to sell" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Official source" })).toHaveAttribute("href", "https://example.com/results");
});

test("the glass market index shatters into the five settlement moves and reassembles", async ({ page }) => {
  await page.route("**/api/markets", route => route.fulfill({ json: [
    fixture("1", "Pooled", "Will North win the final?"),
    fixture("2", "Amm", "Will Harbor win on Saturday?", "YES"),
  ] }));
  await page.goto("/markets");
  await expect(page.getByRole("heading", { name: "Prediction markets" })).toBeVisible();
  await page.getByRole("button", { name: /How settlement works/ }).click();
  await expect(page.getByRole("heading", { name: /Real-time settlement/ })).toBeVisible();
  await expect(page.getByText("Terms first", { exact: true })).toBeVisible();
  await expect(page.getByText("A final verdict stays final", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to markets" }).click();
  await expect(page.getByText("Terms first", { exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: /How settlement works/ })).toBeFocused();

  await page.getByRole("button", { name: /How settlement works/ }).click();
  await expect(page.getByText("Terms first", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("Terms first", { exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: /How settlement works/ })).toBeFocused();

  await page.getByRole("button", { name: /How settlement works/ }).click();
  await expect(page.getByText("Terms first", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to the board" }).click();
  await expect(page.getByText("Terms first", { exact: true })).toBeHidden();
  await expect(page).toHaveURL(/#market-index$/);
});

test("a starred market persists across reloads and filters to the watchlist", async ({ page }) => {
  await page.route("**/api/markets", route => route.fulfill({ json: [
    fixture("1", "Pooled", "Will North win the final?"),
    fixture("2", "Amm", "Will Harbor win on Saturday?"),
  ] }));
  await page.goto("/markets");
  const north = page.locator(".market-card").filter({ hasText: "Will North win the final?" });
  const harbor = page.locator(".market-card").filter({ hasText: "Will Harbor win on Saturday?" });
  await north.getByRole("button", { name: "Watch Will North win the final?" }).click();
  await expect(north.getByRole("button", { name: "Stop watching Will North win the final?" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Watching", exact: true }).click();
  await expect(north).toBeVisible();
  await expect(harbor).toHaveCount(0);

  await page.reload();
  await expect(north.getByRole("button", { name: "Stop watching Will North win the final?" })).toBeVisible();
  await page.getByRole("button", { name: "Watching", exact: true }).click();
  await expect(north).toBeVisible();
  await expect(harbor).toHaveCount(0);
});

test("settled markets expose their rules and evidence links", async ({ page }) => {
  await page.route("**/api/markets", route => route.fulfill({ json: [
    { ...fixture("1", "Pooled", "Did North win the final?", "YES"), settlementTx: "c".repeat(64) },
  ] }));
  await page.goto("/markets/1");
  await expect(page.getByText("YES won", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Stellar settlement" })).toBeHidden();
  await page.getByText("Receipts and source details", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Stellar settlement" })).toHaveAttribute("href", /stellar\.expert.*c{64}$/);
  await expect(page.getByText("This market has settled.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Amount in USDC" })).toHaveCount(0);
});

test("payment links validate that the W address belongs to the configured vault", async ({ page }) => {
  await page.unroute("**/api/config");
  await page.route("**/api/config", route => route.fulfill({ json: {
    vault, curator: creator, relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "",
  } }));
  const address = muxedDepositAddress(vault, 14n);
  await page.goto("/pay/" + address);
  await expect(page.getByText(address, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button", { name: "Connect account" })).toBeVisible();
  await page.goto("/pay/" + muxedDepositAddress(StrKey.encodeContract(new Uint8Array(32).fill(6)), 14n));
  await expect(page.getByText("This payment link is invalid. Ask the recipient for a new one.")).toBeVisible();
});

test("a payment link offers a retry when the vault configuration request fails", async ({ page }) => {
  let failed = true;
  await page.route("**/api/config", route => failed
    ? route.fulfill({ status: 503, json: { error: "Vault unavailable" } })
    : route.fulfill({ json: { vault, curator: creator, relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "" } }));
  await page.goto("/pay/" + muxedDepositAddress(vault, 14n));
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Payments are temporarily unavailable");
  failed = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("main").getByRole("button", { name: "Connect account" })).toBeVisible();
});
