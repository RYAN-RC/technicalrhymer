// The ends-with search checked against a second, plain implementation of the
// rule (read straight from the data files), so a mistake in core.js can't hide
// in its own tests. Replaces build/verify_probe.py.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadData, rhymer, DEFAULTS } = require("./helpers.js");

const data = loadData();
const freq = new Map(data.CMU_FREQ.split("\n").filter((l) => l.includes("\t")).map((l) => {
  const [w, z] = l.split("\t");
  return [w, parseFloat(z)];
}));
const cmu = data.CMU_DATA.split("\n").filter((l) => l.includes("\t")).map((l) => {
  const [w, p] = l.split("\t");
  return { w, p, z: freq.get(w) || 0 };
});
const cmuWords = new Set(cmu.map((e) => e.w));

function plainEndsWith(frag, ignoreStress) {
  const out = new Map();
  for (const e of cmu) {
    const p = ignoreStress ? e.p.replace(/[0-2]/g, "") : e.p;
    if ((" " + p).endsWith(" " + frag) && !out.has(e.w)) out.set(e.w, e.z);
  }
  return [...out].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([w]) => w);
}

for (const [frag, ignoreStress] of [["IY", true], ["IH NG", true], ["OW", true], ["EY1 SH AH0 N", false]]) {
  test(`ends with ${frag} (${ignoreStress ? "stress ignored" : "stress kept"}) agrees with the plain rule`, () => {
    const r = rhymer();
    // core.js also searches slang, new words and companies: compare the CMUdict part
    const got = r.search(frag, { ...DEFAULTS, ignoreStress }).results
      .slice().sort(r.byCommon).map((e) => e.w).filter((w) => cmuWords.has(w));
    const want = plainEndsWith(frag, ignoreStress);
    assert.equal(got.length, want.length);
    assert.deepEqual(got, want);
  });
}
