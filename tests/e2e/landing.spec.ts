import { expect, test } from "@playwright/test";
import { connectFixture } from "./testnet-fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/config", route => route.fulfill({ json: {
    vault: "", curator: "", relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "",
  } }));
});

test("the landing responds to pause, keyboard steering, and chapter links", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const motion = page.getByRole("button", { name: "Auto-diving" });
  await expect(motion).toBeVisible();
  await expect(page.locator(".dive-canvas")).toHaveAttribute("data-input-ready", "true");
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Paused" })).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(700, 470);
  await page.mouse.wheel(0, 320);
  await expect(page.getByRole("button", { name: "Auto-diving" })).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Paused" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Auto-diving" })).toHaveAttribute("aria-pressed", "false");

  await page.getByRole("button", { name: "Chapter 04 / Route" }).click();
  await expect(page.locator(".chapter-label")).toHaveText("04 / Route");
  await expect(page.locator(".chapter-label")).toHaveAttribute("aria-live", "polite");
});

test("connecting from the landing sends a trader straight to the market index", async ({ page }) => {
  await connectFixture(page, "Amm");
  await page.goto("/");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page).toHaveURL(/\/markets$/);
  await expect(page.getByRole("heading", { name: "Prediction markets" })).toBeVisible();
  await expect(page.getByText("Account connected.", { exact: true })).toBeVisible();
});

test("reduced motion disables the drift but keeps manual movement available", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const reduced = page.getByRole("button", { name: "Reduced motion" });
  await expect(reduced).toBeVisible();
  await expect(reduced).toBeDisabled();
  const label = page.locator(".chapter-label");
  const before = await label.textContent();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => label.textContent()).not.toBe(before);
});

test("the small-screen landing keeps the hero readable without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator(".dive-chapter h1")).toBeVisible();
  await expect(page.locator(".dive-cards")).toBeHidden();
  await expect(page.locator(".dive-ruler")).toBeHidden();
  await expect(page.locator(".scroll-hint")).toBeHidden();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
