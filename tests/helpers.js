// Loads the site's data files and core.js into Node the way the page does.
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const DATA_FILES = ["cmudict-data.js", "freq-data.js", "ud-data.js", "new-data.js", "mod-data.js", "co-data.js"];

let dataCache = null;
// The data files are browser scripts that assign window.CMU_DATA and friends.
function loadData() {
  if (dataCache) return dataCache;
  const window = {};
  const ctx = vm.createContext({ window });
  for (const f of DATA_FILES) vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  dataCache = window;
  return dataCache;
}

const RhymerCore = require(path.join(ROOT, "core.js"));

let rhymerCache = null;
// One parsed instance shared by every test in a file (parsing takes a second).
function rhymer() {
  if (rhymerCache) return rhymerCache;
  rhymerCache = RhymerCore.create({ data: loadData() });
  rhymerCache.parseData();
  return rhymerCache;
}

// The site's defaults: ends-with, stress ignored, no fuzzy sounds.
const DEFAULTS = { mode: "end", ignoreStress: true, fuzzy: false };

// Words for a query, most common first, the order the page shows by default.
function words(q, opts) {
  const r = rhymer();
  const res = r.search(q, Object.assign({}, DEFAULTS, opts));
  return res.results.slice().sort(r.byCommon).map((e) => e.w);
}

module.exports = { ROOT, loadData, RhymerCore, rhymer, words, DEFAULTS };
