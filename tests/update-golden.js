// npm run golden: re-record the golden file after a ranking change you meant.
// Read the diff before you commit it.
"use strict";
const fs = require("fs");
const path = require("path");
const { current } = require("./golden.js");
const list = require("./golden-words.js");
const file = path.join(__dirname, "golden", "rhymes.json");
const out = current(list);
fs.writeFileSync(file, "{\n" + Object.entries(out).map(([w, v]) => `  ${JSON.stringify(w)}: ${JSON.stringify(v)}`).join(",\n") + "\n}\n");
const missing = Object.keys(out).filter((w) => !out[w]);
console.log(`wrote ${Object.keys(out).length} words` + (missing.length ? `; not in the dictionaries: ${missing.join(", ")}` : ""));
