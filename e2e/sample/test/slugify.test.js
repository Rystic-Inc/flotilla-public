import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("slugify", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("  Many   spaces here "), "many-spaces-here");
  assert.equal(slugify("Tabs\tand_underscores 42"), "tabs-and-underscores-42");
  assert.equal(slugify(""), "");
});
