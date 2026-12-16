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

test("unknown stored categories fall back to Other", () => {
  assert.deepEqual(marketCategory("sports"), { slug: "sports", label: "Sports" });
  assert.deepEqual(marketCategory("nonsense"), { slug: "other", label: "Other" });
});
