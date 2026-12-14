import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalTerms, hashTerms, parseTerms, type MarketTerms } from "../src/lib/terms.ts";
import { importKalshi, importPolymarket } from "../src/lib/imports.ts";

const terms: MarketTerms = {
  version: 1,
  question: "Will the release ship on Friday?",
  source_kind: "official",
  source_url: "https://example.com/releases",
  source_event_id: "2026.12",
  resolution_rule: "YES if the publisher lists the release as shipped by Friday.",
  void_rule: "VOID if the publisher explicitly cancels this release.",
  closes_at: 2000000000,
  resolves_at: 2000000100,
  resolve_by: 2000010000,
};

test("market commitments are canonical and bind every published term", async () => {
  assert.deepEqual(parseTerms(terms), terms);
  assert.equal(canonicalTerms(terms), canonicalTerms({ ...terms, question: terms.question }));
  assert.match(canonicalTerms(terms), /^\{"closes_at":2000000000,"question":/);
  assert.match(await hashTerms(terms), /^[a-f0-9]{64}$/);
  assert.notEqual(await hashTerms(terms), await hashTerms({ ...terms, resolves_at: terms.resolves_at + 1 }));
});

test("terms reject inconsistent timestamps, unsafe URLs, and imported source mismatches", () => {
  for (const change of [
    { resolve_by: terms.closes_at },
    { source_url: "http://example.com" },
    { source_url: "https://localhost.localdomain/" },
    { source_url: "https://127.0.0.1/" },
    { source_url: "https://example.com:443/releases" },
    { source_url: "https://exämple.com/releases" },
    { source_url: "https://-example.com/releases" },
    { source_kind: "polymarket" },
    { version: 2 },
  ]) {
    assert.throws(() => parseTerms({ ...terms, ...change }));
  }
});

test("terms accept scalar Unicode and calendar dates that every consumer can represent", () => {
  const latest = 253_402_300_799;
  assert.equal(parseTerms({ ...terms, resolve_by: latest, question: "Forecast 🌦️" }).resolve_by, latest);
  for (const change of [
    { question: "Forecast \ud800" },
    { resolution_rule: "\u0085\u2003" },
    { resolve_by: latest + 1 },
  ]) assert.throws(() => parseTerms({ ...terms, ...change }));
});

test("public evidence URLs reject IP literals and wildcard-DNS rebinding hosts", () => {
  for (const source_url of [
    "https://1.1.1.1/results",
    "https://10.0.0.1/results",
    "https://169.254.169.254/latest/meta-data",
    "https://127.1/results",
    "https://2130706433/results",
    "https://169.254.169.254.sslip.io/latest/meta-data",
    "https://metadata.google.internal/results",
    "https://league.local/results",
    "https://league.home.arpa/results",
    "https://[::1]/results",
  ]) {
    assert.throws(() => parseTerms({ ...terms, source_url }), /public HTTPS evidence URL/, source_url);
  }
});

test("Polymarket import snapshots the exact binary market and published rules", () => {
  const listing = {
    id: "175", question: "Will it rain?", description: "YES only if the station records rain.",
    endDate: "2030-01-01T12:00:00Z", outcomes: '["No", "Yes"]', active: true, closed: false,
  };
  const imported = importPolymarket(listing, "175", 1800000000);
  assert.equal(imported.source_url, "https://gamma-api.polymarket.com/markets/175");
  assert.equal(imported.closes_at, 1893499200);
  assert.match(imported.resolution_rule, /station records rain/);
  assert.throws(() => importPolymarket({ id: "175", closed: true }, "175", 1800000000));
  assert.deepEqual(importPolymarket({ ...listing, id: 175, outcomes: ["No", "Yes"] }, "175", 1800000000), imported);
  assert.throws(() => importPolymarket({ ...listing, id: ["175"] }, "175", 1800000000));
  assert.throws(() => importPolymarket({ ...listing, id: 2 ** 53 }, String(2 ** 53), 1800000000));
});

test("Kalshi import rejects scalar listings and pins its published ticker", () => {
  const listing = {
    ticker: "KX-WIN-30", title: "Will the team win?", market_type: "binary", status: "active",
    close_time: "2030-01-01T12:00:00Z", expected_expiration_time: "2030-01-01T14:00:00Z",
    rules_primary: "The league must report a final win.", rules_secondary: "Full-time result.",
  };
  const imported = importKalshi({ market: listing }, listing.ticker, 1800000000);
  assert.equal(imported.source_url, "https://api.elections.kalshi.com/trade-api/v2/markets/KX-WIN-30");
  assert.equal(imported.resolves_at, 1893506400);
  assert.match(imported.resolution_rule, /^Use Kalshi’s finalized YES or NO result/);
  assert.match(imported.resolution_rule, /The league must report a final win\./);
  assert.throws(() => importKalshi({ market: { ...listing, market_type: "scalar" } }, listing.ticker, 1800000000));
  assert.throws(() => importKalshi({ market: listing }, "OTHER", 1800000000));
});
