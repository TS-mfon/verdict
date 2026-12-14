import assert from "node:assert/strict";
import { test } from "node:test";
import { ammBuy, ammSell, canClaim, cctpUnits, formatUsdc, parseUsdc, pooledReturn, withSlippage } from "../src/lib/amounts.ts";

test("USDC parses and formats without floating point", () => {
  assert.equal(parseUsdc("12.3456789"), 123456789n);
  assert.equal(formatUsdc(123456789n), "12.3456789");
  assert.equal(formatUsdc(10000000n), "1");
  for (const invalid of ["1e2", "-1", "0", ".10", "1.00000001", "1."]) {
    assert.throws(() => parseUsdc(invalid));
  }
});

test("CCTP preserves the seventh decimal in the Stellar balance", () => {
  assert.deepEqual(cctpUnits(123456789n), { burn: 123456780n, remainder: 9n });
  assert.deepEqual(cctpUnits(8n), { burn: 0n, remainder: 8n });
});

test("fixed-product quotes round against draining collateral", () => {
  assert.equal(ammBuy(100n, 100n, 50n), 83n);
  assert.equal(ammSell(67n, 150n, 83n), 49n);
  assert.equal(ammSell(0n, 100n, 20n), 0n);
  assert.equal(ammBuy(100n, 4n, 2n), 35n);
  assert.equal(withSlippage(101n, 100), 99n);
});

test("pooled estimates include the new user's stake", () => {
  assert.equal(pooledReturn(30n, 50n, 10n), 15n);
  assert.equal(pooledReturn(30n, 30n, 10n), 10n);
});

test("a one-sided pool allows its only side to claim a refund after the opposite verdict", () => {
  assert.equal(canClaim("Pooled", "NO", { yes: 100n, no: 0n, claimed: false }, { yesTotal: 100n, noTotal: 0n }), true);
  assert.equal(canClaim("Pooled", "NO", { yes: 100n, no: 0n, claimed: false }, { yesTotal: 100n, noTotal: 20n }), false);
  assert.equal(canClaim("Amm", "NO", { yes: 100n, no: 0n, claimed: false }, { yesTotal: 100n, noTotal: 0n }), false);
  assert.equal(canClaim("Pooled", "VOID", { yes: 100n, no: 0n, claimed: true }, null), false);
});
