// The query language and the matchers, on small inputs with known answers.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { RhymerCore, rhymer, words } = require("./helpers.js");

const r = rhymer();
const toks = (s) => s.split(" ");
const segs = (...parts) => parts.map(toks);

test("the dictionaries load", () => {
  assert.ok(r.entries.length > 140000, `only ${r.entries.length} pronunciations`);
  assert.deepEqual(r.byWord.get("orange"), ["AO1 R AH0 N JH", "AO1 R IH0 N JH"]);
  assert.ok(r.udInfo.size > 5000, "Urban Dictionary terms missing");
  assert.ok(r.modInfo.size > 100, "modern lexicon missing");
  assert.ok(r.coInfo.size > 500, "company names missing");
});

test("stress and syllables", () => {
  assert.equal(RhymerCore.stripStress("AO1 R AH0 N JH"), "AO R AH N JH");
  assert.equal(RhymerCore.sylCount("AO1 R AH0 N JH"), 2);
  assert.ok(RhymerCore.isVowelTok("AH0"));
  assert.ok(!RhymerCore.isVowelTok("NG"));
});

test("rhyme tail starts at the last primary-stressed vowel", () => {
  assert.equal(r.rhymeTail("AO1 R AH0 N JH"), "AO1 R AH0 N JH");
  assert.equal(r.rhymeTail("T R EH1 ZH ER0"), "EH1 ZH ER0");
  // no primary stress: fall back to secondary, then to unstressed
  assert.equal(r.rhymeTail("B AH0 N AE2 N AH0"), "AE2 N AH0");
  assert.equal(r.rhymeTail("DH AH0"), "AH0");
  assert.equal(r.rhymeTail("S T"), "S T");
});

test("parseQuery: one fragment, * or % for order, | for any order", () => {
  assert.deepEqual(r.parseQuery("ah n jh", true), { type: "plain", segs: segs("AH N JH") });
  assert.deepEqual(r.parseQuery("AO1 R * AH0 N JH", true), { type: "ordered", segs: segs("AO R", "AH N JH") });
  assert.deepEqual(r.parseQuery("AO1 R % AH0 N JH", false), { type: "ordered", segs: segs("AO1 R", "AH0 N JH") });
  assert.deepEqual(r.parseQuery("AO R | JH", true), { type: "unordered", segs: segs("AO R", "JH") });
  // an operator with only one side is a plain fragment
  assert.deepEqual(r.parseQuery("* AH N", true), { type: "plain", segs: segs("AH N") });
  assert.equal(r.parseQuery("  *  ", true), null);
});

test("matchOrdered: parts in order, ends pinned by the match mode", () => {
  const w = toks("AO R AH N JH IH Z");
  assert.ok(r.matchOrdered(w, segs("AO R", "N JH"), "any"));
  assert.ok(!r.matchOrdered(w, segs("N JH", "AO R"), "any"), "wrong order must not match");
  assert.ok(r.matchOrdered(w, segs("AO R", "IH Z"), "end"));
  assert.ok(!r.matchOrdered(w, segs("AO R", "N JH"), "end"), "last part must sit at the end");
  assert.ok(r.matchOrdered(w, segs("AO R", "N JH"), "start"));
  assert.ok(!r.matchOrdered(w, segs("R", "N JH"), "start"), "first part must sit at the start");
  assert.ok(r.matchOrdered(w, segs("AO", "Z"), "exact"));
  assert.ok(!r.matchOrdered(toks("AH N"), segs("AH", "AH N"), "end"), "parts may not overlap");
});

test("matchUnordered: every part somewhere, repeats counted", () => {
  const banana = toks("B AH N AE N AH");
  assert.ok(r.matchUnordered(banana, segs("AH", "B")));
  assert.ok(r.matchUnordered(banana, segs("AH", "AH")), "AH | AH needs two AH, banana has two");
  assert.ok(!r.matchUnordered(banana, segs("AH", "AH", "AH")), "three AH are not there");
  assert.ok(!r.matchUnordered(banana, segs("AH", "K")));
});

test("countOcc and rhymeMultiplicity count without overlap", () => {
  assert.equal(r.countOcc(toks("AH N AH N AH"), toks("AH N")), 2);
  assert.equal(r.countOcc(toks("AH AH AH"), toks("AH AH")), 1);
  assert.equal(r.rhymeMultiplicity(toks("IY T S IY T"), segs("IY T")), 2);
});

test("match modes on whole searches", () => {
  assert.ok(words("AO R AH N JH").includes("orange"), "orange must be found by its own ending");
  assert.ok(words("AO R", { mode: "start" }).includes("orange"));
  assert.ok(!words("AO R", { mode: "end" }).includes("orange"));
  assert.ok(words("R AH N", { mode: "any" }).includes("orange"));
  assert.deepEqual(words("K AE T", { mode: "exact" }).sort(), ["cat", "catt", "kat", "katt", "qat"]);
});

