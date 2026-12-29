#!/usr/bin/env node

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { connectFixture } from "../tests/e2e/testnet-fixture.ts";

const baseURL = process.env.UI_AGENT_BASE_URL || "http://127.0.0.1:3121";
const artifactDir = path.resolve("artifacts");
const screenshotDir = path.resolve("test-results/ui-agent");
const startedAt = new Date();
const selected = new Set((process.env.UI_AGENT_SCENARIOS || "").split(",").map(value => value.trim()).filter(Boolean));

type Severity = "high" | "medium" | "low" | "observation";
type Finding = { severity: Severity; scenario: string; title: string; detail: string };
type Step = { scenario: string; action: string; status: "pass" | "fail"; detail: string; ms: number };
type Layout = { overflow: number; duplicateIds: string[]; unlabeled: string[]; missingAlt: string[]; headings: string[] };
type ScenarioResult = {
  name: string;
  viewport: string;
  consoleErrors: string[];
  pageErrors: string[];
  requestFailures: string[];
  layout: Layout;
  screenshots: string[];
};

const findings: Finding[] = [];
const steps: Step[] = [];
const scenarios: ScenarioResult[] = [];

function addFinding(severity: Severity, scenario: string, title: string, detail: string) {
  findings.push({ severity, scenario, title, detail });
}

async function note(scenario: string, action: string, fn: () => Promise<string | void>) {
  const start = Date.now();
  try {
    const detail = await fn();
    steps.push({ scenario, action, status: "pass", detail: detail || "", ms: Date.now() - start });
    console.log(`PASS ${scenario}: ${action}`);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ scenario, action, status: "fail", detail, ms: Date.now() - start });
    addFinding("high", scenario, action, detail);
    console.log(`FAIL ${scenario}: ${action} — ${detail}`);
    return false;
  }
}

function probe(scenario: string, title: string, condition: boolean, detail: string, severity: Severity = "medium") {
  steps.push({ scenario, action: title, status: condition ? "pass" : "fail", detail, ms: 0 });
  console.log(`${condition ? "PASS" : "FAIL"} ${scenario}: ${title}${condition ? "" : " — " + detail}`);
  if (!condition) addFinding(severity, scenario, title, detail);
  return condition;
}

async function visible(locator: Locator, timeout = 10_000) {
  await locator.waitFor({ state: "visible", timeout });
  return locator;
}

async function text(locator: Locator) {
  return ((await locator.textContent()) || "").trim();
}

function watch(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const requestFailures: string[] = [];
  page.on("console", message => {
    if (message.type() !== "error") return;
    const value = message.text();
    if (/Download the React DevTools|Fast Refresh|\[HMR\]/i.test(value)) return;
    consoleErrors.push(value);
  });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => {
    const failure = request.failure()?.errorText || "";
    if (failure.includes("ERR_ABORTED")) return;
    if (/favicon\.ico|\/_next\/webpack-hmr|\/_next\/static\/chunks\/webpack/i.test(request.url())) return;
    requestFailures.push(`${request.method()} ${request.url()} ${failure}`);
  });
  return { consoleErrors, pageErrors, requestFailures };
}

async function inspect(page: Page) {
  const result = await page.evaluate(`(() => {
    function shown(element) {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && box.width > 1 && box.height > 1;
    }
    function labelled(element) {
      if (element.getAttribute("aria-label")?.trim() || element.getAttribute("aria-labelledby")?.trim()) return true;
      if (element.labels?.length) return true;
      if (element.getAttribute("title")?.trim()) return true;
      if (element instanceof HTMLImageElement && element.alt.trim()) return true;
      return !!((element.innerText || element.textContent || "").trim());
    }
    const interactive = [...document.querySelectorAll("button,a[href],input:not([type=hidden]),select,textarea,summary")].filter(shown);
    const ids = [...document.querySelectorAll("[id]")].map(element => element.id).filter(Boolean);
    return {
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      duplicateIds: [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))],
      unlabeled: interactive.filter(element => !labelled(element)).map(element => element.outerHTML.slice(0, 180)),
      missingAlt: [...document.querySelectorAll("img")].filter(image => !image.alt.trim()).map(image => image.outerHTML.slice(0, 180)),
      headings: [...document.querySelectorAll("h1,h2,h3")].filter(shown).map(heading => heading.tagName + ": " + (heading.textContent || "").trim()),
    };
  })()`);
  return result as Layout;
}

