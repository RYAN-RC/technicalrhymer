// What the golden files record: each word's sound, its top 10 rhymes (ends with
// its rhyme sound, most common first) and its top 10 "sounds like" words.
"use strict";
const { rhymer, words, DEFAULTS } = require("./helpers.js");

function current(list) {
  const r = rhymer();
  const out = {};
  for (const w of list) {
    const tail = r.soundTailFor(w, true);
    if (!tail) { out[w] = null; continue; }
    const near = r.search(w, { ...DEFAULTS, mode: "near" });
    const nearTop = near.results.filter((e) => e.w !== w)
      .sort((a, b) => near.dists.get(a.w) - near.dists.get(b.w) || r.byCommon(a, b))
      .slice(0, 10).map((e) => e.w);
    out[w] = { sound: tail, rhymes: words(tail).filter((x) => x !== w).slice(0, 10), soundsLike: nearTop };
  }
  return out;
}

module.exports = { current };
