import assert from "node:assert/strict";
import { test } from "node:test";
import { timeUntil } from "../src/lib/public.ts";

test("relative close times stay useful at minute, hour, and day scale", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(timeUntil(now / 1000 - 1, now), "Closed");
  assert.equal(timeUntil(now / 1000 + 59, now), "1m");
  assert.equal(timeUntil(now / 1000 + 3_600, now), "1h");
  assert.equal(timeUntil(now / 1000 + 86_400, now), "1d");
});