async function capture(page: Page, scenario: string, label: string) {
  const file = path.join(screenshotDir, `${scenario}-${label}.png`);
  await page.screenshot({ path: file, fullPage: false });
  return path.relative(process.cwd(), file);
}

async function finishScenario(name: string, viewport: string, page: Page, log: ReturnType<typeof watch>, screenshots: string[]) {
  const layout = await inspect(page);
  const result: ScenarioResult = { name, viewport, ...log, layout, screenshots };
  scenarios.push(result);
  if (layout.overflow > 1) addFinding("high", name, "Horizontal overflow", `${layout.overflow}px of horizontal overflow at ${viewport}.`);
  if (layout.duplicateIds.length) addFinding("medium", name, "Duplicate DOM ids", layout.duplicateIds.join(", "));
  if (layout.unlabeled.length) addFinding("medium", name, "Interactive controls without accessible names", layout.unlabeled.join("\n"));
  if (layout.missingAlt.length) addFinding("medium", name, "Images without alt text", layout.missingAlt.join("\n"));
  if (log.consoleErrors.length) addFinding("high", name, "Console errors", log.consoleErrors.join("\n"));
  if (log.pageErrors.length) addFinding("high", name, "Uncaught page errors", log.pageErrors.join("\n"));
  if (log.requestFailures.length) addFinding("medium", name, "Failed requests", log.requestFailures.join("\n"));
  console.log(`DONE ${name}: ${steps.filter(step => step.scenario === name && step.status === "pass").length} pass, ${steps.filter(step => step.scenario === name && step.status === "fail").length} fail.`);
  await writeReports();
}

async function newScenario(browser: Browser, name: string, viewport: { width: number; height: number }, mobile = false) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile,
    reducedMotion: "no-preference", colorScheme: "light",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(Number(process.env.UI_AGENT_ACTION_TIMEOUT_MS || 10_000));
  page.setDefaultNavigationTimeout(30_000);
  const log = watch(page);
  const fixture = await connectFixture(page, "Amm");
  const screenshots: string[] = [];
  return { context, page, log, fixture, screenshots, name, viewport: `${viewport.width}x${viewport.height}` };
}

async function go(page: Page, route: string) {
  await page.goto(baseURL + route, { waitUntil: "networkidle", timeout: 30_000 });
  await page.waitForTimeout(250);
}

