import assert from "node:assert/strict";
import test from "node:test";
import { ConfirmationLimiter, CONFIRMATION_KEY_MAX, CONFIRMATION_MAX_IN_FLIGHT } from "../src/server/confirmation-limiter.ts";

test("confirmation admission caps in-flight work and releases capacity", () => {
  const limiter = new ConfirmationLimiter();
  const now = 1_000;
  for (let index = 0; index < CONFIRMATION_MAX_IN_FLIGHT; index++) {
    assert.deepEqual(limiter.reserve(`client-${index}`, now), { allowed: true });
  }
  assert.deepEqual(limiter.reserve("client-overflow", now), { allowed: false, reason: "busy", retryAfter: 3 });
  limiter.release();
  assert.deepEqual(limiter.reserve("client-overflow", now), { allowed: true });
});

test("confirmation admission applies a per-client rolling cap", () => {
  const limiter = new ConfirmationLimiter();
  const now = 1_000;
  for (let index = 0; index < CONFIRMATION_KEY_MAX; index++) {
    assert.equal(limiter.reserve("same-client", now).allowed, true);
    limiter.release();
  }
  const limited = limiter.reserve("same-client", now);
  assert.equal(limited.allowed, false);
  assert.equal(limited.allowed ? undefined : limited.reason, "key");
  assert.equal(limiter.reserve("same-client", now + 60_000).allowed, true);
});
