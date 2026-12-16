import assert from "node:assert/strict";
import test from "node:test";
import { categorizeMarket, marketCategory } from "../src/lib/categories.ts";

test("market categories recognise the source question and event title", () => {
  assert.equal(categorizeMarket({ question: "Nuggets vs. Trail Blazers" }).slug, "sports");
  assert.equal(categorizeMarket({ question: "Will Bitcoin close above $120k?" }).slug, "crypto");
  assert.equal(categorizeMarket({ eventTitle: "Fed Decision in January?" }).slug, "economy");
  assert.equal(categorizeMarket({ question: "Will OpenAI release GPT-6 this year?" }).slug, "tech");
  assert.equal(categorizeMarket({ question: "Will Avengers be the top grossing movie?" }).slug, "culture");
  assert.equal(categorizeMarket({ question: "Will the president sign the bill?" }).slug, "politics");
  assert.equal(categorizeMarket({ question: "Will there be a ceasefire in Gaza?" }).slug, "world");
  assert.equal(categorizeMarket({ question: "Will the zoo name its new penguin?" }).slug, "other");
});

test("source descriptions cannot override the question with generic words", () => {
  assert.equal(categorizeMarket({
    question: "Will the Fed increase interest rates by 25 bps after the January 2027 meeting?",
    eventTitle: "Fed Decision in January?",
    description: "The Federal Open Market Committee (FOMC) sets the target federal funds range.",
  }).slug, "economy");
  assert.equal(categorizeMarket({
    question: "Will Avengers: Doomsday be the top grossing movie of 2026?",
    eventTitle: "Highest grossing movie in 2026?",
    description: "This market resolves using worldwide box office receipts during opening weekend.",
  }).slug, "culture");
  assert.equal(categorizeMarket({
    question: "Will Bitcoin dip to $40,000 by December 31, 2026?",
    eventTitle: "What price will Bitcoin hit in 2026?",
    description: "Settlement uses open interest and the reference exchange price.",
  }).slug, "crypto");
});

test("explicit category tags win over textual heuristics", () => {
  assert.equal(categorizeMarket({ question: "Will the final match happen?", tags: ["Politics"] }).slug, "politics");
});

test("unknown stored categories fall back to Other", () => {
  assert.deepEqual(marketCategory("sports"), { slug: "sports", label: "Sports" });
  assert.deepEqual(marketCategory("nonsense"), { slug: "other", label: "Other" });
});