async function scenarioLanding(browser: Browser) {
  const scenario = "landing-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 960 });
  const { page, screenshots, fixture } = run;
  await page.route("**/api/config", route => route.fulfill({ json: {
    vault: fixture.vault, curator: "", relay: "", rpcUrl: fixture.rpcUrl, genlayerExplorer: "",
    testFunds: true, emailAuth: true,
    smartAccount: {
      enabled: true, rpcUrl: fixture.rpcUrl, accountWasmHash: "c".repeat(64), webauthnVerifier: "C".repeat(56),
    },
  } }));
  await note(scenario, "Open the discovery landing", async () => {
    await go(page, "/");
    await visible(page.locator(".pm-header"));
    await visible(page.locator(".pm-featured"));
    await visible(page.locator(".pm-topics"));
    await visible(page.locator(".pm-card").first());
    const connect = await text(page.locator(".pm-connect-btn"));
    if (connect !== "Connect wallet") throw new Error(`Header CTA read "${connect}" instead of "Connect wallet".`);
    return "Header, featured market, topic rail, and market cards rendered.";
  });
  await note(scenario, "Featured chart and hot topics render without clipping", async () => {
    await visible(page.locator(".pm-trend-line"));
    const overflow = await page.locator(".pm-hot").evaluate(element => element.scrollWidth - element.clientWidth) as number;
    if (overflow > 1) throw new Error(`Hot topics overflow by ${overflow}px.`);
    return "Featured probability chart and hot topics are readable.";
  });
  await note(scenario, "Category rail filters the market grid", async () => {
    const tab = page.locator(".pm-topic").filter({ hasNotText: "All topics" }).first();
    await visible(tab);
    const label = await text(tab);
    await tab.click();
    await visible(page.locator(".pm-card").first());
    if (await tab.getAttribute("aria-selected") !== "true") throw new Error("Category tab did not become selected.");
    await page.getByRole("tab", { name: /All topics/ }).click();
    return `Category "${label}" filtered the market grid.`;
  });
  await note(scenario, "Keyboard search focuses, filters, and clears", async () => {
    await page.evaluate("(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); })()");
    await page.keyboard.press("/");
    const search = page.getByRole("searchbox", { name: "Search markets", exact: true }).first();
    await visible(search);
    if (!(await search.evaluate(element => element === document.activeElement))) throw new Error("/ did not focus the market search.");
    await search.fill("Cedar");
    await visible(page.locator(".pm-card").first());
    await page.keyboard.press("Escape");
    if ((await search.inputValue()) !== "") throw new Error("Escape did not clear the search.");
    return "Search shortcut, filter, and Escape reset work.";
  });
  await note(scenario, "Connect wallet exposes wallet, email, and passkey auth", async () => {
    await page.locator(".pm-connect-btn").click();
    const dialog = page.getByRole("dialog", { name: "Connect to Verdict" });
    await visible(dialog);
    await visible(dialog.getByRole("button", { name: /Connect a Stellar wallet/ }));
    await visible(dialog.getByRole("button", { name: /Continue with email/ }));
    await visible(dialog.getByRole("button", { name: /Create a passkey account/ }));
    return "All three onboarding paths are available.";
  });
  await note(scenario, "Email auth switches between signup and sign-in", async () => {
    await page.getByRole("button", { name: /Continue with email/ }).click();
    await visible(page.getByRole("dialog", { name: "Create your account" }));
    await page.getByRole("tab", { name: "Sign in" }).click();
    await visible(page.getByRole("dialog", { name: "Welcome back" }));
    await page.keyboard.press("Escape");
    return "Signup and sign-in forms are reachable from the landing.";
  });
  await note(scenario, "Market card and side buttons carry trading intent", async () => {
    await page.locator(".pm-card").first().locator(".pm-card-question").click();
    await visible(page.getByText("You're taking a side on"));
    await page.keyboard.press("Escape");
    await page.locator(".pm-card").first().locator(".pm-side.yes").click();
    await visible(page.getByText(/YES · You're taking a side on/));
    await page.keyboard.press("Escape");
    await visible(page.locator(".pm-card").first());
    return "Card and YES actions open auth with the selected market.";
  });
  screenshots.push(await capture(page, scenario, "landing"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioMarkets(browser: Browser) {
  const scenario = "markets-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 1050 });
  const { page, screenshots } = run;
  await note(scenario, "Open the glass market index", async () => {
    await go(page, "/markets");
    await visible(page.getByRole("heading", { name: "Prediction markets" }));
    const openMetric = page.locator(".glass-metric").filter({ hasText: "Open" }).locator("strong");
    const deadline = Date.now() + 5_000;
    let open = await text(openMetric);
    while (Date.now() < deadline && open === "—") {
      await page.waitForTimeout(50);
      open = await text(openMetric);
    }
    if (open !== "1") throw new Error(`Expected one open fixture market, saw ${open}.`);
    return "Hero metrics and heading rendered.";
  });
  await note(scenario, "Shatter the index into the settlement explainer", async () => {
    await page.getByRole("button", { name: /How settlement works/ }).click();
    await visible(page.getByRole("heading", { name: /Real-time settlement/ }));
    await visible(page.getByText("Terms first", { exact: true }));
    return "Five-step settlement view visible.";
  });
  await note(scenario, "Escape closes the settlement explainer", async () => {
    await page.keyboard.press("Escape");
    const ariaHidden = await page.locator(".glass-definitions").getAttribute("aria-hidden");
    await page.getByText("Terms first", { exact: true }).waitFor({ state: "hidden", timeout: 2_000 });
    await page.waitForTimeout(50);
    const focused = await page.evaluate("document.activeElement?.textContent?.trim() || ''") as string;
    if (ariaHidden !== "true") throw new Error(`The explainer stayed exposed to assistive technology: aria-hidden=${ariaHidden}.`);
    if (!/How settlement works/.test(focused)) throw new Error(`Escape returned focus to ${focused || "nothing"}.`);
    return "Escape hid the explainer and returned focus to How settlement works.";
  });
  await note(scenario, "Back returns focus to the index control", async () => {
    await page.getByRole("button", { name: /How settlement works/ }).click();
    await visible(page.getByText("Terms first", { exact: true }));
    await page.getByRole("button", { name: "Back to markets" }).click();
    await page.waitForTimeout(350);
    const focused = await page.evaluate("document.activeElement?.textContent?.trim() || ''") as string;
    if (!/How settlement works/.test(focused)) throw new Error(`Focus returned to ${focused || "nothing"}.`);
    return "Focus returned to How settlement works.";
  });
  await note(scenario, "Reopen the explainer and use the board link", async () => {
    await page.getByRole("button", { name: /How settlement works/ }).click();
    await visible(page.getByText("Terms first", { exact: true }));
    await page.getByRole("link", { name: /Back to the board/ }).click();
    await page.waitForTimeout(700);
    const y = await page.evaluate("scrollY") as number;
    const stillOpen = await page.getByText("Terms first", { exact: true }).isVisible();
    if (stillOpen) throw new Error("Back to the board left the explainer open instead of returning to the market board.");
    return `Board reached at y=${y}.`;
  });
  await note(scenario, "Keyboard search shortcut and clear", async () => {
    await page.keyboard.press("/");
    const search = page.getByRole("searchbox", { name: "Search markets" });
    if (!(await page.evaluate("document.activeElement === document.querySelector('input[type=search][aria-label=\"Search markets\"]')"))) throw new Error("Slash did not focus search.");
    await search.fill("no-such-question");
    await visible(page.getByRole("heading", { name: "No matching markets" }));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    if ((await search.inputValue()) !== "") throw new Error("Escape did not clear search.");
    return "Search focused, empty state shown, Escape cleared.";
  });
  await note(scenario, "Watch, filter, reload, and keep the watchlist", async () => {
    const card = page.locator(".market-card").first();
    await card.getByRole("button", { name: /^Watch / }).click();
    await page.getByRole("button", { name: "Watching", exact: true }).click();
    await visible(card);
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Watching", exact: true }).click();
    await visible(page.locator(".market-card").first());
    return "Watchlist survived reload.";
  });
  await note(scenario, "Open a market and copy its share link", async () => {
    await page.locator(".market-card h2 a").first().click();
    await visible(page.getByRole("heading", { name: "Will Cedar win the final?" }));
    await page.getByRole("button", { name: "Share" }).click();
    await page.waitForTimeout(100);
    const copied = await page.evaluate("navigator.clipboard.readText()") as string;
    if (!copied.endsWith("/markets/1")) throw new Error(`Clipboard contained ${copied}.`);
    return "Share link copied.";
  });
  await note(scenario, "Rules and source are reachable", async () => {
    await page.getByText("Receipts and source details", { exact: true }).click();
    await visible(page.getByRole("link", { name: /Official source/ }));
    return "Official source link visible.";
  });
  screenshots.push(await capture(page, scenario, "market-detail"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioTrading(browser: Browser) {
  const scenario = "trading-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 1050 });
  const { page, fixture, screenshots } = run;
  await note(scenario, "Connect a wallet and open the trade ticket", async () => {
    await go(page, "/markets/1");
    await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
    await visible(page.getByRole("banner").getByRole("link", { name: /USDC/ }));
    await visible(page.getByRole("textbox", { name: "Amount in USDC" }));
    return "Wallet connected and balance shown.";
  });
  await note(scenario, "Reject non-positive and malformed amounts", async () => {
    const amount = page.getByRole("textbox", { name: "Amount in USDC" });
    for (const value of ["0", "-1", "1e3", ".", "NaN"]) {
      await amount.fill(value);
      await page.waitForTimeout(60);
      const review = page.getByRole("button", { name: "Review purchase" });
      if (await review.isEnabled()) throw new Error(`Review purchase stayed enabled for amount "${value}".`);
    }
    return "Invalid amounts stay disabled.";
  });
  await note(scenario, "Review and buy an AMM position", async () => {
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1.5");
    await page.getByRole("button", { name: "Review purchase" }).click();
    await visible(page.getByRole("button", { name: "Confirm purchase" }));
    await page.getByRole("button", { name: "Confirm purchase" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Purchase confirmed." }));
    await visible(page.getByText("Your position", { exact: true }));
    if (!fixture.sent.includes("buy")) throw new Error("The buy transaction never reached the fixture wallet.");
    return "Purchase confirmed and position updated.";
  });
  await note(scenario, "Sell part of the position", async () => {
    await page.getByRole("button", { name: "Sell", exact: true }).click();
    await page.getByRole("textbox", { name: "Shares to sell" }).fill("0.5");
    await page.getByRole("button", { name: "Review sale" }).click();
    await visible(page.getByRole("button", { name: "Confirm sale" }));
    await page.getByRole("button", { name: "Confirm sale" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Sale confirmed." }));
    if (!fixture.sent.includes("sell")) throw new Error("The sell transaction never reached the fixture wallet.");
    return "Sale confirmed.";
  });
  await note(scenario, "Add test funds link carries the user to funding", async () => {
    await page.getByRole("button", { name: "Buy", exact: true }).click();
    await page.getByRole("link", { name: "Add test funds" }).click();
    await page.waitForURL(/\/portfolio\?view=add/);
    await visible(page.getByRole("region", { name: "Add test funds" }));
    return "Funding surface reached.";
  });
  screenshots.push(await capture(page, scenario, "portfolio-add"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioPortfolio(browser: Browser) {
  const scenario = "portfolio-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 1050 });
  const { page, fixture, screenshots } = run;
  await note(scenario, "Connect and add funds from the UI", async () => {
    await go(page, "/portfolio?view=add");
    await page.getByRole("button", { name: "Connect account" }).first().click();
    const form = page.getByRole("region", { name: "Add test funds" });
    await form.getByRole("textbox", { name: "Amount in USDC" }).fill("5");
    await form.getByRole("button", { name: "Add funds" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Deposit confirmed." }));
    return "Deposit confirmed.";
  });
  await note(scenario, "Create and copy a payment link", async () => {
    await page.getByRole("button", { name: "Copy payment link" }).click();
    const link = page.getByLabel("Payment link");
    await visible(link);
    const value = await link.inputValue();
    if (!/\/pay\/W/.test(value)) throw new Error(`Unexpected payment link ${value}.`);
    return value.slice(0, 34) + "…";
  });
  await note(scenario, "Review a Stellar withdrawal", async () => {
    await page.getByRole("button", { name: "Withdraw", exact: true }).click();
    await page.waitForURL(/view=withdraw/);
    await visible(page.getByRole("heading", { name: "Withdraw funds" }));
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1");
    await page.getByRole("button", { name: "Review withdrawal" }).click();
    await visible(page.getByRole("button", { name: "Confirm withdrawal" }));
    await page.getByRole("button", { name: "Confirm withdrawal" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Withdrawal confirmed." }));
    return "Stellar withdrawal signed and confirmed.";
  });
  await note(scenario, "Active funding tabs stay open when selected again", async () => {
    const withdraw = page.getByRole("button", { name: "Withdraw", exact: true });
    await withdraw.click();
    await page.waitForTimeout(250);
    await visible(page.getByRole("heading", { name: "Withdraw funds" }));
    if (await withdraw.getAttribute("aria-pressed") !== "true") throw new Error("Withdraw tab did not remain selected.");
    return "Repeated selection kept the withdrawal form open.";
  });
  await note(scenario, "Switch to an explicit CCTP destination and return without losing balance", async () => {
    await page.getByLabel("Send to").selectOption({ label: "Base wallet" });
    await page.getByRole("button", { name: "Connect payout wallet" }).click();
    await visible(page.getByRole("textbox", { name: "Amount in USDC" }));
    const balance = await page.locator(".funds-card strong").first().textContent();
    if (!balance?.includes("USDC")) throw new Error("Available balance disappeared.");
    return "Base route loaded with balance intact.";
  });
  await note(scenario, "Cross-chain dust is rejected before approval", async () => {
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("0.5");
    await visible(page.getByText("Enter at least 1 USDC to withdraw across chains.", { exact: true }));
    if (await page.getByRole("button", { name: "Review withdrawal" }).isEnabled()) throw new Error("Dust withdrawal was allowed to proceed.");
    return "The 1 USDC floor is explained and enforced in the review flow.";
  });
  await note(scenario, "Confirm a CCTP withdrawal and follow delivery", async () => {
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1");
    await page.getByRole("button", { name: "Review withdrawal" }).click();
    await visible(page.getByRole("button", { name: "Confirm withdrawal" }));
    await page.getByRole("button", { name: "Confirm withdrawal" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Withdrawal request confirmed." }));
    if (!fixture.sent.includes("withdraw_cctp")) throw new Error("The CCTP withdrawal never reached the fixture wallet.");
    await go(page, "/activity");
    await visible(page.getByText("Sent from Stellar", { exact: true }));
    fixture.deliver();
    await visible(page.getByText("Delivered", { exact: true }), 12_000);
    await page.getByText("Receipts", { exact: true }).click();
    await visible(page.getByRole("link", { name: "Delivery receipt" }));
    return "Base delivery reached MINTED with both receipts.";
  });
  screenshots.push(await capture(page, scenario, "portfolio-withdraw"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioSettlement(browser: Browser) {
  const scenario = "settlement-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 1050 });
  const { page, fixture, screenshots } = run;
  await note(scenario, "Buy a share before the result", async () => {
    await go(page, "/markets/1");
    await page.getByRole("banner").getByRole("button", { name: "Connect account" }).click();
    await visible(page.getByRole("textbox", { name: "Amount in USDC" }));
    await page.getByRole("textbox", { name: "Amount in USDC" }).fill("1");
    await page.getByRole("button", { name: "Review purchase" }).click();
    await visible(page.getByRole("button", { name: "Confirm purchase" }));
    await page.getByRole("button", { name: "Confirm purchase" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Purchase confirmed." }));
    return "Position opened with a confirmed Stellar purchase.";
  });
  await note(scenario, "Settled winner can collect the payout", async () => {
    fixture.settle("YES");
    await page.reload({ waitUntil: "networkidle" });
    await visible(page.getByText("YES won", { exact: true }));
    await page.getByRole("button", { name: "Collect payout" }).click();
    await visible(page.getByRole("status").filter({ hasText: "Payout confirmed." }));
    if (!fixture.sent.includes("claim")) throw new Error("The payout transaction never reached the fixture wallet.");
    return "Winning payout confirmed and the settled state is visible.";
  });
  screenshots.push(await capture(page, scenario, "settled-payout"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioAdmin(browser: Browser) {
  const scenario = "curator-desktop";
  const run = await newScenario(browser, scenario, { width: 1440, height: 1050 });
  const { page, screenshots } = run;
  await note(scenario, "Connect the curator and validate the form", async () => {
    await go(page, "/admin");
    await page.getByRole("button", { name: "Connect curator wallet" }).click();
    await visible(page.getByRole("heading", { name: "Market details" }));
    await page.getByRole("button", { name: "Create market" }).click();
    const invalid = await page.evaluate("[...document.querySelectorAll('input:invalid,textarea:invalid')].length") as number;
    if (invalid === 0) throw new Error("Empty required fields did not trigger native validation.");
    return `${invalid} required fields prevented submission.`;
  });
  await note(scenario, "Create a market and open its page", async () => {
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
    await visible(page.getByRole("link", { name: /View created market/ }));
    const href = await page.getByRole("link", { name: /View created market/ }).getAttribute("href");
    if (href !== "/markets/2") throw new Error(`Created market link pointed to ${href}.`);
    return "Created market link points to /markets/2.";
  });
  await note(scenario, "Retry a failed worker relay without duplicating the market", async () => {
    run.fixture.failConfirmationRelayOnce();
    await page.getByRole("button", { name: "Create market" }).click();
    await visible(page.getByRole("button", { name: "Retry worker relay" }));
    await page.getByRole("button", { name: "Retry worker relay" }).click();
    await visible(page.getByRole("status").filter({ hasText: "settlement worker received" }));
    if (await page.getByRole("button", { name: "Retry worker relay" }).count()) {
      throw new Error("The relay retry control stayed visible after a successful retry.");
    }
    return "Relay failure stayed retryable and the retry cleared the warning.";
  });
  screenshots.push(await capture(page, scenario, "created-market"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function scenarioConfigLatency(browser: Browser) {
  const scenario = "config-latency";
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const log = watch(page);
  await page.route("**/api/config", async route => {
    await new Promise(resolve => setTimeout(resolve, 1_500));
    await route.fulfill({ json: { vault: "", curator: "", relay: "", rpcUrl: "https://soroban-testnet.stellar.org", genlayerExplorer: "" } });
  });
  await page.route("**/api/markets", route => route.fulfill({ json: [] }));
  await page.goto(baseURL + "/admin", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(200);
  const premature = await page.getByRole("heading", { name: "Curator wallet required" }).isVisible();
  probe(scenario, "Admin waits for configuration before declaring curator access missing", !premature,
    "While /api/config is still loading, /admin should show a checking state instead of “Curator wallet required” and a connect button.", "medium");
  await page.waitForTimeout(1_600);
  await finishScenario(scenario, "1280x900", page, log, []);
  await context.close();
}

async function scenarioMobile(browser: Browser) {
  const scenario = "mobile";
  const run = await newScenario(browser, scenario, { width: 390, height: 844 }, true);
  const { page, screenshots, fixture } = run;
  await page.route("**/api/config", route => route.fulfill({ json: {
    vault: fixture.vault, curator: "", relay: "", rpcUrl: fixture.rpcUrl, genlayerExplorer: "",
    testFunds: true, emailAuth: true,
    smartAccount: {
      enabled: true, rpcUrl: fixture.rpcUrl, accountWasmHash: "c".repeat(64), webauthnVerifier: "C".repeat(56),
    },
  } }));
  await note(scenario, "Open discovery landing on a phone", async () => {
    await go(page, "/");
    await visible(page.locator(".pm-featured"));
    await visible(page.locator(".pm-connect-btn"));
    await visible(page.locator(".pm-topics"));
    await visible(page.locator(".pm-card").first());
    return "Phone landing shows discovery, featured market, and cards.";
  });
  await note(scenario, "Phone market intent opens a fitting auth dialog", async () => {
    await page.locator(".pm-card").first().locator(".pm-card-question").click();
    const dialog = page.getByRole("dialog");
    await visible(dialog);
    const box = await dialog.boundingBox();
    if (!box || box.width > 390) throw new Error(`Auth dialog width ${box?.width ?? 0} exceeds the phone viewport.`);
    await page.keyboard.press("Escape");
    await visible(page.locator(".pm-featured"));
    return `Auth dialog fits at ${Math.round(box.width)}px wide.`;
  });
  await note(scenario, "Open markets and shatter the index on a phone", async () => {
    await go(page, "/markets");
    await visible(page.getByRole("heading", { name: "Prediction markets" }));
    await page.getByRole("button", { name: /How settlement works/ }).click();
    await visible(page.getByText("Terms first", { exact: true }));
    await page.getByRole("button", { name: "Back to markets" }).click();
    await page.waitForTimeout(250);
    return "Mobile explainer opens and reassembles.";
  });
  await note(scenario, "Search and open a card on a phone", async () => {
    await page.getByRole("searchbox", { name: "Search markets" }).fill("Cedar");
    await visible(page.locator(".market-card").first());
    await page.locator(".market-card h2 a").first().click();
    await visible(page.getByRole("heading", { name: "Will Cedar win the final?" }));
    await visible(page.getByRole("textbox", { name: "Amount in USDC" }));
    return "Market detail is usable at 390px.";
  });
  await note(scenario, "Phone portfolio connect state fits", async () => {
    await go(page, "/portfolio");
    await visible(page.getByRole("heading", { name: "Connect your account" }));
    return "Portfolio connect state rendered.";
  });
  screenshots.push(await capture(page, scenario, "portfolio"));
  await finishScenario(scenario, run.viewport, page, run.log, screenshots);
  await run.context.close();
}

async function serverReady() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseURL, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Local server did not become ready at ${baseURL}.`);
}

async function startGithubFixture() {
  const server = createServer((request, response) => {
    if (process.env.UI_AGENT_DEBUG) console.log("GitHub fixture:", request.method, request.url);
    request.resume();
    request.once("end", () => {
      if (request.method === "POST" && /^\/repos\/[^/]+\/[^/]+\/dispatches$/.test(request.url ?? "")) {
        response.statusCode = 204;
        response.end();
        return;
      }
      response.statusCode = 404;
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("GitHub fixture did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

async function startServer(githubUrl: string) {
  try {
    const response = await fetch(baseURL, { signal: AbortSignal.timeout(800) });
    if (response.ok) return undefined;
  } catch {}
  const child: ChildProcess = spawn("npm", ["run", "dev", "--", "--hostname", "127.0.0.1", "--port", "3121"], {
    cwd: process.cwd(),
    env: {
      ...process.env, CI: "1", NEXT_TELEMETRY_DISABLED: "1", APP_DB_PATH: ":memory:",
      GITHUB_REPOSITORY: "verdict-labs/markets", GITHUB_DISPATCH_TOKEN: "ui-agent-token", GITHUB_API_URL: githubUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stderr = "";
  child.stdout?.on("data", chunk => { if (process.env.UI_AGENT_DEBUG) process.stderr.write(chunk); });
  child.stderr?.on("data", chunk => {
    stderr += String(chunk);
    if (process.env.UI_AGENT_DEBUG) process.stderr.write(chunk);
    if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
  });
  child.once("exit", code => { if (code && code !== 0) console.error("UI agent server exited.", code, stderr.slice(-4_000)); });
  await serverReady();
  return child;
}

async function stopServer(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {}
  await Promise.race([
    new Promise<void>(resolve => child.once("exit", () => resolve())),
    new Promise<void>(resolve => setTimeout(resolve, 1_500)),
  ]);
  if (child.exitCode === null) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  }
}

function markdown() {
  const passed = steps.filter(step => step.status === "pass").length;
  const failed = steps.filter(step => step.status === "fail").length;
  const lines = [
    "# Verdict UI agent report",
    "",
    `Generated: ${startedAt.toISOString()}`,
    `Target: ${baseURL}`,
    "",
    "## Summary",
    "",
    `- Scenarios: **${scenarios.length}**`,
    `- Steps: **${steps.length}** (${passed} passed, ${failed} failed)`,
    `- Findings: **${findings.length}**`,
    "",
  ];
  if (findings.length) {
    lines.push("| Severity | Scenario | Finding | Detail |", "| --- | --- | --- | --- |");
    for (const finding of findings) lines.push(`| ${finding.severity} | ${finding.scenario} | ${finding.title.replaceAll("|", "\\|")} | ${finding.detail.replaceAll("|", "\\|").replaceAll("\n", "<br>")} |`);
    lines.push("");
  }
  for (const scenario of scenarios) {
    lines.push(`## ${scenario.name}`, "", `Viewport: ${scenario.viewport}`, "");
    for (const step of steps.filter(step => step.scenario === scenario.name)) {
      lines.push(`- ${step.status === "pass" ? "PASS" : "FAIL"} — ${step.action}${step.detail ? `: ${step.detail}` : ""}`);
    }
    if (scenario.consoleErrors.length) lines.push("", "Console errors:", ...scenario.consoleErrors.map(error => `- \`${error.replaceAll("`", "\\`")}\``));
    if (scenario.pageErrors.length) lines.push("", "Page errors:", ...scenario.pageErrors.map(error => `- \`${error.replaceAll("`", "\\`")}\``));
    if (scenario.requestFailures.length) lines.push("", "Failed requests:", ...scenario.requestFailures.map(error => `- \`${error.replaceAll("`", "\\`")}\``));
    if (scenario.screenshots.length) lines.push("", "Screenshots:", ...scenario.screenshots.map(file => `- \`${file}\``));
    lines.push("");
  }
  return lines.join("\n");
}

async function writeReports() {
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.writeFile(path.join(artifactDir, "ui-agent-report.json"), JSON.stringify({
    generatedAt: startedAt.toISOString(), target: baseURL, scenarios, steps, findings,
  }, null, 2));
  await fs.writeFile(path.join(artifactDir, "ui-agent-report.md"), markdown());
}

async function runScenario(browser: Browser, name: string, run: () => Promise<void>) {
  if (selected.size && !selected.has(name)) {
    console.log(`SKIP ${name}`);
    return;
  }
  const timeoutMs = Number(process.env.UI_AGENT_SCENARIO_TIMEOUT_MS || 90_000);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Scenario exceeded ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ scenario: name, action: "Complete scenario", status: "fail", detail, ms: timeoutMs });
    addFinding("high", name, "Scenario did not finish", detail);
    console.error(`FAIL ${name}: scenario did not finish — ${detail}`);
    for (const context of browser.contexts()) await context.close().catch(() => undefined);
  } finally {
    if (timer) clearTimeout(timer);
  }
  await writeReports();
}

async function main() {
  await fs.mkdir(screenshotDir, { recursive: true });
  const github = await startGithubFixture();
  const server = await startServer(github.url);
  const browser = await chromium.launch({ headless: true });
  try {
    await runScenario(browser, "landing-desktop", () => scenarioLanding(browser));
    await runScenario(browser, "markets-desktop", () => scenarioMarkets(browser));
    await runScenario(browser, "trading-desktop", () => scenarioTrading(browser));
    await runScenario(browser, "settlement-desktop", () => scenarioSettlement(browser));
    await runScenario(browser, "portfolio-desktop", () => scenarioPortfolio(browser));
    await runScenario(browser, "curator-desktop", () => scenarioAdmin(browser));
    await runScenario(browser, "config-latency", () => scenarioConfigLatency(browser));
    await runScenario(browser, "mobile", () => scenarioMobile(browser));
  } finally {
    await browser.close();
    await stopServer(server);
    await github.close();
  }
  await writeReports();
  const failed = steps.filter(step => step.status === "fail").length;
  console.log(`UI agent finished: ${scenarios.length} scenarios, ${steps.length} steps, ${failed} failed, ${findings.length} findings.`);
  console.log(`Report: ${path.join(artifactDir, "ui-agent-report.md")}`);
  if (failed > 0) process.exitCode = 1;
}

await main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