test("stress can be ignored or matched", () => {
  assert.ok(words("AO1 R AH0 N JH", { ignoreStress: false }).includes("orange"));
  assert.ok(!words("AO0 R AH0 N JH", { ignoreStress: false }).includes("orange"));
  assert.ok(words("AO0 R AH0 N JH", { ignoreStress: true }).includes("orange"));
});

test("fuzzy sounds match across their groups, exact ones do not", () => {
  // D and G share the default voiced-stop group
  assert.ok(!words("AO D", { fuzzy: false }).includes("dog"));
  assert.ok(words("AO D", { fuzzy: true }).includes("dog"));
});

test("custom sound groups change what fuzzy matches", () => {
  const c = RhymerCore.create({ data: { CMU_DATA: "dim\tD IH1 M\ndin\tD IH1 N\ndip\tD IH1 P" }, fuzzyGroups: [["M", "P"]] });
  c.parseData();
  const got = () => c.search("IH M", { mode: "end", ignoreStress: true, fuzzy: true }).results.map((e) => e.w).sort();
  assert.deepEqual(got(), ["dim", "dip"]);
  c.setGroups([["M", "N"]], []);
  c.rebuildFuzzKeys();
  assert.deepEqual(got(), ["dim", "din"]);
});

test("sound group settings are cleaned up", () => {
  const { sanitizeFuzzyGroups: clean, ALL_CONSONANTS } = RhymerCore;
  assert.equal(clean("not a list", ALL_CONSONANTS), null);
  assert.deepEqual(clean([], ALL_CONSONANTS), [], "no groups is a real choice, not an error");
  assert.deepEqual(clean([["m", "n", "XX"], ["M", "B"], ["L"]], ALL_CONSONANTS), [["M", "N"]]);
});

test("spelling searches: letters instead of sounds", () => {
  const op = words("*op");
  assert.ok(op.includes("stop") && op.every((w) => w.endsWith("op")));
  assert.ok(words("st*p").every((w) => /^st.*p$/.test(w)));
  assert.ok(words("dog", { mode: "start" }).every((w) => w.startsWith("dog")));
  assert.equal(r.spelledQuery("AO R"), null, "real sounds are never read as spelling");
});

test("mixed typing: sounds next to words, and plain questions", () => {
  const q = r.mixedQuery("OW rhyme", "end", true);
  assert.equal(q.frag, "OW");
  assert.equal(q.word, "");
  const ask = r.mixedQuery("what rhymes with bone?", "end", true);
  assert.equal(ask.frag, "OW N");
  assert.equal(ask.word, "bone");
  assert.equal(ask.mode, "end");
  assert.equal(r.mixedQuery("AO R AH N JH", "end", true), null);
  assert.deepEqual(words("rhymes with bone"), words("OW N"));
});

test("words that repeat the rhyme are marked", () => {
  const res = r.search("IY T", { mode: "any", ignoreStress: true, fuzzy: false });
  assert.ok(res.doubles.size > 0);
  for (const [w, n] of res.doubles) assert.ok(n >= 2, w);
});

test("sounds like: close sounds rank before distant ones", () => {
  const res = r.search("K AE T", { mode: "near", ignoreStress: true, fuzzy: false });
  const d = (w) => res.dists.get(w);
  assert.equal(d("cat"), 0);
  assert.ok(d("cad") < d("cab") || d("cab") === undefined, "T to D is closer than T to B");
  assert.ok(d("cap") > 0);
  assert.equal(d("orange"), undefined, "nothing alike is not a match");
});

test("closest spellings: typos, swapped letters, one letter off", () => {
  assert.equal(r.hamWithin("teh", "the", 1), 1, "a swapped pair counts once");
  assert.equal(r.hamWithin("cat", "dog", 2), -1);
  assert.equal(r.gapHamWithin("orange", "orang", 2), 1, "one missing letter");
  assert.ok(r.spellSuggestions("orang").some((s) => s.w === "orange"));
  assert.ok(r.spellSuggestions("withstod").some((s) => s.w === "withstood"));
  assert.deepEqual(r.spellSuggestions("ab"), [], "too short to guess");
});

test("sort orders", () => {
  const list = [{ w: "b", z: 1, syl: 2 }, { w: "a", z: 1, syl: 1 }, { w: "c", z: 5, syl: 3 }];
  assert.deepEqual(list.slice().sort(r.byCommon).map((e) => e.w), ["c", "a", "b"]);
  assert.deepEqual(list.slice().sort(r.bySyllable).map((e) => e.w), ["a", "b", "c"]);
});

test("notes that quote what was typed are escaped", () => {
  assert.equal(RhymerCore.escapeHtml(`<img onerror="x">&'`), "&lt;img onerror=&quot;x&quot;&gt;&amp;&#39;");
  const q = r.mixedQuery("OW <b>", "end", true);
  assert.ok(q === null || !q.note.includes("<b>"));
});
