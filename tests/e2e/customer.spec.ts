import { expect, test } from "@playwright/test";
import { connectFixture } from "./testnet-fixture.ts";

test("add funds with automatic account setup, share a payment link, and place a pooled prediction", async ({ page }) => {
  const fixture = await connectFixture(page, "Pooled", false);
  await page.goto("/portfolio?view=add");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await expect(page.getByText("Account connected.", { exact: true })).toBeVisible();
  const form = page.getByRole("region", { name: "Add test funds" });
  await page.getByRole("button", { name: "Add funds", pressed: true }).click();
  await expect(form).toBeVisible();
  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Withdraw funds" })).toBeVisible();
  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Withdraw funds" })).toBeVisible();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(form).toBeHidden();
  await page.getByRole("banner").getByRole("link", { name: "Add funds" }).click();
  await expect(form).toBeVisible();
  await form.getByRole("button", { name: "5 USDC", exact: true }).click();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await expect(page.getByText("Deposit confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["register", "deposit"]);
  await form.getByRole("button", { name: "Copy payment link" }).click();
  const link = await form.getByRole("textbox", { name: "Payment link" }).inputValue();
  expect(link).toContain("/pay/W");
  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Send a payment" })).toBeVisible();
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1");
  await page.getByRole("button", { name: "Send payment" }).click();
  await expect(page.getByText("Payment confirmed.", { exact: true })).toBeVisible();
  await page.goto("/markets/1?side=no");
  await expect(page.getByRole("button", { name: "No", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1");
  await expect(page.getByText("2.5 USDC", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review prediction" }).click();
  await page.getByRole("button", { name: "Confirm prediction" }).click();
  await expect(page.getByText("Prediction confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["register", "deposit", "deposit", "stake"]);
  await page.goto("/portfolio");
  await expect(page.getByRole("link", { name: /Will Cedar win/ })).toContainText("1 USDC");
});

test("positions render a live premium card, P&L, and chart after a trade", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.goto("/markets/1?side=yes");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await expect(page.getByText("Account connected.", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("2");
  await page.getByRole("button", { name: "Review purchase" }).click();
  await page.getByRole("button", { name: "Confirm purchase" }).click();
  await expect(page.getByText("Purchase confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["buy"]);

  await page.goto("/positions");
  await expect(page.getByRole("heading", { name: "Positions", exact: true })).toBeVisible();
  await expect(page.locator(".position-card")).toHaveCount(1);
  await expect(page.locator(".position-card")).toContainText("Mark value");
  await expect(page.locator(".position-card")).toContainText("P&L");
  await expect(page.locator(".price-chart").first()).toBeVisible();

  await page.goto("/activity");
  await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Trades" }).click();
  await expect(page.getByRole("link", { name: /Will Cedar win/ })).toContainText("Yes 2");

  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Username" }).fill("cedar_trader");
  await page.getByRole("textbox", { name: "Display name" }).fill("Cedar Trader");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("Profile saved.", { exact: true })).toBeVisible();
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: "Cedar Trader" })).toBeVisible();
  await expect(page.getByText(/@cedar_trader/).first()).toBeVisible();
});

test("preview an AMM purchase before connecting, decline and retry approval, sell and collect", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.goto("/markets/1");
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1.5");
  await expect(page.getByText("Payout if correct", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review purchase" }).click();
  await expect(page.getByText("Minimum shares", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Connect to continue" }).click();
  fixture.declineNext();
  await page.getByRole("button", { name: "Confirm purchase" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "declined" })).toBeVisible();
  expect(fixture.sent).toEqual([]);
  await page.getByRole("button", { name: "Confirm purchase" }).click();
  await expect(page.getByText("Purchase confirmed.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sell", exact: true }).click();
  await page.getByRole("textbox", { name: "Shares to sell" }).fill("1");
  await expect(page.getByText("Estimated proceeds", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review sale" }).click();
  await page.getByRole("button", { name: "Confirm sale" }).click();
  await expect(page.getByText("Sale confirmed.", { exact: true })).toBeVisible();
  fixture.settle("YES");
  await page.reload();
  await page.getByRole("button", { name: "Collect payout" }).click();
  await expect(page.getByText("Payout confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["buy", "sell", "claim"]);
});

test("withdraw to a linked Base wallet with an automatic fee and follow delivery", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.goto("/portfolio?view=withdraw");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await page.getByLabel("Send to").selectOption({ label: "Base wallet" });
  await page.getByRole("button", { name: "Connect payout wallet" }).click();
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("2");
  await expect(page.getByText("Maximum CCTP fee")).toHaveCount(0);
  await page.getByRole("button", { name: "Review withdrawal" }).click();
  await expect(page.getByText("0.0002 USDC", { exact: true })).toBeVisible();
  await expect(page.getByText("1.9998 USDC", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm withdrawal" }).click();
  await expect(page.getByText("Withdrawal request confirmed.", { exact: true })).toBeVisible();
  await page.goto("/activity");
  await expect(page.getByText("Sent from Stellar", { exact: true })).toBeVisible();
  fixture.deliver();
  await expect(page.getByText("Delivered", { exact: true })).toBeVisible({ timeout: 12_000 });
  await page.getByText("Receipts", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Delivery receipt" })).toBeVisible();
  expect(fixture.sent).toEqual(["withdraw_cctp"]);
  expect(fixture.withdrawalFees).toEqual([2_000n]);
});

test("withdraw to your connected wallet without entering a recipient", async ({ page }) => {
  const fixture = await connectFixture(page, "Pooled");
  await page.goto("/portfolio?view=withdraw");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("3");
  await expect(page.getByRole("textbox", { name: "Use another wallet address" })).toBeHidden();
  await page.getByRole("button", { name: "Review withdrawal" }).click();
  await expect(page.getByText("My wallet", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm withdrawal" }).click();
  await expect(page.getByText("Withdrawal confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["withdraw_stellar"]);
});

test("a changed market quote checks the pending approval before signing again", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  fixture.holdReceipts();
  await page.goto("/markets/1");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  const amount = page.getByRole("textbox", { name: "Amount in USDC" });
  const review = page.getByRole("button", { name: "Review purchase" });
  const confirm = page.getByRole("button", { name: "Confirm purchase" });
  const minimum = page.getByRole("definition").filter({ hasText: /^[0-9.]+$/ }).last();
  await amount.fill("1.5");
  await review.click();
  await expect(minimum).toBeVisible();
  const approvedMinimum = await minimum.innerText();
  await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => fixture.sent).toEqual(["buy"]);

  await page.reload();
  await expect(page.getByRole("banner").getByRole("link", { name: /USDC/ })).toBeVisible();
  await amount.fill("1.5");
  await review.click();
  await expect(minimum).not.toHaveText(approvedMinimum);
  await confirm.click();
  await expect(page.getByRole("status").filter({ hasText: "still checking" })).toBeVisible();
  expect(fixture.approvals).toEqual(["buy"]);

  fixture.releaseReceipts();
  await confirm.click();
  await expect(page.getByText("Purchase confirmed.", { exact: true })).toBeVisible();
  expect(fixture.sent).toEqual(["buy"]);
});

test("switching wallet accounts while a quote is prepared invalidates the review", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.goto("/markets/1");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1.5");
  await page.getByRole("button", { name: "Review purchase" }).click();
  fixture.switchWalletWhenPreparing("buy");
  await page.getByRole("button", { name: "Confirm purchase" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "wallet account changed" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm purchase" })).toHaveCount(0);
  expect(fixture.approvals).toEqual([]);
  expect(fixture.sent).toEqual([]);
});

test("a new withdrawal review uses the displayed fee after a declined approval", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.goto("/portfolio?view=withdraw");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  const quoteBaseWithdrawal = async () => {
    await page.getByLabel("Send to").selectOption({ label: "Base wallet" });
    await page.getByRole("button", { name: "Connect payout wallet" }).click();
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("2");
    await page.getByRole("button", { name: "Review withdrawal" }).click();
  };
  await quoteBaseWithdrawal();
  fixture.declineNext();
  await page.getByRole("button", { name: "Confirm withdrawal" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "declined" })).toBeVisible();

  fixture.setFee("3");
  await page.reload();
  await quoteBaseWithdrawal();
  await expect(page.getByText("0.0006 USDC", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm withdrawal" }).click();
  await expect(page.getByText("Withdrawal request confirmed.", { exact: true })).toBeVisible();
  expect(fixture.withdrawalFees).toEqual([6_000n]);
});

test("account lookup errors are visible before a deposit reaches wallet approval", async ({ page }) => {
  const fixture = await connectFixture(page, "Pooled", false);
  await page.goto("/portfolio?view=add");
  await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
  await expect(page.getByRole("banner").getByRole("link", { name: "0 USDC" })).toBeVisible();
  const form = page.getByRole("region", { name: "Add test funds" });
  await form.getByRole("button", { name: "5 USDC", exact: true }).click();
  fixture.failNextRead("account_id");
  await form.getByRole("button", { name: "Add funds" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Stellar could not return the vault state." })).toBeVisible();
  expect(fixture.approvals).toEqual([]);
});

test("open market prices refresh while the catalog stays on screen", async ({ page }) => {
  const fixture = await connectFixture(page, "Amm");
  await page.clock.install();
  await page.goto("/markets");
  await expect(page.getByRole("link", { name: "Yes 50¢" })).toBeVisible();
  fixture.reprice(30_000_000n);
  await page.clock.fastForward(15_000);
  await expect(page.getByRole("link", { name: "Yes 60¢" })).toBeVisible();
});

test("the curator can recover a failed terms save without another approval or an early broadcast", async ({ page }) => {
  const fixture = await connectFixture(page, "Pooled");
  let stageCount = 0;
  let staged = "";
  await page.route("**/api/markets", route => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    if (!body.staged) return route.fallback();
    if (++stageCount === 1) {
      staged = JSON.stringify(body);
      return route.fulfill({ status: 503, json: { error: "Terms storage is temporarily unavailable." } });
    }
    expect(JSON.stringify(body)).toBe(staged);
    return route.fulfill({ status: 202, json: { staged: true, relayed: true } });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "Connect curator wallet" }).click();
  await page.getByLabel("Question").fill("Will Cedar win the next final?");
  await page.getByLabel("Evidence URL").fill("https://example.org/results");
  await page.getByLabel("Event ID").fill("cedar-final-2");
  await page.getByLabel("Resolution rule").fill("Use the league result.");
  await page.getByLabel("Void rule").fill("Refund if cancelled.");
  const date = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString().slice(0, 16);
  await page.getByLabel("Betting cutoff (UTC)").fill(date(1));
  await page.getByLabel("Review starts (UTC)").fill(date(2));
  await page.getByLabel("Refund deadline (UTC)").fill(date(3));
  await page.getByRole("button", { name: "Create market" }).click();
  await expect(page.getByText("Terms storage is temporarily unavailable.")).toBeVisible();
  expect(fixture.sent).toEqual([]);
  await page.getByRole("button", { name: "Resume market creation" }).click();
  await expect(page.getByRole("link", { name: "View created market" })).toHaveAttribute("href", "/markets/2");
  expect(fixture.sent).toEqual(["create_market"]);
  expect(fixture.approvals).toEqual(["create_market"]);
});

test("the curator page waits for configuration before reporting missing access", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/config", async route => {
    await gate;
    await route.fulfill({ json: { vault: "", curator: "G" + "A".repeat(55), relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "" } });
  });
  await page.route("**/api/markets", route => route.fulfill({ json: [] }));
  await page.goto("/admin", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Checking curator access" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Curator wallet required" })).toHaveCount(0);
  release();
  await expect(page.getByRole("heading", { name: "Curator wallet required" })).toBeVisible();
});
