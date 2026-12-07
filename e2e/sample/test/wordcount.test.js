import { test } from "node:test";
import assert from "node:assert/strict";
import { wordCount } from "../src/wordcount.js";

test("wordCount", () => {
  assert.equal(wordCount("one two three"), 3);
  assert.equal(wordCount("  padded\tand\nmixed  "), 3);
  assert.equal(wordCount(""), 0);
});
