import assert from "node:assert/strict";
import test from "node:test";
import { CLOSE_WAKE_PADDING_MS, planCloseWake, type CloseWakeMarket } from "../src/lib/close-wake.ts";

function market(overrides: Partial<CloseWakeMarket> = {}): CloseWakeMarket {
  return { id: "1", closesAt: 1_000, resolvesAt: 1_000, state: "OPEN", ...overrides };
}

test("closed unresolved markets request an immediate settlement wake", () => {
  const now = 1_000_000;
  const plan = planCloseWake([market({ id: "7", closesAt: 900, resolvesAt: 900 })], now);
  assert.deepEqual(plan, { kind: "due", key: "due:7", at: now });
});

test("settled and terminally undetermined markets never schedule a wake", () => {
  const now = 1_000_000;
  const plan = planCloseWake([
    market({ id: "1", resolvesAt: 900, outcome: "YES" }),
    market({ id: "2", resolvesAt: 900, state: "SETTLED" }),
    market({ id: "3", resolvesAt: 900, state: "UNDETERMINED" }),
  ], now);
  assert.deepEqual(plan, { kind: "none" });
});

test("the earliest future resolution is scheduled with clock padding", () => {
  const now = 1_000_000;
  const plan = planCloseWake([
    market({ id: "1", closesAt: 1_500, resolvesAt: 1_500 }),
    market({ id: "2", closesAt: 1_100, resolvesAt: 1_100 }),
  ], now);
  assert.deepEqual(plan, {
    kind: "scheduled", key: "next:2:1100000", at: 1_100_000 + CLOSE_WAKE_PADDING_MS,
  });
});

test("a market whose betting closes before its review time waits for the review boundary", () => {
  const now = 1_000_000;
  const plan = planCloseWake([market({ id: "4", closesAt: 900, resolvesAt: 1_200 })], now);
  assert.deepEqual(plan, { kind: "scheduled", key: "next:4:1200000", at: 1_200_000 + CLOSE_WAKE_PADDING_MS });
});
