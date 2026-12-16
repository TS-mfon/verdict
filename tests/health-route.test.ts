import assert from "node:assert/strict";
import test from "node:test";
import { GET } from "../src/app/api/health/route.ts";
import snapshot from "../src/data/catalog-snapshot.json" with { type: "json" };

test("health reports a configured testnet service", async () => {
  const previous = { ...process.env };
  process.env.NEXT_PUBLIC_STELLAR_VAULT = "CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M";
  process.env.GENLAYER_CONTRACT_ADDRESS = "0x766DD406DD31E01CE03E3Be58F8bEDD198dA4c85";
  try {
    const response = GET();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.vault, "configured");
    assert.equal(body.genlayer, "configured");
    assert.equal(body.network, "stellar-testnet");
  } finally { process.env = previous; }
});

test("the bundled catalog snapshot is a usable fallback", () => {
  const rows = snapshot as unknown as { id?: string; terms?: unknown; metadata?: { syncedAt?: number } }[];
  assert.ok(Array.isArray(rows));
  assert.ok(rows.length > 0, "The snapshot must contain at least one market.");
  for (const row of rows) {
    assert.equal(typeof row.id, "string");
    assert.ok(row.terms && typeof row.terms === "object");
  }
});
