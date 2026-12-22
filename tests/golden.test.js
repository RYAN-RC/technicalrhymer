// The rankings people see, pinned: a change here is a change on the site.
// If you meant it, run `npm run golden` and read the diff.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { current } = require("./golden.js");
const list = require("./golden-words.js");

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "golden", "rhymes.json"), "utf8"));

test("the golden file covers every golden word", () => {
  assert.deepEqual(Object.keys(golden), list);
  assert.equal(new Set(list).size, 50);
});

const now = current(list);
for (const w of list) {
  test(`golden: ${w}`, () => assert.deepEqual(now[w], golden[w]));
}
