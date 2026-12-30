import assert from "node:assert/strict";
import test from "node:test";
import { Component, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GlassMarketHero } from "../src/app/glass-hero.tsx";

test("GlassMarketHero is a React class component that renders the market hero", () => {
  assert.equal(GlassMarketHero.prototype instanceof Component, true);
  const html = renderToStaticMarkup(createElement(GlassMarketHero, {
    open: 4,
    reviewing: 2,
    settled: 11,
    total: 17,
    loading: false,
  }));
  assert.match(html, /Prediction markets/);
  assert.match(html, /How settlement works/);
  assert.match(html, /17 LISTED/);
  assert.doesNotMatch(html, /definitions-open/);
});
