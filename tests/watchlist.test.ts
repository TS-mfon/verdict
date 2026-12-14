import assert from "node:assert/strict";
import { test } from "node:test";
import { readWatchlist } from "../src/lib/watchlist.ts";

const storage = (value: string | null) => ({ getItem: () => value });

test("the watchlist reads only non-empty market ids and removes duplicates", () => {
  assert.deepEqual(readWatchlist(storage('["2","1","2"]')), ["2", "1"]);
  assert.deepEqual(readWatchlist(storage("[]")), []);
  for (const value of [null, "", "not json", '{"id":"1"}', '["0"]', '["1","abc"]', '["1",2]']) {
    assert.deepEqual(readWatchlist(storage(value)), []);
  }
});
