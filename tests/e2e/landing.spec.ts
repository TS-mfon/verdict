import { expect, test, type Page } from "@playwright/test";
import { connectFixture } from "./testnet-fixture.ts";

const now = Math.floor(Date.now() / 1_000);
const closeAt = now + 21 * 86_400;

function market(id: string, question: string, category: string, label: string, yesPrice: string, volume24hr: string) {
  return {
    id, creator: "GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN",
    kind: "Amm", termsHash: id.repeat(32).slice(0, 64),
    closesAt: closeAt, resolvesAt: closeAt + 60, resolveBy: closeAt + 1_000, state: "OPEN",
    terms: {
      version: 1, source_kind: "official", source_url: "https://example.org/results", source_event_id: id,
      question, resolution_rule: "Use the official result.", void_rule: "Refund if cancelled.",
      closes_at: closeAt, resolves_at: closeAt + 60, resolve_by: closeAt + 1_000,
    },
    metadata: {
      source: "polymarket", sourceId: id, question, category, categoryLabel: label,
      volume: volume24hr, volume24hr, yesPrice, noPrice: String(1 - Number(yesPrice)),
      oneDayPriceChange: "0.02", marketId: id, syncedAt: now,
    },
  };
}

const markets = [
  market("1", "Will Cedar win the final?", "sports", "Sports", "0.64", "95000"),
  market("2", "Will the port open by Friday?", "politics", "Politics", "0.31", "42000"),
];

const history = [
  { t: now - 4 * 86_400, yes: 0.58 }, { t: now - 3 * 86_400, yes: 0.6 },
  { t: now - 2 * 86_400, yes: 0.62 }, { t: now - 86_400, yes: 0.63 }, { t: now - 3_600, yes: 0.64 },
];

async function mockLanding(page: Page, config: Record<string, unknown> = {}) {
  await page.route(/\/api\/auth\/email\/session$/, route => route.fulfill({ json: { session: null } }));
  await page.route(/\/api\/config$/, route => route.fulfill({ json: {
    vault: "",
    curator: "", relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "",
    testFunds: true, emailAuth: true,
    smartAccount: {
      enabled: true, rpcUrl: "https://soroban-testnet.stellar.org",
      accountWasmHash: "c".repeat(64), webauthnVerifier: "C".repeat(56),
    },
    ...config,
  } }));
  await page.route(/\/api\/markets\/history\?/, route => route.fulfill({
    json: { histories: { "1": history, "2": history.map(point => ({ ...point, yes: 0.35 })) }, range: "1W" },
  }));
  await page.route(/\/api\/markets$/, route => route.fulfill({ json: markets }));
}

test.beforeEach(async ({ page }) => {
  await mockLanding(page);
});

test("landing renders discovery, charts, categories, and working market actions", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".pm-header")).toBeVisible();
  await expect(page.locator(".pm-connect-btn")).toHaveText("Connect wallet");
  await expect(page.locator(".pm-featured")).toBeVisible();
  await expect(page.locator(".pm-featured h2")).toHaveText("Will Cedar win the final?");
  await expect(page.locator(".pm-trend-line")).toHaveCount(1);
  await expect(page.locator(".pm-card")).toHaveCount(2);
  await expect(page.locator(".pm-card .pm-card-question").first()).toHaveText("Will Cedar win the final?");

  const hotOverflow = await page.locator(".pm-hot").evaluate(element => element.scrollWidth - element.clientWidth);
  expect(hotOverflow).toBeLessThanOrEqual(1);

  await page.getByRole("tab", { name: /Politics/ }).click();
  await expect(page.locator(".pm-card")).toHaveCount(1);
  await expect(page.locator(".pm-card .pm-card-question")).toHaveText("Will the port open by Friday?");
});

test("Connect wallet opens the auth modal and market clicks carry intent", async ({ page }) => {
  await page.goto("/");
  await page.locator(".pm-connect-btn").click();
  const dialog = page.getByRole("dialog", { name: "Connect to Verdict" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Continue with email/ })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: /Create a passkey account/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.locator(".pm-card").first().locator(".pm-card-question").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByText("You're taking a side on")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Will Cedar win the final?")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.locator(".pm-card").first().locator(".pm-side.yes").click();
  await expect(page.getByText(/YES · You're taking a side on/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
});

test("Continue with email opens the signup and sign-in forms", async ({ page }) => {
  await page.goto("/");
  await page.locator(".pm-connect-btn").click();
  await page.getByRole("button", { name: /Continue with email/ }).click();
  await expect(page.getByRole("dialog", { name: "Create your account" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Create account" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Sign in" }).click();
  await expect(page.getByRole("dialog", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with email" })).toBeVisible();
});

test("the email option stays visible and explains when it is not configured", async ({ page }) => {
  await page.route(/\/api\/config$/, route => route.fulfill({ json: {
    vault: "",
    curator: "", relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "",
    testFunds: true, emailAuth: false,
    smartAccount: {
      enabled: true, rpcUrl: "https://soroban-testnet.stellar.org",
      accountWasmHash: "c".repeat(64), webauthnVerifier: "C".repeat(56),
    },
  } }));
  await page.goto("/");
  await page.locator(".pm-connect-btn").click();
  const email = page.getByRole("button", { name: /Continue with email/ });
  await expect(email).toBeDisabled();
  await expect(page.getByText("Email sign-in is not configured on this deployment yet.")).toBeVisible();
});

test("search shortcut filters markets and Escape clears the query", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("/");
  const search = page.getByRole("searchbox", { name: "Search markets", exact: true }).first();
  await expect(search).toBeFocused();
  await search.fill("Cedar");
  await expect(page.locator(".pm-card")).toHaveCount(1);
  await expect(page.locator(".pm-card .pm-card-question")).toHaveText("Will Cedar win the final?");
  await search.fill("no-such-market");
  await expect(page.locator(".pm-card")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No markets match those filters" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.locator(".pm-card")).toHaveCount(2);
});

test("connecting from the landing sends a trader straight to the market index", async ({ page }) => {
  await connectFixture(page, "Amm");
  await page.goto("/");
  await page.locator(".pm-connect-btn").click();
  await page.getByRole("button", { name: /Connect a Stellar wallet/ }).click();
  await expect(page).toHaveURL(/\/markets$/);
  await expect(page.getByRole("heading", { name: "Prediction markets" })).toBeVisible();
});

test("the small-screen landing stays readable, interactive, and overflow-free", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".pm-featured")).toBeVisible();
  await expect(page.locator(".pm-connect-btn")).toBeVisible();
  await expect(page.locator(".pm-topics")).toBeVisible();
  await expect(page.locator(".pm-card")).toHaveCount(2);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.locator(".pm-card").first().locator(".pm-card-question").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});
