/* Technical Rhymer (technicalrhymer.org) — phoneme-suffix search over the
   CMU Pronouncing Dictionary. Workflow: look up a word's ARPABET pronunciation,
   take the tail you want, then search for every word whose pronunciation
   matches it. */

(function () {
  "use strict";

  // ---- where this visit came from (read before any search rewrites the URL) ----
  // utm_source when the link carried one (ChatGPT adds utm_source=chatgpt.com),
  // else the referring site's host. Sent with each search ping (see the search
  // tally below) and nowhere else; empty for a direct visit.
  const ARRIVED_FROM = (function () {
    try {
      const utm = new URLSearchParams(location.search).get("utm_source");
      if (utm) return utm.trim().slice(0, 80);
      if (document.referrer) {
        const host = new URL(document.referrer).hostname;
        if (host && host !== location.hostname && !/(^|\.)technicalrhymer\.org$/i.test(host)) return host;
      }
    } catch (e) { /* no URL API */ }
    return "";
  })();
  // A random id for this page load, so one visit's searches group together.
  // Kept in memory only: never written to localStorage or a cookie.
  const VISIT_ID = (function () {
    try {
      const a = new Uint32Array(3);
      crypto.getRandomValues(a);
      return Array.from(a, (x) => x.toString(36).padStart(7, "0")).join("");
    } catch (e) { return ""; }
  })();

  // ---- network guards ----
  // Running from disk or localhost (dev) vs the live site.
  const IS_LOCAL = (function () {
    try {
      const h = location.hostname;
      return location.protocol === "file:" || h === "localhost" || h === "127.0.0.1" || h === "[::1]";
    } catch (e) { return false; }
  })();

  // window.RF_* endpoint/key overrides are a dev convenience (key.local.js).
  // On the live site they are ignored, so nothing on the page can redirect
  // the app's API calls (or a pasted search) to another host.
  function devOverride(name) {
    if (!IS_LOCAL) return "";
    const v = window[name];
    return typeof v === "string" ? v.trim() : "";
  }

  // Request timeouts (ms). A hung request fails instead of spinning forever.
  const TIMEOUT = {
    quick: 8000,     // tally, wall list, dictionary lookups
    ai: 25000,       // word-sense filter (model call behind the relay)
    line: 25000,     // typed line: moderation check
    voice: 60000,    // voice clip: upload + transcribe + moderation
  };

  // fetch() with a hard timeout. Rejects with an Error whose name is
  // "TimeoutError" when the time runs out.
  function fetchT(url, opts, ms) {
    opts = opts || {};
    if (typeof AbortController !== "function") return fetch(url, opts);
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms || TIMEOUT.quick);
    return fetch(url, Object.assign({}, opts, { signal: ctl.signal }))
      .catch((err) => {
        if (timedOut) {
          const e = new Error("timed out");
          e.name = "TimeoutError";
          throw e;
        }
        throw err;
      })
      .finally(() => clearTimeout(timer));
  }

  // Only plain web links from third-party data become clickable hrefs
  // (blocks javascript:, data: and the like).
  function safeHttpUrl(u) {
    try {
      const url = new URL(String(u));
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
    } catch (e) { return ""; }
  }

  // ---- data ----
  const entries = [];          // { w, p, key, keyNS, syl, z }
  const byWord = new Map();    // lowercased word -> [pron, pron, ...]
  const freq = new Map();      // lowercased word -> zipf commonality score
  const udInfo = new Map();    // urban-dictionary term -> net vote score
  const udGenerated = new Set(); // ud terms whose pronunciation we auto-generated
  const newInfo = new Map();   // new-this-decade term -> { year, score }
  const newGenerated = new Set(); // new terms this file added to the index (approx pron)
  const modInfo = new Map();   // modern-lexicon term -> { year, cat }
  const modGenerated = new Set();
  const coInfo = new Map();    // company name -> { src, rank }
  const coGenerated = new Set();

  const VOWEL_DIGIT = /[0-2]$/;
  const VOWEL_BASE = new Set(["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"]);
  const isVowelTok = (t) => VOWEL_DIGIT.test(t) || VOWEL_BASE.has(t);
  const stripStress = (p) => p.replace(/[0-2]/g, "");
  const sylCount = (p) => (p.match(/[0-2]/g) || []).length;

  // Fuzzy matching: "like-sounding" sound classes. Consonant DEFAULTS group by
  // manner + voicing; the user can regroup them (gear next to the Fuzzy
  // toggle) and custom groups persist in localStorage. Sounds in the same
  // group map to a shared representative. Vowel groups exist too but ship
  // UNSEEDED — the vowel is the rhyme, so by default every vowel matches only
  // itself; grouping vowels (say EH with IH) is a deliberate user choice.
  const ALL_CONSONANTS = ["B", "CH", "D", "DH", "F", "G", "HH", "JH", "K", "L", "M", "N", "NG", "P", "R", "S", "SH", "T", "TH", "V", "W", "Y", "Z", "ZH"];
  const ALL_VOWELS = ["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"];
  const DEFAULT_FUZZY_GROUPS = [
    ["P", "T", "K"],        // voiceless stops
    ["B", "D", "G"],        // voiced stops
    ["S", "SH", "CH"],      // voiceless sibilants / affricate
    ["Z", "ZH", "JH"],      // voiced sibilants / affricate
    ["F", "TH"],            // voiceless non-sibilant fricatives
    ["V", "DH"],            // voiced non-sibilant fricatives
    ["M", "N", "NG"],       // nasals
    ["L", "R"],             // liquids
    ["W", "Y"],             // glides
  ];
  const DEFAULT_VOWEL_GROUPS = [];   // intentionally unseeded — see above
  const FUZZY_KEY = "rf_fuzzy_v1";
  const VOWEL_FUZZY_KEY = "rf_fuzzyv_v1";

  // Keep only sounds from the given alphabet, no duplicates across groups,
  // groups of 2+. Any array input yields a config — INCLUDING the empty one,
  // which is the legitimate "nothing fuzzes, every sound matches only itself"
  // choice. Only a non-array (absent / corrupt storage) returns null → defaults.
  function sanitizeFuzzyGroups(raw, alphabet) {
    if (!Array.isArray(raw)) return null;
    const seen = new Set();
    const out = [];
    raw.forEach((g) => {
      if (!Array.isArray(g)) return;
      const grp = [];
      g.forEach((c) => {
        c = String(c).toUpperCase();
        if (alphabet.indexOf(c) < 0 || seen.has(c)) return;
        seen.add(c);
        grp.push(c);
      });
      if (grp.length >= 2) out.push(grp); // a group of one is just a loose sound
    });
    return out;
  }

  function loadGroups(storageKey, alphabet) {
    try {
      return sanitizeFuzzyGroups(JSON.parse(localStorage.getItem(storageKey) || "null"), alphabet);
    } catch (e) { return null; }
  }

  function buildRepMap(groups) {
    const m = {};
    groups.forEach((g) => g.forEach((c) => { m[c] = g[0]; }));
    return m;
  }

  // order-insensitive comparison (group order and in-group order don't matter)
  function groupsEqual(a, b) {
    const norm = (gs) => gs.map((g) => g.slice().sort().join(",")).sort().join("|");
    return norm(a) === norm(b);
  }
  const fuzzyIsDefault = (groups) => groupsEqual(groups, DEFAULT_FUZZY_GROUPS);
  const vowelsIsDefault = (groups) => groupsEqual(groups, DEFAULT_VOWEL_GROUPS);

  let fuzzyGroups = loadGroups(FUZZY_KEY, ALL_CONSONANTS) || DEFAULT_FUZZY_GROUPS.map((g) => g.slice());
  let vowelGroups = loadGroups(VOWEL_FUZZY_KEY, ALL_VOWELS) || DEFAULT_VOWEL_GROUPS.map((g) => g.slice());
  let CONS_MAP = buildRepMap(fuzzyGroups);
  let VOW_MAP = buildRepMap(vowelGroups);
  // Vowel tokens may carry a stress digit (AO1) — fuzz the base, keep the
  // digit, so stressed/unstressed keys stay aligned and syllables count true.
  const fuzzToken = (t) => {
    if (isVowelTok(t)) {
      const hasDigit = VOWEL_DIGIT.test(t);
      const base = hasDigit ? t.slice(0, -1) : t;
      const rep = VOW_MAP[base];
      return rep ? (hasDigit ? rep + t.slice(-1) : rep) : t;
    }
    return CONS_MAP[t] || t;
  };
  const fuzzStr = (s) => s.split(" ").map(fuzzToken).join(" ");

  // Recompute every entry's precomputed fuzzed keys after the groups change.
  // ~145k entries x 2 strings; only runs on Apply, never on boot (boot parses
  // with the loaded groups already in place).
  function rebuildFuzzKeys() {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      e.keyF = fuzzStr(e.p);
      e.keyNSF = fuzzStr(e.keyNS);
    }
  }

  function parseFreq() {
    const raw = window.CMU_FREQ || "";
    if (!raw) return;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].indexOf("\t");
      if (t < 0) continue;
      freq.set(lines[i].slice(0, t), parseFloat(lines[i].slice(t + 1)));
    }
  }

  function parseData() {
    parseFreq();
    const raw = window.CMU_DATA || "";
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const t = line.indexOf("\t");
      if (t < 0) continue;
      const w = line.slice(0, t);
      const p = line.slice(t + 1);
      const z = freq.get(w) || 0;
      const keyNS = stripStress(p);
      entries.push({ w: w, p: p, key: p, keyNS: keyNS, keyF: fuzzStr(p), keyNSF: fuzzStr(keyNS), syl: sylCount(p), z: z });
      let arr = byWord.get(w);
      if (!arr) { arr = []; byWord.set(w, arr); }
      arr.push(p);
    }
    parseUD();
    parseNew();
    parseMod();
    parseCo();
  }

  // Add one entry to the searchable index (used by every non-CMU layer).
  function indexEntry(term, p, z) {
    const keyNS = stripStress(p);
    entries.push({ w: term, p: p, key: p, keyNS: keyNS, keyF: fuzzStr(p), keyNSF: fuzzStr(keyNS), syl: sylCount(p), z: z });
    let arr = byWord.get(term);
    if (!arr) { arr = []; byWord.set(term, arr); }
    arr.push(p);
  }

  // Top-rated Urban Dictionary terms. Line: term \t ARPABET \t zipf \t udScore.
  // Empty ARPABET = term already in CMUdict (use that pronunciation); we only
  // record the UD score so it gets the "from Urban Dictionary" badge + link.
  function parseUD() {
    const raw = window.UD_DATA || "";
    if (!raw) return;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split("\t");
      if (parts.length < 4) continue;
      const term = parts[0];
      const p = parts[1];
      const z = parseFloat(parts[2]) || 0;
      const score = parseInt(parts[3], 10) || 0;
      udInfo.set(term, score);
      if (p) {
        // new slang term not in CMUdict -> add it to the searchable index
        const keyNS = stripStress(p);
        entries.push({ w: term, p: p, key: p, keyNS: keyNS, keyF: fuzzStr(p), keyNSF: fuzzStr(keyNS), syl: sylCount(p), z: z });
        let arr = byWord.get(term);
        if (!arr) { arr = []; byWord.set(term, arr); }
        arr.push(p);
        udGenerated.add(term);
      }
    }
  }

  // New words of the 2020s (also UD-sourced). Line: term \t ARPABET \t zipf \t
  // score \t firstYear. None are in CMUdict, but some overlap the UD top-10k
  // set above — those are already indexed, so we only record the badge info.
  function parseNew() {
    const raw = window.NEW_DATA || "";
    if (!raw) return;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split("\t");
      if (parts.length < 5) continue;
      const term = parts[0];
      const p = parts[1];
      const z = parseFloat(parts[2]) || 0;
      const score = parseInt(parts[3], 10) || 0;
      const year = parseInt(parts[4], 10) || 0;
      newInfo.set(term, { year: year, score: score });
      if (!byWord.has(term) && p) {
        const keyNS = stripStress(p);
        entries.push({ w: term, p: p, key: p, keyNS: keyNS, keyF: fuzzStr(p), keyNSF: fuzzStr(keyNS), syl: sylCount(p), z: z });
        byWord.set(term, [p]);
        newGenerated.add(term);
      }
    }
  }

  // Modern lexicon: words that entered general English 2000-2026 and are in no
  // other layer. Line: term \t ARPABET \t zipf \t year \t category.
  function parseMod() {
    const raw = window.MOD_DATA || "";
    if (!raw) return;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split("\t");
      if (parts.length < 5) continue;
      const term = parts[0];
      const p = parts[1];
      const z = parseFloat(parts[2]) || 0;
      const year = parseInt(parts[3], 10) || 0;
      modInfo.set(term, { year: year, cat: parts[4] });
      if (!byWord.has(term) && p) { indexEntry(term, p, z); modGenerated.add(term); }
    }
  }

  // Company names (S&P 500 + the world's 500 largest). Line:
  // name \t ARPABET \t zipf \t source \t rank.
  function parseCo() {
    const raw = window.CO_DATA || "";
    if (!raw) return;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split("\t");
      if (parts.length < 5) continue;
      const term = parts[0];
      const p = parts[1];
      const z = parseFloat(parts[2]) || 0;
      coInfo.set(term, { src: parts[3], rank: parseInt(parts[4], 10) || 0 });
      if (!byWord.has(term) && p) { indexEntry(term, p, z); coGenerated.add(term); }
    }
  }

  // "sp500+world500" -> "S&P 500 · Global 500"
  function coLabel(src) {
    const parts = [];
    if (src.indexOf("sp500") >= 0) parts.push("S&P 500");
    if (src.indexOf("world500") >= 0) parts.push("Global 500");
    return parts.join(" · ");
  }

  function udLink(term) {
    return "https://www.urbandictionary.com/define.php?term=" + encodeURIComponent(term);
  }

  // ---- closest spellings for a missed lookup ----
  // Hamming distance (letter-for-letter mismatches) over the whole index, with
  // two typo-shaped extensions: candidates one letter longer or shorter align
  // with a single gap (cost 1), and exactly two adjacent mismatches that are a
  // swapped pair (teh -> the) count as one. Length gates most of the ~146k
  // words out before any letters are compared, so this is fine to run live.
  function hamWithin(a, b, max) {
    let d = 0, m1 = -1, m2 = -1;
    for (let i = 0; i < a.length; i++) {
      if (a.charCodeAt(i) !== b.charCodeAt(i)) {
        d++;
        if (d === 1) m1 = i; else if (d === 2) m2 = i;
        else if (d > max + 1) return -1; // keep 1 headroom: a swap may still rescue d = max+1
      }
    }
    if (d === 2 && m2 === m1 + 1 && a[m1] === b[m2] && a[m2] === b[m1]) d = 1;
    return d <= max ? d : -1;
  }

  // `longer` has exactly one extra letter: gap at the first mismatch (cost 1),
  // then Hamming over the rest.
  function gapHamWithin(longer, shorter, max) {
    let i = 0;
    while (i < shorter.length && longer.charCodeAt(i) === shorter.charCodeAt(i)) i++;
    let d = 1;
    for (let j = i; j < shorter.length; j++) {
      if (longer.charCodeAt(j + 1) !== shorter.charCodeAt(j)) {
        d++;
        if (d > max) return -1;
      }
    }
    return d;
  }

  function spellSuggestions(q) {
    if (q.length < 3) return [];
    const max = q.length <= 4 ? 1 : q.length <= 8 ? 2 : 3;
    const found = new Map(); // word -> { w, d, z } (multi-pron words appear once)
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const dl = e.w.length - q.length;
      if (dl < -1 || dl > 1 || found.has(e.w)) continue;
      const d = dl === 0 ? hamWithin(q, e.w, max)
        : dl === 1 ? gapHamWithin(e.w, q, max)
        : gapHamWithin(q, e.w, max);
      if (d > 0) found.set(e.w, { w: e.w, d: d, z: e.z });
    }
    return Array.from(found.values())
      .sort((a, b) => (a.d - b.d) || (b.z - a.z) || byAlpha(a, b))
      .slice(0, 8);
  }

  // ---- helpers ----
  // Perfect-rhyme tail: from the last primary-stressed vowel to the end
  // (falls back to last secondary, then last unstressed vowel).
  function rhymeTail(p) {
    const toks = p.split(" ");
    const findLast = (re) => {
      let x = -1;
      for (let i = 0; i < toks.length; i++) if (re.test(toks[i])) x = i;
      return x;
    };
    let idx = findLast(/1$/);
    if (idx < 0) idx = findLast(/2$/);
    if (idx < 0) idx = findLast(/0$/);
    if (idx < 0) return p;
    return toks.slice(idx).join(" ");
  }

  // Parse the search box into a structured query:
  //  - contains "|"        -> unordered: every part must appear, in any order
  //  - contains "*" or "%" -> ordered: parts must appear in this order, gaps allowed
  //  - otherwise           -> plain single fragment (uses the match-mode buttons)
  function parseQuery(text, ignoreStress) {
    const t = text.toUpperCase();
    let type, raw;
    if (t.indexOf("|") >= 0) { type = "unordered"; raw = t.split("|"); }
    else if (/[*%]/.test(t)) { type = "ordered"; raw = t.split(/[*%]/); }
    else { type = "plain"; raw = [t]; }
    const segs = raw.map((s) => {
      let toks = s.trim().split(/\s+/).filter(Boolean);
      if (ignoreStress) toks = toks.map((x) => x.replace(/[0-2]/g, ""));
      return toks;
    }).filter((seg) => seg.length > 0);
    if (segs.length === 0) return null;
    if (segs.length === 1) type = "plain"; // a lone operand behaves as a plain fragment
    return { type: type, segs: segs };
  }

  // Spelling fallback: people arriving from a chat answer often type letters
  // ("*top", "op*", "dog") instead of phonemes. If every part is plain letters
  // and at least one isn't an ARPABET symbol, the box is read as SPELLING:
  // * or % = any letters, | = all parts in any order, no operator = the match
  // buttons (ends with / starts with / anywhere / exact). Anything with a
  // stress digit or made only of phoneme symbols stays a phoneme query.
  const PHONE_SET = new Set(ALL_CONSONANTS.concat(ALL_VOWELS));
  function spelledQuery(text) {
    const raw = text.trim();
    if (!raw) return null;
    const toks = raw.toUpperCase().split(/[\s*%|]+/).filter(Boolean);
    if (!toks.length) return null;
    if (!toks.every((t) => /^[A-Z'.\-]+$/.test(t))) return null;
    if (toks.every((t) => PHONE_SET.has(t))) return null;
    const lower = raw.toLowerCase().replace(/\s+/g, " ");
    const core = lower.replace(/[*%|]/g, " ").trim().replace(/\s+/g, " ");
    // the letters as a dictionary word, when there's exactly one part
    const word = (toks.length === 1 && byWord.has(core)) ? core : "";
    return { type: "spelled", segs: [], raw: lower, core: core, word: word };
  }

  // Mixed input: people often type sounds and words together ("OW rhyme") or
  // ask in words ("rhymes with bone"). Both used to fall through to spelling
  // and find nothing. Returns null for anything else, or { frag, mode, word, note }:
  // the box re-read as a plain phoneme query, the word to show in the lookup
  // box (or ""), and a line saying how. On a search press doSearch() rewrites
  // the boxes to frag/word, so the note quotes what was typed.
  const RHYME_WORDS = new Set(["rhyme", "rhymes", "rhyming", "rhymed"]);
  const FILLER_WORDS = new Set(["with", "for", "words", "word", "that", "which", "what", "the",
    "a", "an", "to", "like", "of", "find", "give", "me", "sound", "sounds", "ending", "in", "on", "and"]);
  function mixedQuery(text, mode, ignoreStress) {
    const raw = text.trim();
    if (!raw) return null;
    const toks = raw.replace(/([*%|])/g, " $1 ").split(/\s+/).filter(Boolean);
    const isOp = (t) => t === "*" || t === "%" || t === "|";
    const isPhone = (t) => PHONE_SET.has(t.toUpperCase().replace(/[0-2]$/, ""));
    // a sound the person meant as a sound: typed in capitals, or with a stress digit
    const isTypedPhone = (t) => isPhone(t) && (t === t.toUpperCase() || /[0-2]$/.test(t));
    const isWord = (t) => /^[A-Za-z'.\-]+$/.test(t) && !isPhone(t);
    const typed = "“" + escapeHtml(raw.length > 60 ? raw.slice(0, 59) + "…" : raw) + "”";

    // "OW rhyme", "B OW N bone": keep the sounds, leave the words out
    if (toks.some(isTypedPhone) && toks.some(isWord)) {
      if (!toks.every((t) => isOp(t) || isPhone(t) || isWord(t))) return null;
      const frag = toks.filter((t) => !isWord(t)).join(" ").toUpperCase()
        .replace(/^[\s*%|]+|[\s*%|]+$/g, "").replace(/\s+/g, " ").trim();
      if (!frag) return null;
      return {
        frag: frag, mode: mode, word: "",
        note: "Read " + typed + ' as the sounds <span class="frag">' + escapeHtml(frag) +
          "</span>. This box takes sounds or spelling, one at a time.",
      };
    }

    // "rhymes with bone", "what rhymes with orange?", "bone rhymes"
    if (/[*%|]/.test(raw)) return null;
    const words = raw.toLowerCase().replace(/[?!,"“”]/g, " ").split(/\s+/).filter(Boolean);
    if (!words.some((w) => RHYME_WORDS.has(w))) return null;
    const rest = words.filter((w) => !RHYME_WORDS.has(w) && !FILLER_WORDS.has(w));
    if (rest.length !== 1 || !byWord.has(rest[0])) return null;
    const word = rest[0];
    if (mode === "near") {
      const whole = stripStress(byWord.get(word)[0]);
      return {
        frag: whole, mode: "near", word: word,
        note: "Read " + typed + " as words that sound like “" + escapeHtml(word) + "” (" +
          '<span class="frag">' + escapeHtml(whole) + "</span>).",
      };
    }
    const tail = soundTailFor(word, ignoreStress);
    if (!tail) return null;
    return {
      frag: tail, mode: "end", word: word,
      note: "Read " + typed + " as the rhyme sound of “" + escapeHtml(word) + "”: words ending in " +
        '<span class="frag">' + escapeHtml(tail) + "</span>.",
    };
  }

  function spellMatcher(sq, mode) {
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (sq.raw.indexOf("|") >= 0) {
      const parts = sq.raw.split("|").map((s) => s.trim()).filter(Boolean);
      return (w) => parts.every((p) => w.indexOf(p) >= 0);
    }
    if (/[*%]/.test(sq.raw)) {
      const parts = sq.raw.split(/[*%]/).map((s) => s.trim());
      const re = new RegExp("^" + parts.map(esc).join(".*") + "$");
      return (w) => re.test(w);
    }
    const s = sq.core;
    if (mode === "start") return (w) => w.startsWith(s);
    if (mode === "any") return (w) => w.indexOf(s) >= 0;
    if (mode === "exact") return (w) => w === s;
    return (w) => w.endsWith(s); // "end" (default)
  }

  function spelledDisplay(sq, mode) {
    const r = sq.raw;
    if (r.indexOf("|") >= 0) return "spelled with " + r.split("|").map((s) => "“" + s.trim() + "”").join(" and ");
    if (/[*%]/.test(r)) {
      const lead = /^[*%]/.test(r), trail = /[*%]$/.test(r);
      if (lead && !trail && !/[*%]/.test(r.slice(1))) return "spelled ending in “" + sq.core + "”";
      if (trail && !lead && !/[*%]/.test(r.slice(0, -1))) return "spelled starting with “" + sq.core + "”";
      return "spelled like “" + r + "”";
    }
    if (mode === "start") return "spelled starting with “" + sq.core + "”";
    if (mode === "any") return "spelled with “" + sq.core + "”";
    if (mode === "exact") return "spelled “" + sq.core + "”";
    return "spelled ending in “" + sq.core + "”";
  }

  // the sound tail to offer for a spelled word ("top" -> "AA P")
  function soundTailFor(word, ignoreStress) {
    const prons = word ? byWord.get(word) : null;
    if (!prons || !prons.length) return "";
    const t = rhymeTail(prons[0]);
    return ignoreStress ? stripStress(t) : t;
  }

  function queryDisplay(q) {
    if (q.type === "spelled") return q.disp || q.raw;
    const parts = q.segs.map((s) => s.join(" "));
    if (q.type === "ordered") return parts.join(" * ");
    if (q.type === "unordered") return parts.join(" | ");
    return parts[0];
  }

  // first index >= from where seg appears as a contiguous run in tokens, else -1
  function indexOfSub(tokens, seg, from) {
    const n = tokens.length, m = seg.length;
    outer: for (let i = from; i + m <= n; i++) {
      for (let j = 0; j < m; j++) if (tokens[i + j] !== seg[j]) continue outer;
      return i;
    }
    return -1;
  }

  // count of non-overlapping occurrences of seg in tokens
  function countOcc(tokens, seg) {
    let c = 0, i = 0;
    while (i + seg.length <= tokens.length) {
      const k = indexOfSub(tokens, seg, i);
      if (k < 0) break;
      c += 1; i = k + seg.length;
    }
    return c;
  }

  // how many times the rhyme repeats in a word = the max occurrences of any one
  // distinct query segment. >= 2 means it's a "double rhyme".
  function rhymeMultiplicity(tokens, segs) {
    let max = 0;
    const seen = {};
    for (let s = 0; s < segs.length; s++) {
      const key = segs[s].join(" ");
      if (seen[key]) continue;
      seen[key] = 1;
      const c = countOcc(tokens, segs[s]);
      if (c > max) max = c;
    }
    return max;
  }

  // ordered: segments appear in order with arbitrary gaps. The match-mode anchors
  // the ends -> start/exact: first segment at the very start; end/exact: last at the end.
  function matchOrdered(tokens, segs, mode) {
    const k = segs.length;
    const startAnchor = (mode === "start" || mode === "exact");
    const endAnchor = (mode === "end" || mode === "exact");
    let pos = 0, first = 0;
    if (startAnchor) {
      if (indexOfSub(tokens, segs[0], 0) !== 0) return false;
      pos = segs[0].length; first = 1;
    }
    const last = endAnchor ? k - 1 : k;
    for (let s = first; s < last; s++) {
      const i = indexOfSub(tokens, segs[s], pos);
      if (i < 0) return false;
      pos = i + segs[s].length;
    }
    if (endAnchor) {
      const seg = segs[k - 1];
      const start = tokens.length - seg.length;
      if (start < pos) return false;
      for (let j = 0; j < seg.length; j++) if (tokens[start + j] !== seg[j]) return false;
    }
    return true;
  }

  // unordered: every segment must appear somewhere (order irrelevant). A segment
  // listed N times (e.g. "a | b | b") must occur at least N times in the word.
  function matchUnordered(tokens, segs) {
    const need = {};
    for (let s = 0; s < segs.length; s++) {
      const key = segs[s].join(" ");
      need[key] = (need[key] || 0) + 1;
    }
    for (let s = 0; s < segs.length; s++) {
      const key = segs[s].join(" ");
      if (need[key] < 0) continue; // already checked
      if (countOcc(tokens, segs[s]) < need[key]) return false;
      need[key] = -1;
    }
    return true;
  }

  // ---- "Sounds like": phonetically weighted edit distance ----
  // A Levenshtein over ARPABET tokens where the substitution cost knows
  // phonetics: vowels are scored by articulatory distance (a diphthong is a
  // start→glide trajectory, so AY sits between AA and IY), consonants by
  // place + manner + voicing (agreeing with the default fuzzy groups), and a
  // vowel never trades cheaply for a consonant. A word is a match when its
  // distance to the query pronunciation is within max(2, shorterLen / 3).
  const PH_LIST = ALL_VOWELS.concat(ALL_CONSONANTS); // ids: 0-14 vowels, 15-38 consonants
  const PH_ID = {};
  PH_LIST.forEach((p, i) => { PH_ID[p] = i; });
  const PH_UNK = PH_LIST.length; // reserved id for unrecognized query tokens
  const PH_N = PH_UNK + 1;

  // vowel articulation: [startHeight, startFront, endHeight, endFront, round, rhotic]
  // height 0 high → 2 low, frontness 0 front → 2 back; diphthongs get distinct
  // start/end points so their cost to a monophthong is the trajectory gap.
  const VOWEL_FEAT = {
    AA: [2, 2, 2, 2, 0, 0],
    AE: [2, 0.2, 2, 0.2, 0, 0],
    AH: [1, 1, 1, 1, 0, 0],
    AO: [1.6, 2, 1.6, 2, 1, 0],
    AW: [2, 1, 0.35, 2, 0.5, 0],
    AY: [2, 1, 0.35, 0.2, 0, 0],
    EH: [1, 0.2, 1, 0.2, 0, 0],
    ER: [1, 1, 1, 1, 0, 1],
    EY: [1, 0.2, 0.35, 0.2, 0, 0],
    IH: [0.35, 0.2, 0.35, 0.2, 0, 0],
    IY: [0, 0, 0, 0, 0, 0],
    OW: [1, 2, 0.35, 2, 1, 0],
    OY: [1.6, 2, 0.35, 0.2, 0.5, 0],
    UH: [0.35, 2, 0.35, 2, 1, 0],
    UW: [0, 2, 0, 2, 1, 0],
  };
  // consonant articulation: [place 0 lips → 7 glottis, manner, voiced, sibilant]
  const CONS_FEAT = {
    P: [0, 0, 0, 0], B: [0, 0, 1, 0], T: [3, 0, 0, 0], D: [3, 0, 1, 0], K: [6, 0, 0, 0], G: [6, 0, 1, 0],
    CH: [4, 1, 0, 1], JH: [4, 1, 1, 1],
    F: [1, 2, 0, 0], V: [1, 2, 1, 0], TH: [2, 2, 0, 0], DH: [2, 2, 1, 0],
    S: [3, 2, 0, 1], Z: [3, 2, 1, 1], SH: [4, 2, 0, 1], ZH: [4, 2, 1, 1], HH: [7, 2, 0, 0],
    M: [0, 3, 1, 0], N: [3, 3, 1, 0], NG: [6, 3, 1, 0],
    L: [3, 4, 1, 0], R: [4, 4, 1, 0],
    W: [6, 5, 1, 0], Y: [5, 5, 1, 0],
  };
  const MANNER_DIST = [ // stop, affricate, fricative, nasal, liquid, glide
    [0, 0.3, 0.6, 0.55, 0.8, 0.9],
    [0.3, 0, 0.3, 0.7, 0.85, 0.9],
    [0.6, 0.3, 0, 0.7, 0.8, 0.85],
    [0.55, 0.7, 0.7, 0, 0.7, 0.8],
    [0.8, 0.85, 0.8, 0.7, 0, 0.45],
    [0.9, 0.9, 0.85, 0.8, 0.45, 0],
  ];

  const SND_SUB = new Float64Array(PH_N * PH_N); // substitution cost, flat [a*PH_N+b]
  const SND_DEL = new Float64Array(PH_N);        // insert/delete cost per phoneme
  (function buildSoundCosts() {
    const vcost = (a, b) => {
      const start = Math.hypot(a[0] - b[0], (a[1] - b[1]) * 0.9);
      const end = Math.hypot(a[2] - b[2], (a[3] - b[3]) * 0.9);
      return Math.min(0.95, 0.2 + 0.26 * (start + end) / 2 +
        0.18 * Math.abs(a[4] - b[4]) + 0.3 * Math.abs(a[5] - b[5]));
    };
    const ccost = (a, b) => Math.min(1,
      0.14 + 0.32 * (Math.abs(a[0] - b[0]) / 7) + 0.42 * MANNER_DIST[a[1]][b[1]] +
      0.28 * Math.abs(a[2] - b[2]) + 0.12 * Math.abs(a[3] - b[3]));
    for (let i = 0; i < PH_N; i++) {
      for (let j = 0; j < PH_N; j++) {
        let c;
        if (i === j) c = 0;
        else if (i === PH_UNK || j === PH_UNK) c = 1;
        else {
          const va = VOWEL_FEAT[PH_LIST[i]], vb = VOWEL_FEAT[PH_LIST[j]];
          if (va && vb) c = vcost(va, vb);
          else if (!va && !vb) c = ccost(CONS_FEAT[PH_LIST[i]], CONS_FEAT[PH_LIST[j]]);
          else c = 1; // vowel <-> consonant
        }
        SND_SUB[i * PH_N + j] = c;
      }
    }
    // phonology the feature math can't see
    const pair = (a, b, c) => {
      SND_SUB[PH_ID[a] * PH_N + PH_ID[b]] = c;
      SND_SUB[PH_ID[b] * PH_N + PH_ID[a]] = c;
    };
    pair("L", "R", 0.32);  // lateral vs rhotic is audible — dearer than bare features say
    pair("R", "ER", 0.35); // the r-colored vowel ~ the consonant
    pair("Y", "IY", 0.45); pair("Y", "IH", 0.55); // glides ~ their syllabic twins
    pair("W", "UW", 0.45); pair("W", "UH", 0.55);
    for (let i = 0; i < PH_N; i++) SND_DEL[i] = i < ALL_VOWELS.length ? 0.95 : 0.85;
    SND_DEL[PH_ID.AH] = 0.6; // schwa comes and goes cheaply
    SND_DEL[PH_ID.HH] = 0.7;
    SND_DEL[PH_UNK] = 1;
  })();
  const SND_MIN_DEL = 0.6; // cheapest insert/delete — length-gap lower bound

  // token-id index over all entries, built once on first sounds-like search
  // (keyNS never changes after boot). Flat typed arrays, ~1MB for 146k prons.
  let SND_IDX = null;
  function buildSoundIndex() {
    const off = new Int32Array(entries.length);
    const len = new Uint8Array(entries.length);
    const lists = new Array(entries.length);
    let total = 0;
    for (let i = 0; i < entries.length; i++) {
      const toks = entries[i].keyNS.split(" ");
      lists[i] = toks;
      off[i] = total;
      len[i] = Math.min(toks.length, 255);
      total += len[i];
    }
    const flat = new Uint8Array(total);
    for (let i = 0; i < entries.length; i++) {
      const toks = lists[i], base = off[i], n = len[i];
      for (let j = 0; j < n; j++) {
        const id = PH_ID[toks[j]];
        flat[base + j] = id === undefined ? PH_UNK : id;
      }
    }
    SND_IDX = { flat: flat, off: off, len: len };
  }

  // one pass over the whole dictionary → [{ e, d }] in dictionary order.
  // Cheap length prefilter, then a two-row DP that abandons an entry as soon
  // as a whole row exceeds its threshold.
  function soundsLikePass(qToks) {
    if (!SND_IDX) buildSoundIndex();
    const m = Math.min(qToks.length, 64);
    const qIds = new Uint8Array(m);
    for (let j = 0; j < m; j++) {
      const id = PH_ID[qToks[j]];
      qIds[j] = id === undefined ? PH_UNK : id;
    }
    let prev = new Float64Array(m + 1);
    let curr = new Float64Array(m + 1);
    const flat = SND_IDX.flat, offs = SND_IDX.off, lens = SND_IDX.len;
    const out = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const n = lens[idx];
      const minLen = n < m ? n : m;
      const thr = minLen / 3 > 2 ? minLen / 3 : 2;
      const gap = n > m ? n - m : m - n;
      if (gap * SND_MIN_DEL > thr) continue;
      prev[0] = 0;
      for (let j = 1; j <= m; j++) prev[j] = prev[j - 1] + SND_DEL[qIds[j - 1]];
      const base = offs[idx];
      let alive = true;
      for (let i = 1; i <= n; i++) {
        const ai = flat[base + i - 1];
        const delA = SND_DEL[ai];
        const srow = ai * PH_N;
        curr[0] = prev[0] + delA;
        let rowMin = curr[0];
        for (let j = 1; j <= m; j++) {
          const qj = qIds[j - 1];
          let v = prev[j - 1] + SND_SUB[srow + qj];
          const up = prev[j] + delA;
          if (up < v) v = up;
          const left = curr[j - 1] + SND_DEL[qj];
          if (left < v) v = left;
          curr[j] = v;
          if (v < rowMin) rowMin = v;
        }
        if (rowMin > thr) { alive = false; break; }
        const t = prev; prev = curr; curr = t;
      }
      if (alive && prev[m] <= thr + 1e-9) out.push({ e: entries[idx], d: prev[m] });
    }
    return out;
  }

  function search(rawFrag, opts) {
    const ignoreStress = opts.ignoreStress;
    const fuzzy = opts.fuzzy;
    const mode = opts.mode;
    const mq = mixedQuery(rawFrag, mode, ignoreStress);
    if (mq) {
      const r = search(mq.frag, { ignoreStress: ignoreStress, fuzzy: fuzzy, mode: mq.mode });
      if (r.q) r.q.mixNote = mq.note;
      return r;
    }
    const sq = spelledQuery(rawFrag);
    if (sq) {
      sq.disp = spelledDisplay(sq, mode);
      sq.soundTail = soundTailFor(sq.word, ignoreStress);
      if (mode === "near" && sq.word) {
        // sounds like a real word: run sounds-like on its pronunciation
        const toks = stripStress(byWord.get(sq.word)[0]).split(" ");
        const dists = new Map(), out = [], seen = new Set();
        soundsLikePass(toks).forEach((h) => {
          if (seen.has(h.e.w)) { if (h.d < dists.get(h.e.w)) dists.set(h.e.w, h.d); return; }
          seen.add(h.e.w); out.push(h.e); dists.set(h.e.w, h.d);
        });
        sq.disp = "that sound like “" + sq.word + "”";
        return { results: out, q: sq, doubles: new Map(), dists: dists };
      }
      const hit = spellMatcher(sq, mode === "near" ? "any" : mode);
      const out = [], seen = new Set();
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!seen.has(e.w) && hit(e.w)) { seen.add(e.w); out.push(e); }
      }
      return { results: out, q: sq, doubles: new Map() };
    }
    const q = parseQuery(rawFrag, ignoreStress);
    if (!q) return { results: [], q: null };
    // fuzz the query for matching, but keep q.segs (originals) for display
    const segs = fuzzy ? q.segs.map((s) => s.map(fuzzToken)) : q.segs;
    const pick = fuzzy
      ? (e) => (ignoreStress ? e.keyNSF : e.keyF)
      : (e) => (ignoreStress ? e.keyNS : e.key);
    const out = [];
    const seen = new Set();
    const doubles = new Map(); // word -> times the rhyme repeats (>= 2)

    if (mode === "near") {
      // whole box = one pronunciation; operators are ignored, stress is
      // always stripped, and the fuzzy toggle is moot — closeness IS the
      // cost model here.
      const qToks = [];
      q.segs.forEach((s) => s.forEach((t) => qToks.push(t.replace(/[0-2]$/, ""))));
      const dists = new Map(); // word -> weighted sound distance
      const hits = soundsLikePass(qToks);
      for (let i = 0; i < hits.length; i++) {
        const e = hits[i].e, d = hits[i].d;
        if (seen.has(e.w)) {
          if (d < dists.get(e.w)) dists.set(e.w, d); // closer alternate pron
          continue;
        }
        seen.add(e.w); out.push(e); dists.set(e.w, d);
      }
      return { results: out, q: q, doubles: doubles, dists: dists };
    }

    if (q.type === "plain") {
      const frag = segs[0].join(" ");
      const seg0 = segs[0];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const hay = pick(e);
        let hit = false;
        if (mode === "end") hit = hay === frag || hay.endsWith(" " + frag);
        else if (mode === "start") hit = hay === frag || hay.startsWith(frag + " ");
        else if (mode === "any") hit = (" " + hay + " ").indexOf(" " + frag + " ") >= 0;
        else hit = hay === frag; // exact
        if (hit && !seen.has(e.w)) {
          seen.add(e.w); out.push(e);
          const n = countOcc(hay.split(" "), seg0);
          if (n >= 2) doubles.set(e.w, n);
        }
      }
    } else {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const tokens = pick(e).split(" ");
        const hit = q.type === "ordered"
          ? matchOrdered(tokens, segs, mode)
          : matchUnordered(tokens, segs);
        if (hit && !seen.has(e.w)) {
          seen.add(e.w); out.push(e);
          const n = rhymeMultiplicity(tokens, segs);
          if (n >= 2) doubles.set(e.w, n);
        }
      }
    }
    return { results: out, q: q, doubles: doubles };
  }

  // sort comparators by mode
  const byAlpha = (a, b) => (a.w < b.w ? -1 : a.w > b.w ? 1 : 0);
  const byCommon = (a, b) => (b.z - a.z) || byAlpha(a, b);            // most common first
  const bySyllable = (a, b) => (a.syl - b.syl) || byCommon(a, b);    // fewest syllables, then common

  // ---- DOM ----
  const $ = (id) => document.getElementById(id);
  const SMOOTH = (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) ? "auto" : "smooth";
  const wordInput = $("wordInput");
  const lookupBtn = $("lookupBtn");
  const wordClear = $("wordClear");
  const fragClear = $("fragClear");
  const phonePanel = $("phonePanel");
  const toTopBtn = $("toTop");
  const announceEl = $("announce");
  const lookupExamples = $("lookupExamples");
  const pronResult = $("pronResult");
  const notFound = $("notFound");
  const fragInput = $("fragInput");
  const searchBtn = $("searchBtn");
  const resultsEl = $("results");
  const ignoreStressEl = $("ignoreStress");
  const stripStress1El = $("stripStress1");
  const fuzzyEl = $("fuzzy");
  const tabBarEl = $("tabBar");
  const sensePanelEl = $("sensePanel");
  const senseWordEl = $("senseWord");
  const senseClearEl = $("senseClear");
  const senseStatusEl = $("senseStatus");
  const senseRelBtns = Array.from(document.querySelectorAll("#senseRel button"));
  const matchBtns = Array.from(document.querySelectorAll("#matchSeg button"));
  const sortBtns = Array.from(document.querySelectorAll("#sortSeg button"));
  const statusEl = $("status");

  let mode = "end";
  let sortMode = "common";
  let senseRel = "related";
  const senseModel = "claude-opus-4-8"; // local-dev direct calls only; the relay pins its own model
  const aiCache = new Map(); // cacheKey -> Set of matching words
  const AI_CANDIDATE_CAP = 200;

  // ---- result tabs: a live tab + pinned (frozen) snapshots ----
  const TABS_KEY = "rf_tabs_v1";
  let tabSeq = 0;
  let activeTabId = "live";
  const tabs = [{ id: "live", live: true, raw: "", mode: "end", fuzzy: false, ignoreStress: true, sort: "common", sense: { word: "", rel: "related" } }];

  function icon(id) {
    return '<svg aria-hidden="true"><use href="#' + id + '"></use></svg>';
  }

  function setSeg(btns, attr, val) {
    btns.forEach((b) => b.classList.toggle("on", b.getAttribute(attr) === val));
  }

  // ---- sticky preferences (fuzzy, stress, sort, match, sense relation, panels) ----
  const PREFS_KEY = "rf_prefs_v1";

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        mode: mode,
        sort: sortMode,
        fuzzy: fuzzyEl.checked,
        ignoreStress: ignoreStressEl.checked,
        senseRel: senseRel,
        phoneOpen: !!(phonePanel && phonePanel.open),
        senseOpen: !!sensePanelEl.open,
      }));
    } catch (e) { /* localStorage unavailable */ }
  }

  // Applied at boot, BEFORE the URL restore — a shared ?q= link still wins,
  // and merely opening one never overwrites the saved preferences.
  function loadPrefs() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(PREFS_KEY) || "null"); } catch (e) { /* */ }
    if (!p) return;
    if (["end", "start", "any", "exact", "near"].indexOf(p.mode) >= 0) { mode = p.mode; setSeg(matchBtns, "data-mode", mode); }
    if (["common", "syllable", "alpha"].indexOf(p.sort) >= 0) { sortMode = p.sort; setSeg(sortBtns, "data-sort", sortMode); }
    fuzzyEl.checked = !!p.fuzzy;
    const on = p.ignoreStress !== false;
    stripStress1El.checked = on;
    ignoreStressEl.checked = on;
    if (["related", "synonym", "opposite"].indexOf(p.senseRel) >= 0) { senseRel = p.senseRel; setSeg(senseRelBtns, "data-rel", senseRel); }
    if (phonePanel) phonePanel.open = !!p.phoneOpen;
    if (p.senseOpen) sensePanelEl.open = true;
  }

  // ---- step 1: lookup ----
  function displayPron(p) {
    return stripStress1El.checked ? stripStress(p) : p;
  }

  // fill the search box with a pronunciation (no search) — the "drop it below" action
  function fillSearchBox(v) {
    fragInput.value = v;
    autoGrow();
    syncClearBtns();
    fragInput.focus();
    try { fragInput.setSelectionRange(v.length, v.length); } catch (e) { /* */ }
  }

  function doLookup(fill) {
    const q = wordInput.value.trim().toLowerCase();
    pronResult.classList.remove("show");
    notFound.classList.remove("show");
    pronResult.innerHTML = "";
    if (!q) return;

    let prons = byWord.get(q);
    if (!prons) {
      // tolerate trailing punctuation, e.g. "orange." or "wow!"
      const cleaned = q.replace(/[^a-z'.-]/g, "");
      prons = byWord.get(cleaned) || byWord.get(cleaned.replace(/[.\-]+$/, ""));
    }

    if (!prons || !prons.length) {
      const sugg = spellSuggestions(q);
      const coverage = "This build covers the CMU Pronouncing Dictionary (standard English), " +
        "10,000+ Urban Dictionary terms, 2,000+ new words of the 2020s, " +
        "690+ words added to the everyday lexicon since 1990, and the names of " +
        "the S&P 500 and the world's 500 biggest companies.";
      notFound.innerHTML =
        "<b>“" + escapeHtml(q) + "”</b> isn’t in the dictionary." +
        (sugg.length
          ? " Closest spellings — click one to look it up:" +
            '<div class="nf-sugg">' +
            sugg.map((s) => '<button type="button" class="ex-chip" data-w="' + escapeAttr(s.w) + '">' + escapeHtml(s.w) + "</button>").join("") +
            "</div>" +
            '<div class="nf-note">' + coverage + "</div>"
          : " " + coverage + " Try another spelling.");
      notFound.classList.add("show");
      return;
    }

    const displayWord = q;
    let html = "";
    if (prons.length > 1) {
      html += '<div class="pron-multi-hint">' + icon("ic-arrow-down") +
        prons.length + " pronunciations — click the one you want to drop it in the search box.</div>";
    }
    prons.forEach((p, i) => {
      html += renderPronCard(displayWord, p, prons.length > 1 ? i + 1 : 0);
    });
    pronResult.innerHTML = html;
    pronResult.classList.add("show");
    wireePronCards(displayWord);

    // explicit lookup of a single-pronunciation word -> auto-drop it into the search box
    if (fill && prons.length === 1) fillSearchBox(displayPron(prons[0]));
  }

  function renderPronCard(word, p, altNum) {
    // step-1 "ignore stress" toggle: show & copy the pronunciation without stress digits
    const strip = stripStress1El.checked;
    const display = strip ? stripStress(p) : p;
    const tailFull = rhymeTail(p); // compute tail from the stressed form, then strip if needed
    const tail = strip ? stripStress(tailFull) : tailFull;
    const toks = display.split(" ");
    let phHtml = "";
    toks.forEach((tk, i) => {
      const isVowel = isVowelTok(tk);
      const isPrimary = !strip && /1$/.test(tk);
      let cls = "ph";
      if (isVowel) cls += " vowel";
      if (isPrimary) cls += " stress1";
      phHtml += '<button type="button" tabindex="-1" class="' + cls + '" data-i="' + i + '">' + tk + "</button>";
    });
    const altBadge = altNum ? ' <span class="syl-badge">alt ' + altNum + "</span>" : "";
    const isUd = udInfo.has(word);
    // rescued terms carry a meaningless dump score (0 or negative) — show a
    // plain "UD" badge instead of the number
    const udScore = isUd ? udInfo.get(word) : 0;
    const udBadge = isUd
      ? ' <a class="ud-badge" href="' + udLink(word) + '" target="_blank" rel="noopener" title="Urban Dictionary definition' +
        (udScore > 0 ? " (score " + udScore.toLocaleString() + ")" : "") + '">' + icon("ic-thumbs-up") +
        (udScore > 0 ? udScore.toLocaleString() : "UD") + icon("ic-external") + "</a>"
      : "";
    const nu = newInfo.get(word);
    const newBadge = nu
      ? ' <a class="new-badge" href="' + udLink(word) + '" target="_blank" rel="noopener" title="New this decade — mainstream since ' +
        nu.year + '">' + icon("ic-sparkles") + "New · " + nu.year + "</a>"
      : "";
    const mo = modInfo.get(word);
    const modBadge = mo
      ? ' <span class="mod-badge" title="Entered general use around ' + mo.year + ' (' + mo.cat + ') — this century\'s lexicon, not slang">' +
        icon("ic-sparkles") + "Since " + mo.year + "</span>"
      : "";
    const co = coInfo.get(word);
    const coBadge = co
      ? ' <span class="co-badge" title="' + coLabel(co.src) + " company (rank " + co.rank + ' by size)">' +
        icon("ic-building") + coLabel(co.src) + "</span>"
      : "";
    const udNote = (udGenerated.has(word) || newGenerated.has(word))
      ? '<div class="pron-tip ud-note">' + icon("ic-thumbs-up") +
        "From <b style=\"color:var(--muted)\">Urban Dictionary</b> — pronunciation is auto-generated and approximate.</div>"
      : (modGenerated.has(word) || coGenerated.has(word))
      ? '<div class="pron-tip ud-note">' + icon("ic-sparkles") +
        "Too new for the <b style=\"color:var(--muted)\">CMU dictionary</b> — this pronunciation was written or generated for it, so treat it as approximate.</div>"
      : "";
    return (
      '<div class="pron-card" data-pron="' + escapeAttr(display) + '" data-tail="' + escapeAttr(tail) + '">' +
        '<div class="pron-top">' +
          '<span class="pron-word">' + escapeHtml(word) + altBadge + udBadge + newBadge + modBadge + coBadge + "</span>" +
          '<span class="syl-badge">' + sylCount(p) + " syllable" + (sylCount(p) === 1 ? "" : "s") + "</span>" +
          '<span class="pron-actions">' +
            '<button class="icon-btn js-speak" title="Hear it">' + icon("ic-volume") + "Say</button>" +
            '<button class="icon-btn js-copy" title="Copy full pronunciation">' + icon("ic-copy") + "Copy</button>" +
            '<button class="icon-btn js-rhyme" title="Search rhymes (from the stressed vowel)">' + icon("ic-scissors") + "Rhyme</button>" +
            '<button class="icon-btn js-define" title="What does it mean?">' + icon("ic-book-open") + "Define</button>" +
          "</span>" +
        "</div>" +
        '<div class="phonemes">' + phHtml + "</div>" +
        udNote +
        '<div class="pron-tip">' + icon("ic-sparkles") +
          "Click this pronunciation to drop it in the search box, a single <b style=\"color:var(--muted)\">phoneme</b> to search from there, or <b style=\"color:var(--muted)\">Rhyme</b> for the tail.</div>" +
      "</div>"
    );
  }

  function wireePronCards(word) {
    Array.from(pronResult.querySelectorAll(".pron-card")).forEach((card) => {
      const pron = card.getAttribute("data-pron");
      const tail = card.getAttribute("data-tail");
      const phSpans = Array.from(card.querySelectorAll(".ph"));

      // click the card (anywhere not a phoneme/button) -> drop the full pronunciation in the box
      card.addEventListener("click", () => fillSearchBox(pron));

      // hover: highlight the suffix that would be searched
      phSpans.forEach((sp, i) => {
        sp.addEventListener("mouseenter", () => {
          phSpans.forEach((o, j) => o.classList.toggle("tail", j >= i));
        });
        sp.addEventListener("mouseleave", () => {
          phSpans.forEach((o) => o.classList.remove("tail"));
        });
        sp.addEventListener("click", (e) => {
          e.stopPropagation();
          const toks = pron.split(" ");
          sendToSearch(toks.slice(i).join(" "));
        });
      });

      card.querySelector(".js-copy").addEventListener("click", (e) => {
        e.stopPropagation();
        copyText(pron, e.currentTarget);
      });
      card.querySelector(".js-rhyme").addEventListener("click", (e) => {
        e.stopPropagation();
        sendToSearch(tail);
      });
      card.querySelector(".js-speak").addEventListener("click", (e) => {
        e.stopPropagation();
        speak(word);
      });
      card.querySelector(".js-define").addEventListener("click", (e) => {
        e.stopPropagation();
        openDefDialog(word);
      });
      // the UD / New badge links open the on-site definition dialog instead of
      // leaving (modified clicks keep normal link behavior) — and never fill
      Array.from(card.querySelectorAll(".ud-badge, .new-badge")).forEach((a) =>
        a.addEventListener("click", (e) => {
          e.stopPropagation();
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          openUdDialog(word);
        }));
    });
  }

  // ---- step 2: search ----
  function sendToSearch(fragmentRaw) {
    fragInput.value = fragmentRaw;
    autoGrow();
    syncClearBtns();
    doSearch();
    fragInput.scrollIntoView({ behavior: SMOOTH, block: "center" });
  }

  // running a search (or changing any control) drives the LIVE tab and shows it
  function doSearch() {
    const live = tabs[0];
    // mixed input ("rhymes with bone", "OW rhyme"): put what will be searched
    // in the boxes (OW N here, bone in the lookup, Ends with), so the sounds
    // are there to see and edit; the note keeps what was typed
    const mq = mixedQuery(fragInput.value, mode, ignoreStressEl.checked);
    if (mq) {
      fragInput.value = mq.frag;
      autoGrow();
      syncClearBtns();
      if (mq.mode !== mode) { mode = mq.mode; setSeg(matchBtns, "data-mode", mode); savePrefs(); }
      if (mq.word) { wordInput.value = mq.word; doLookup(false); }
    }
    live.mixNote = mq ? mq.note : "";
    live.raw = fragInput.value;
    live.mode = mode;
    live.fuzzy = fuzzyEl.checked;
    live.ignoreStress = ignoreStressEl.checked;
    live.sort = sortMode;
    live.sense = { word: senseWordEl.value.trim().toLowerCase(), rel: senseRel };
    activeTabId = "live";
    renderTabBar();
    renderTabContent(live);
    syncUrl(live);
  }

  // keep the address bar + tab title shareable: ?q=AH+N+JH&m=any&f=1&s=0&sort=alpha
  const BASE_TITLE = document.title;
  function syncUrl(live) {
    const raw = live.raw.trim();
    document.title = raw ? raw.replace(/\s+/g, " ").toUpperCase() + " · Technical Rhymer" : BASE_TITLE;
    if (!window.history || !history.replaceState) return;
    const p = new URLSearchParams();
    if (raw) {
      p.set("q", raw.replace(/\s+/g, " "));
      if (live.mode !== "end") p.set("m", live.mode);
      if (live.fuzzy) p.set("f", "1");
      if (!live.ignoreStress) p.set("s", "0");
      if (live.sort !== "common") p.set("sort", live.sort);
      if (live.sense && live.sense.word) {
        p.set("w", live.sense.word);
        if (live.sense.rel !== "related") p.set("r", live.sense.rel);
      }
    }
    const qs = p.toString();
    try {
      history.replaceState(null, "", qs ? "?" + qs : location.pathname);
    } catch (e) { /* file:// or sandbox — fine without shareable URLs */ }
  }

  // restore a shared/bookmarked search from the URL (called once, after data load)
  function restoreFromUrl() {
    let p;
    try { p = new URLSearchParams(location.search); } catch (e) { return false; }
    const q = (p.get("q") || "").trim();
    if (!q) return false;
    const m = p.get("m");
    if (m && ["end", "start", "any", "exact", "near"].indexOf(m) >= 0) { mode = m; setSeg(matchBtns, "data-mode", m); }
    fuzzyEl.checked = p.get("f") === "1";
    const stressOn = p.get("s") !== "0";
    stripStress1El.checked = stressOn;
    ignoreStressEl.checked = stressOn;
    const so = p.get("sort");
    if (so && ["common", "syllable", "alpha"].indexOf(so) >= 0) { sortMode = so; setSeg(sortBtns, "data-sort", so); }
    const w = (p.get("w") || "").trim().toLowerCase();
    if (w) {
      senseWordEl.value = w;
      const r = p.get("r");
      if (r && ["related", "synonym", "opposite"].indexOf(r) >= 0) { senseRel = r; setSeg(senseRelBtns, "data-rel", r); }
      sensePanelEl.open = true;
    }
    fragInput.value = q;
    autoGrow();
    syncClearBtns();
    doSearch();
    return true;
  }

  function tabById(id) { return tabs.find((t) => t.id === id); }

  // ---- word sense (semantic filter): lazy-loaded GloVe vectors + WordNet ----
  const SENSE_THRESHOLD = 0.45;       // cosine cutoff for "related"
  const VEC_SCALE = 127 * 127;
  let vecMat = null, vecDim = 50;
  const vecIdx = new Map();           // word -> row index
  const lexMap = new Map();           // word -> { syn:Set, ant:Set }
  let senseLoaded = false, senseLoading = false;
  let senseCbs = [];

  function parseVec() {
    if (!window.RF_VEC_B64 || !window.RF_VEC_WORDS) return;
    const words = window.RF_VEC_WORDS.split("\n");
    const bin = atob(window.RF_VEC_B64);
    const arr = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    vecMat = arr; vecDim = window.RF_VEC_DIM || 50;
    for (let i = 0; i < words.length; i++) vecIdx.set(words[i], i);
  }
  function parseLex() {
    if (!window.RF_LEX) return;
    const lines = window.RF_LEX.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const p = lines[i].split("\t");
      if (p.length < 3) continue;
      lexMap.set(p[0], {
        syn: new Set(p[1] ? p[1].split(",") : []),
        ant: new Set(p[2] ? p[2].split(",") : []),
      });
    }
  }
  function loadSenseData(cb) {
    if (senseLoaded) { if (cb) cb(); return; }
    if (cb) senseCbs.push(cb);
    if (senseLoading) return;
    senseLoading = true;
    let need = 2;
    const one = () => {
      need -= 1;
      if (need === 0) {
        parseVec(); parseLex();
        senseLoaded = true; senseLoading = false;
        const cbs = senseCbs; senseCbs = []; cbs.forEach((f) => f());
      }
    };
    const inject = (src) => {
      const s = document.createElement("script");
      s.src = src; s.onload = one; s.onerror = one;
      document.head.appendChild(s);
    };
    inject("vec-data.js");
    inject("lex-data.js");
  }

  function cosRows(i, j) {
    let dot = 0; const a = i * vecDim, b = j * vecDim;
    for (let k = 0; k < vecDim; k++) dot += vecMat[a + k] * vecMat[b + k];
    return dot / VEC_SCALE;
  }

  function senseContext(sense) {
    const w = (sense.word || "").trim().toLowerCase();
    if (!w) return null;
    const rel = sense.rel || "related";
    if (rel === "related") {
      const row = vecIdx.has(w) ? vecIdx.get(w) : -1;
      return { rel: rel, w: w, row: row, ok: row >= 0, reason: row >= 0 ? "" : "no word-vector for “" + w + "”" };
    }
    const e = lexMap.get(w) || { syn: new Set(), ant: new Set() };
    if (rel === "synonym") return { rel: rel, w: w, syn: e.syn, ok: true, reason: "" };
    return { rel: rel, w: w, ant: e.ant, ok: e.ant.size > 0, reason: e.ant.size ? "" : "no antonyms known for “" + w + "”" };
  }

  function sensePass(word, ctx) {
    if (ctx.rel === "related") {
      if (ctx.row < 0) return false;
      const r = vecIdx.get(word);
      if (r === undefined) return false;
      return cosRows(ctx.row, r) >= SENSE_THRESHOLD;
    }
    if (ctx.rel === "synonym") {
      if (word === ctx.w || ctx.syn.has(word)) return true;
      return word.indexOf(ctx.w) >= 0 || ctx.w.indexOf(word) >= 0;
    }
    return ctx.ant.has(word); // opposite
  }

  function setSenseStatus(text, warn) {
    if (!senseStatusEl) return;
    senseStatusEl.textContent = text || "";
    senseStatusEl.classList.toggle("warn", !!warn);
  }

  // ---- AI word-sense ----
  // Production: the site is static and keyless — AI calls go through the
  // Technical Rhymer relay on runcabin.com, which holds the key server-side,
  // pins a cheap model, rate-limits, and enforces a daily budget.
  // Local dev: key.local.js (gitignored) sets RF_DEFAULT_KEY and we call
  // Anthropic browser-direct instead.
  function senseProxyUrl() {
    return devOverride("RF_SENSE_PROXY") || "https://runcabin.com/api/rhymer/sense";
  }
  function getApiKey() {
    return devOverride("RF_DEFAULT_KEY"); // local-only (key.local.js); ignored on the live site
  }

  async function proxySenseMatches(word, rel, candidates) {
    const res = await fetchT(senseProxyUrl(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ word: word, rel: rel, candidates: candidates }),
    }, TIMEOUT.ai);
    if (!res.ok) {
      let detail = "";
      try { const j = await res.json(); detail = j.error || ""; } catch (e) { /* */ }
      throw new Error("HTTP " + res.status + (detail ? " — " + detail : ""));
    }
    const data = await res.json();
    const out = new Set();
    (data.matches || []).forEach((w) => out.add(String(w).toLowerCase()));
    return out;
  }

  const REL_PHRASE = {
    related: "semantically related to or strongly associated with",
    synonym: "synonyms or near-synonyms of (similar in meaning to)",
    opposite: "antonyms or opposites of",
  };

  async function aiSenseMatches(word, rel, candidates, key, model) {
    const prompt =
      "From the candidate word list below, return ONLY the words that are " +
      (REL_PHRASE[rel] || REL_PHRASE.related) + " the target word \"" + word + "\". " +
      "Use real-world knowledge and common-sense association (for example, \"pirates\" is related to \"treasure\", and \"grass\" is related to \"meadow\"). " +
      "Return the exact candidate strings that qualify; if none qualify, return an empty list.\n\nCandidates:\n" +
      candidates.join(", ");
    const body = {
      model: model,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
      output_config: {
        format: {
          type: "json_schema",
          schema: {
            type: "object", additionalProperties: false, required: ["matches"],
            properties: { matches: { type: "array", items: { type: "string" } } },
          },
        },
      },
    };
    const res = await fetchT("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify(body),
    }, TIMEOUT.ai);
    if (!res.ok) {
      let detail = "";
      try { const j = await res.json(); detail = (j.error && j.error.message) || ""; } catch (e) { /* */ }
      throw new Error("HTTP " + res.status + (detail ? " — " + detail : ""));
    }
    const data = await res.json();
    const block = (data.content || []).find((b) => b.type === "text");
    if (!block) throw new Error("no text in response");
    const parsed = JSON.parse(block.text);
    const out = new Set();
    (parsed.matches || []).forEach((w) => out.add(String(w).toLowerCase()));
    return out;
  }

  // ctx fields shared by every render call for a tab
  function tabCtx(tab) {
    return { sort: tab.sort, fuzzy: tab.fuzzy, ignoreStress: tab.ignoreStress, mode: tab.mode, live: !!tab.live };
  }

  function applySenseFilter(tab, found, keptSet, label) {
    const kept = found.results.filter((e) => keptSet.has(e.w));
    const keptWords = new Set(kept.map((e) => e.w));
    const dbl = new Map();
    found.doubles.forEach((v, k) => { if (keptWords.has(k)) dbl.set(k, v); });
    setSenseStatus(label);
    const ctx = tabCtx(tab);
    ctx.doubles = dbl;
    ctx.dists = found.dists;
    ctx.sense = { rel: tab.sense.rel, w: tab.sense.word };
    renderResults(kept, found.q, ctx);
  }

  function aiFilterAndRender(tab, found) {
    const sense = tab.sense;
    const key = getApiKey(); // local dev only; production uses the relay
    const engine = key ? "direct:" + senseModel : "proxy";
    const cand = found.results.slice().sort(byCommon).slice(0, AI_CANDIDATE_CAP).map((e) => e.w);
    const cacheKey = sense.rel + "|" + sense.word + "|" + engine + "|" + cand.join(",");
    if (aiCache.has(cacheKey)) {
      const set = aiCache.get(cacheKey);
      applySenseFilter(tab, found, set, set.size.toLocaleString() + " of " + cand.length +
        " are " + sense.rel + " to “" + sense.word + "” (AI)");
      return;
    }
    // keep the current results visible but dimmed while Claude thinks;
    // only fall back to a bare message when there's nothing rendered yet
    const asking = "Asking Claude which rhymes are " + escapeHtml(sense.rel) +
      " to “" + escapeHtml(sense.word) + "”…";
    if (resultsEl.childElementCount) {
      resultsEl.classList.add("filtering");
      const pill = document.createElement("div");
      pill.className = "filter-pill";
      pill.innerHTML = '<span class="spinner"></span>' + asking;
      resultsEl.prepend(pill);
    } else {
      resultsEl.innerHTML = '<div class="empty">' + asking + "</div>";
    }
    setSenseStatus("Asking Claude…");
    const call = key
      ? aiSenseMatches(sense.word, sense.rel, cand, key, senseModel)
      : proxySenseMatches(sense.word, sense.rel, cand);
    call.then((raw) => {
      const candSet = new Set(cand);
      const clean = new Set();
      raw.forEach((w) => { if (candSet.has(w)) clean.add(w); });
      aiCache.set(cacheKey, clean);
      if (activeTabId === tab.id) {
        applySenseFilter(tab, found, clean, clean.size.toLocaleString() + " of " + cand.length +
          " are " + sense.rel + " to “" + sense.word + "” (AI)");
      }
    }).catch((err) => {
      if (activeTabId !== tab.id) return;
      // AI unavailable (rate limit, budget, offline…) — degrade to the
      // bundled word-vector/WordNet filter instead of failing the search.
      setSenseStatus("AI filter unavailable (" + err.message + ") — using the offline filter.", true);
      offlineFilterAndRender(tab, found);
    });
  }

  function offlineFilterAndRender(tab, found) {
    if (!senseLoaded) {
      resultsEl.innerHTML = '<div class="empty">Loading word-sense data…</div>';
      loadSenseData(() => { if (activeTabId === tab.id) renderTabContent(tab); });
      return;
    }
    const ctx = senseContext(tab.sense);
    if (ctx && !ctx.ok) {
      setSenseStatus(ctx.reason + " — showing unfiltered. (Add an API key for smarter results.)", true);
      const rctx = tabCtx(tab);
      rctx.doubles = found.doubles;
      rctx.dists = found.dists;
      renderResults(found.results, found.q, rctx);
      return;
    }
    const keptSet = new Set(found.results.filter((e) => sensePass(e.w, ctx)).map((e) => e.w));
    applySenseFilter(tab, found, keptSet, keptSet.size.toLocaleString() + " of " +
      found.results.length.toLocaleString() + " are " + ctx.rel + " to “" + ctx.w + "” (offline)");
  }

  // one-tap fragment examples for the blank state
  const FRAG_EXAMPLES = [
    { f: "AH N JH", hint: "the orange tail" },
    { f: "EH ZH ER", hint: "treasure, measure…" },
    { f: "UH K IY", hint: "cookie, rookie…" },
    { f: "AO R * JH", hint: "AO R then JH, in order" },
  ];

  function renderTabContent(tab) {
    resultsEl.classList.remove("filtering");
    resultsEl.innerHTML = "";
    if (!tab || !tab.raw.trim()) {
      const chips = FRAG_EXAMPLES.map((x) =>
        '<button type="button" class="ex-chip ex-frag" data-frag="' + escapeAttr(x.f) +
        '" title="' + escapeAttr(x.hint) + '">' + escapeHtml(x.f) + "</button>").join("");
      resultsEl.innerHTML = '<div class="empty">Type or paste a pronunciation fragment above — or try one:' +
        '<div class="empty-actions">' + chips + "</div></div>";
      setSenseStatus("");
      return;
    }
    const found = search(tab.raw, { ignoreStress: tab.ignoreStress, mode: tab.mode, fuzzy: tab.fuzzy });
    if (tab.mixNote && found.q && !found.q.mixNote) found.q.mixNote = tab.mixNote;
    const sense = tab.sense;

    if (sense && sense.word) {
      aiFilterAndRender(tab, found); // relay (or local key); falls back to offline
      return;
    }
    setSenseStatus("");
    const ctx = tabCtx(tab);
    ctx.doubles = found.doubles;
    ctx.dists = found.dists;
    renderResults(found.results, found.q, ctx);
  }

  function showTab(id) {
    activeTabId = id;
    renderTabBar();
    renderTabContent(tabById(id));
    resultsEl.scrollIntoView({ behavior: SMOOTH, block: "nearest" });
  }

  // the box as search() will read it: mixed input becomes its sounds
  function tabQueryText(tab) {
    const mq = mixedQuery(tab.raw || "", tab.mode, tab.ignoreStress);
    return mq ? mq.frag : tab.raw;
  }

  function tabTitle(tab) {
    const raw = tabQueryText(tab);
    const q = spelledQuery(raw) || parseQuery(raw, tab.ignoreStress);
    let s = q ? queryDisplay(q) : (tab.raw || "").toUpperCase().trim();
    if (tab.fuzzy) s += " ~";
    return s.length > 22 ? s.slice(0, 21) + "…" : s;
  }

  function tabTooltip(tab) {
    const raw = tabQueryText(tab);
    const q = spelledQuery(raw) || parseQuery(raw, tab.ignoreStress);
    const s = q ? queryDisplay(q) : (tab.raw || "");
    const bits = [tab.mode, tab.fuzzy ? "fuzzy" : null, tab.ignoreStress ? "ignore-stress" : "with-stress", tab.sort];
    return s + "  [" + bits.filter(Boolean).join(" · ") + "]";
  }

  function pinCurrentTab() {
    const live = tabs[0];
    if (!live.raw.trim()) return;
    tabSeq += 1;
    const t = {
      id: "t" + tabSeq, live: false, raw: live.raw, mode: live.mode,
      fuzzy: live.fuzzy, ignoreStress: live.ignoreStress, sort: live.sort,
      sense: { word: (live.sense && live.sense.word) || "", rel: (live.sense && live.sense.rel) || "related" },
    };
    tabs.push(t);
    saveTabs();
    renderTabBar(t.id);  // flash the new tab; stay on live so you can keep searching
  }

  function closeTab(id) {
    const i = tabs.findIndex((t) => t.id === id);
    if (i <= 0) return; // never close the live tab
    tabs.splice(i, 1);
    if (activeTabId === id) { activeTabId = "live"; renderTabContent(tabs[0]); }
    saveTabs();
    renderTabBar();
  }

  function renderTabBar(flashId) {
    tabBarEl.innerHTML = "";
    tabs.forEach((tab) => {
      const b = document.createElement("button");
      b.className = "tab" + (tab.id === activeTabId ? " active" : "") + (tab.live ? " live" : "");
      b.title = tab.live ? "Current search — updates as you search" : tabTooltip(tab);
      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = tab.live ? "Live" : tabTitle(tab);
      b.appendChild(label);
      if (!tab.live) {
        const x = document.createElement("span");
        x.className = "tab-close";
        x.innerHTML = icon("ic-x");
        x.title = "Close tab";
        x.addEventListener("click", (e) => { e.stopPropagation(); closeTab(tab.id); });
        b.appendChild(x);
      }
      b.addEventListener("click", () => showTab(tab.id));
      if (tab.id === flashId) b.classList.add("tab-new-flash");
      tabBarEl.appendChild(b);
    });
    const add = document.createElement("button");
    add.className = "tab tab-add";
    add.title = "Pin the current results to a new tab";
    add.innerHTML = icon("ic-plus") + "<span>New tab</span>";
    if (!tabs[0].raw.trim()) add.disabled = true;
    add.addEventListener("click", pinCurrentTab);
    tabBarEl.appendChild(add);
    tabBarEl.hidden = !(tabs.length > 1 || tabs[0].raw.trim());
  }

  function saveTabs() {
    try {
      const pinned = tabs.filter((t) => !t.live).map((t) => ({
        raw: t.raw, mode: t.mode, fuzzy: t.fuzzy, ignoreStress: t.ignoreStress, sort: t.sort, sense: t.sense,
      }));
      localStorage.setItem(TABS_KEY, JSON.stringify(pinned));
    } catch (e) { /* localStorage unavailable */ }
  }

  function loadTabs() {
    try {
      const arr = JSON.parse(localStorage.getItem(TABS_KEY) || "[]");
      arr.forEach((t) => {
        tabSeq += 1;
        tabs.push({ id: "t" + tabSeq, live: false, raw: t.raw || "", mode: t.mode || "end",
          fuzzy: !!t.fuzzy, ignoreStress: t.ignoreStress !== false, sort: t.sort || "common",
          sense: t.sense || { word: "", rel: "related" } });
      });
    } catch (e) { /* ignore */ }
  }

  const RENDER_CAP = 2500;

  // highlight context for the render pass: which fragment tokens matched.
  // Set by renderResults, read by chipHtml. { segs (match-space), fuzzy, ignoreStress }
  let HL = null;
  let DISTS = null; // word -> weighted sound distance (sounds-like renders only)
  let lastWords = []; // words currently listed, in display order (for "Copy list")

  // token indices covered by any (non-overlapping) occurrence of any segment
  function hlIndices(tokens, segs) {
    const idx = new Set();
    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s];
      let i = 0;
      while (i + seg.length <= tokens.length) {
        const k = indexOfSub(tokens, seg, i);
        if (k < 0) break;
        for (let j = k; j < k + seg.length; j++) idx.add(j);
        i = k + seg.length;
      }
    }
    return idx;
  }

  // pronunciation display for a chip, with the matched tokens highlighted.
  // Match keys and display pron have identical token counts (fuzz/strip are 1:1).
  function pronHtml(e) {
    const disp = e.p.split(" ");
    if (!HL) return escapeHtml(e.p);
    const key = HL.fuzzy
      ? (HL.ignoreStress ? e.keyNSF : e.keyF)
      : (HL.ignoreStress ? e.keyNS : e.key);
    const idx = hlIndices(key.split(" "), HL.segs);
    if (!idx.size) return escapeHtml(e.p);
    return disp.map((t, i) => (idx.has(i) ? '<em class="hl">' + escapeHtml(t) + "</em>" : escapeHtml(t))).join(" ");
  }

  function chipHtml(e, dbl) {
    const pct = Math.max(0, Math.min(100, Math.round((e.z / 8) * 100)));
    const sylTxt = e.syl + " syll";
    const isUd = udInfo.has(e.w);
    const nu = newInfo.get(e.w);
    const mo = modInfo.get(e.w);
    const co = coInfo.get(e.w);
    const title = (e.z > 0 ? "commonality (Zipf) " + e.z.toFixed(2) : "rare / not in frequency data") +
      " · " + sylTxt +
      (isUd ? " · Urban Dictionary" + (udInfo.get(e.w) > 0 ? " (score " + udInfo.get(e.w).toLocaleString() + ")" : "") : "") +
      (nu ? " · new this decade (mainstream since " + nu.year + ")" : "") +
      (mo ? " · " + mo.cat + " term, in general use since " + mo.year : "") +
      (co ? " · " + coLabel(co.src) + " company" : "") +
      (dbl ? " · rhyme repeats ×" + dbl : "") +
      (DISTS && DISTS.has(e.w) ? " · sound distance " + DISTS.get(e.w).toFixed(2) : "");
    const udTag = isUd ? ' <span class="ud-tag" title="Urban Dictionary — click for the definition">UD</span>' : "";
    const newTag = nu ? ' <span class="new-tag" title="New this decade — click for the Urban Dictionary definition">’' + String(nu.year).slice(2) + "</span>" : "";
    // a modern-lexicon word that is not already flagged as slang
    const modTag = (mo && !isUd && !nu) ? ' <span class="mod-tag" title="' + escapeAttr(mo.cat + " term, in general use since " + mo.year) + '">’' + String(mo.year).slice(2) + "</span>" : "";
    const coTag = co ? ' <span class="co-tag" title="' + escapeAttr(coLabel(co.src) + " company") + '">Co</span>' : "";
    const dblTag = dbl ? ' <span class="dbl-tag">×' + dbl + "</span>" : "";
    return '<button class="word-chip' + (dbl ? " is-double" : "") + '" data-w="' + escapeAttr(e.w) + '" title="' + escapeAttr(title) + '">' +
      '<span class="chip-row"><span class="w">' + escapeHtml(e.w) + udTag + newTag + modTag + coTag + dblTag + "</span>" +
      '<span class="p">' + pronHtml(e) + "</span></span>" +
      '<span class="freq-track"><span class="freq-fill" style="width:' + pct + '%"></span></span>' +
      "</button>";
  }

  // render a flat or syllable-grouped grid for a list of entries
  function gridHtml(list, sort) {
    if (sort === "syllable") {
      const groups = new Map();
      list.forEach((e) => {
        if (!groups.has(e.syl)) groups.set(e.syl, []);
        groups.get(e.syl).push(e);
      });
      return Array.from(groups.keys()).sort((a, b) => a - b).map((s) => {
        const g = groups.get(s);
        return '<div class="syl-group"><h3>' + s + " syllable" + (s === 1 ? "" : "s") +
          " · " + g.length + '</h3><div class="word-grid">' +
          g.map((e) => chipHtml(e)).join("") + "</div></div>";
      }).join("");
    }
    return '<div class="word-grid">' + list.map((e) => chipHtml(e)).join("") + "</div>";
  }

  function renderResults(matches, q, ctx) {
    ctx = ctx || { sort: sortMode, fuzzy: fuzzyEl.checked, ignoreStress: ignoreStressEl.checked, mode: mode };
    resultsEl.classList.remove("filtering");
    const sort = ctx.sort;
    const near = ctx.mode === "near";
    const doubles = (ctx.doubles instanceof Map) ? ctx.doubles : new Map();
    const disp = q ? queryDisplay(q) : "";
    const spelled = !!(q && q.type === "spelled");
    // mixed input re-read as sounds (mixedQuery): say how the box read it
    const mixNote = (q && q.mixNote) ? '<div class="spell-note">' + q.mixNote + "</div>" : "";
    // spelled queries: say how the box read them, and offer the sound version
    const soundChip = (spelled && q.soundTail)
      ? '<button type="button" class="ex-chip ex-frag" data-frag="' + escapeAttr(q.soundTail) +
        '" title="Search by sound: ' + escapeAttr(q.soundTail) + '">Rhymes with “' + escapeHtml(q.word) + "” by sound</button>"
      : "";
    const spellNote = spelled
      ? '<div class="spell-note">Read as spelling. This box also takes sounds (phonemes, e.g. ' +
        "<span class=\"frag\">AA P</span>); look a word up above to get its sounds." +
        (soundChip ? '<div class="empty-actions">' + soundChip + "</div>" : "") + "</div>"
      : "";
    if (!matches.length && spelled) {
      resultsEl.innerHTML =
        '<div class="results-meta">No words ' + escapeHtml(disp) + "</div>" +
        '<div class="empty">Try fewer letters, or put <b>*</b> where any letters can go (<b>*top</b> = ends in “top”, <b>op*</b> = starts with “op”).' +
        (soundChip ? '<div class="empty-actions">' + soundChip + "</div>" : "") + "</div>";
      if (announceEl) announceEl.textContent = "No words " + disp;
      return;
    }
    if (!matches.length) {
      const hint = ctx.sense
        ? "No rhymes are <b>" + escapeHtml(ctx.sense.rel) + "</b> to “<b>" + escapeHtml(ctx.sense.w) +
          "</b>”. Try a broader relation, a different word, or turn on <b>Fuzzy</b>."
        : near
        ? "Nothing sounds close enough. Trim the pronunciation to its core, or switch matching to <b>Anywhere</b> to find it inside longer words."
        : "Try fewer phonemes, switch matching to <b>Anywhere</b>, or toggle <b>Ignore stress</b>.";
      // one-tap fixes — only offered on the live tab, where the controls apply
      const acts = [];
      if (ctx.live) {
        if (ctx.sense) {
          acts.push('<button type="button" class="ex-chip js-act" data-act="sense-clear">Clear the sense filter</button>');
          if (ctx.sense.rel !== "related") acts.push('<button type="button" class="ex-chip js-act" data-act="sense-related">Broaden to “Related”</button>');
        } else if (near) {
          // fuzzy/stress toggles don't apply in sounds-like mode
          acts.push('<button type="button" class="ex-chip js-act" data-act="mode-any">Match “Anywhere”</button>');
        } else {
          if (ctx.mode && ctx.mode !== "any") acts.push('<button type="button" class="ex-chip js-act" data-act="mode-any">Match “Anywhere”</button>');
          if (!ctx.fuzzy) acts.push('<button type="button" class="ex-chip js-act" data-act="fuzzy-on">Turn on Fuzzy</button>');
          if (ctx.ignoreStress === false) acts.push('<button type="button" class="ex-chip js-act" data-act="stress-on">Ignore stress</button>');
        }
      }
      resultsEl.innerHTML =
        '<div class="results-meta">No matches for <span class="frag">' + escapeHtml(disp) + "</span></div>" + mixNote +
        '<div class="empty">' + hint +
        (acts.length ? '<div class="empty-actions">' + acts.join("") + "</div>" : "") + "</div>";
      if (announceEl) announceEl.textContent = "No matches for " + disp;
      return;
    }

    // sort by the chosen mode (most common first by default). Sounds-like
    // results order by distance band first (half-point steps), so the closest
    // sound-alikes lead and the chosen sort ranks within each band.
    DISTS = near && (ctx.dists instanceof Map) ? ctx.dists : null;
    const cmp = sort === "alpha" ? byAlpha : sort === "syllable" ? bySyllable : byCommon;
    let sorted;
    if (DISTS) {
      const D = DISTS;
      const band = (e) => Math.round((D.get(e.w) || 0) * 2);
      sorted = matches.slice().sort((a, b) => (band(a) - band(b)) || cmp(a, b));
    } else {
      sorted = matches.slice().sort(cmp);
    }

    // split off "double rhymes" — words where a rhyme segment repeats (×2+)
    const doubleList = doubles.size ? sorted.filter((e) => doubles.has(e.w)) : [];
    const singleList = doubles.size ? sorted.filter((e) => !doubles.has(e.w)) : sorted;

    // arm the matched-fragment highlighter for this render pass
    if (q) {
      HL = {
        segs: ctx.fuzzy ? q.segs.map((s) => s.map(fuzzToken)) : q.segs,
        fuzzy: !!ctx.fuzzy,
        ignoreStress: ctx.ignoreStress !== false,
      };
    }

    const total = sorted.length;
    const baseSortLabel = sort === "common" ? "most common first"
      : sort === "syllable" ? "by syllables, then common" : "A–Z";
    const sortLabel = near ? "closest first, then " + baseSortLabel : baseSortLabel;
    const fuzzNote = (ctx.fuzzy && !near) ? " · <span class=\"fuzz-note\">fuzzy sounds</span>" : "";
    const nearNote = near ? " · <span class=\"fuzz-note\">sound-alikes, close in pronunciation</span>" : "";
    const senseNote = ctx.sense ? " · <span class=\"fuzz-note\">" + escapeHtml(ctx.sense.rel) +
      " “" + escapeHtml(ctx.sense.w) + "”</span>" : "";

    const meta =
      '<div class="results-meta">' + icon("ic-list") +
      "<span><b style=\"color:var(--text)\">" + total.toLocaleString() + "</b> match" + (total === 1 ? "" : "es") +
      (spelled ? " · words " + escapeHtml(disp) : " for <span class=\"frag\">" + escapeHtml(disp) + "</span>") +
      " · " + sortLabel + (spelled ? "" : fuzzNote) + nearNote + senseNote + "</span>" +
      '<button type="button" class="icon-btn js-copy-list" title="Copy the listed words, one per line">' +
      icon("ic-copy") + "Copy list</button></div>";

    let dblSection = "";
    if (doubleList.length) {
      const dShown = doubleList.slice(0, RENDER_CAP);
      dblSection = '<div class="double-section"><h3 class="double-head">' + icon("ic-layers") +
        "Double rhymes · " + doubleList.length + '</h3><div class="word-grid">' +
        dShown.map((e) => chipHtml(e, doubles.get(e.w))).join("") + "</div></div>";
    }

    const sShown = singleList.slice(0, RENDER_CAP);
    const body = sShown.length ? gridHtml(sShown, sort) : "";

    let note = "";
    if (singleList.length > RENDER_CAP) {
      note = '<div class="more-note">Showing the ' +
        (sort === "common" ? "most common " : "first ") + RENDER_CAP.toLocaleString() +
        " of " + singleList.length.toLocaleString() + ". Add more " + (spelled ? "letters" : "phonemes") + " to narrow it down.</div>";
    }

    resultsEl.innerHTML = meta + mixNote + spellNote + dblSection + body + note;
    HL = null;
    DISTS = null;
    lastWords = doubleList.slice(0, RENDER_CAP).concat(singleList.slice(0, RENDER_CAP)).map((e) => e.w);
    if (announceEl) announceEl.textContent = total.toLocaleString() + " match" + (total === 1 ? "" : "es") + " for " + disp;

    Array.from(resultsEl.querySelectorAll(".word-chip")).forEach((chip) => {
      chip.addEventListener("click", (e) => {
        const w = chip.getAttribute("data-w");
        // the UD / ’2x tags open the definition dialog; the rest of the chip looks the word up
        if (e.target.closest(".ud-tag, .new-tag")) { openUdDialog(w); return; }
        wordInput.value = w;
        syncClearBtns();
        doLookup();
        document.querySelector("header").scrollIntoView({ behavior: SMOOTH, block: "start" });
      });
    });
  }

  // ---- utilities ----
  function speak(word) {
    try {
      if (!window.speechSynthesis) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(word);
      u.rate = 0.95;
      window.speechSynthesis.speak(u);
    } catch (e) { /* no-op */ }
  }

  function copyText(text, btn) {
    const done = () => {
      if (!btn) return;
      btn.classList.add("copied");
      const orig = btn.innerHTML;
      btn.innerHTML = icon("ic-copy") + "Copied";
      setTimeout(() => { btn.classList.remove("copied"); btn.innerHTML = orig; }, 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
    done();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function escapeAttr(s) { return escapeHtml(s); }

  // ---- wire up ----
  // explicit lookup (button / Enter) auto-fills the search box for single-pron words;
  // live typing just previews the pronunciation (no auto-fill, no clobbering the box).
  lookupBtn.addEventListener("click", () => doLookup(true));
  wordInput.addEventListener("keydown", (e) => { if (e.key === "Enter") doLookup(true); });
  let liveTimer = null;
  wordInput.addEventListener("input", () => {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => doLookup(false), 180);
  });
  // the two "ignore stress" toggles are synced: flipping either updates both
  // (display/copy in step 1 + matching in step 2) and re-renders.
  function setIgnoreStress(on) {
    stripStress1El.checked = on;
    ignoreStressEl.checked = on;
    savePrefs();
    if (wordInput.value.trim()) doLookup();
    if (fragInput.value.trim()) doSearch();
  }
  stripStress1El.addEventListener("change", () => setIgnoreStress(stripStress1El.checked));

  // ---- all-time search tally + search log (server-side, survives redeploys) ----
  // Counts explicit search presses (button / Enter) with something in the box.
  // Each press also sends that search so we can see what people look for: the
  // search box, the lookup box, the page's shareable settings (?q=&m=...), where
  // the visit came from (ARRIVED_FROM) and this page load's random id. Sent
  // as text/plain so the browser skips a CORS preflight. The site works
  // identically when it fails (file://, backend down): the tally stays hidden.
  const STATS_URL = devOverride("RF_STATS_URL") || "https://runcabin.com/api/rhymer/searches";
  const tallyEl = $("searchTally");

  function renderTally(n) {
    if (!tallyEl || typeof n !== "number") return;
    tallyEl.textContent = n.toLocaleString() + " searches all-time";
    tallyEl.hidden = false;
  }

  // typed = the box as the person typed it; doSearch() may have rewritten it since
  function bumpSearchTally(typed) {
    try {
      const body = JSON.stringify({
        q: (typed || fragInput.value).trim().slice(0, 300),
        word: wordInput.value.trim().slice(0, 60),
        params: location.search.slice(0, 500),
        src: ARRIVED_FROM,
        visit: VISIT_ID,
      });
      fetchT(STATS_URL, {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body,
      }, TIMEOUT.quick)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (j) renderTally(j.count); })
        .catch(() => { /* best-effort */ });
    } catch (e) { /* fetch unavailable */ }
  }

  try {
    fetchT(STATS_URL, null, TIMEOUT.quick)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j) renderTally(j.count); })
      .catch(() => { /* tally stays hidden */ });
  } catch (e) { /* */ }

  // doSearch first: it rewrites the address bar, which the ping sends as params.
  // The typed text is read first: doSearch can rewrite mixed input to sounds.
  searchBtn.addEventListener("click", () => {
    const typed = fragInput.value;
    doSearch();
    if (typed.trim()) bumpSearchTally(typed);
  });
  fragInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const typed = fragInput.value;
      doSearch();
      if (typed.trim()) bumpSearchTally(typed);
    }
  });
  ignoreStressEl.addEventListener("change", () => setIgnoreStress(ignoreStressEl.checked));
  fuzzyEl.addEventListener("change", () => { savePrefs(); if (fragInput.value.trim()) doSearch(); });

  // ---- input quality-of-life: auto-grow, clear buttons, shortcuts ----
  function autoGrow() {
    fragInput.style.height = "auto";
    fragInput.style.height = Math.min(fragInput.scrollHeight, 140) + "px";
  }
  function syncClearBtns() {
    if (wordClear) wordClear.hidden = !wordInput.value;
    if (fragClear) fragClear.hidden = !fragInput.value;
  }
  function clearWord() {
    wordInput.value = "";
    syncClearBtns();
    doLookup(); // empty query hides the pron result
    wordInput.focus();
  }
  function clearFrag() {
    fragInput.value = "";
    autoGrow();
    syncClearBtns();
    doSearch(); // renders the blank-state examples + resets URL/title
    fragInput.focus();
  }
  if (wordClear) wordClear.addEventListener("click", clearWord);
  if (fragClear) fragClear.addEventListener("click", clearFrag);
  wordInput.addEventListener("keydown", (e) => { if (e.key === "Escape" && wordInput.value) { e.preventDefault(); clearWord(); } });
  fragInput.addEventListener("keydown", (e) => { if (e.key === "Escape" && fragInput.value) { e.preventDefault(); clearFrag(); } });
  fragInput.addEventListener("input", () => { autoGrow(); syncClearBtns(); });
  wordInput.addEventListener("input", syncClearBtns);

  // "/" jumps to the lookup box from anywhere (unless already typing)
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    wordInput.focus();
    wordInput.select();
  });

  // ---- example chips under the lookup box ----
  if (lookupExamples) {
    lookupExamples.addEventListener("click", (e) => {
      const b = e.target.closest(".ex-chip[data-w]");
      if (!b) return;
      wordInput.value = b.getAttribute("data-w");
      syncClearBtns();
      doLookup(true);
    });
  }

  // ---- "closest spellings" chips inside the not-found box ----
  notFound.addEventListener("click", (e) => {
    const b = e.target.closest(".ex-chip[data-w]");
    if (!b) return;
    wordInput.value = b.getAttribute("data-w");
    syncClearBtns();
    doLookup(true);
  });

  // ---- phoneme keyboard: tap sounds/operators to build the search box ----
  if (phonePanel) {
    phonePanel.addEventListener("click", (e) => {
      const key = e.target.closest(".ph-key");
      if (!key) return;
      const act = key.getAttribute("data-act");
      if (act === "clear") {
        fragInput.value = "";
      } else if (act === "back") {
        const toks = fragInput.value.trim().split(/\s+/).filter(Boolean);
        toks.pop();
        fragInput.value = toks.length ? toks.join(" ") + " " : "";
      } else {
        const ph = key.getAttribute("data-ph");
        const v = fragInput.value;
        fragInput.value = v + (v && !/\s$/.test(v) ? " " : "") + ph + " ";
      }
      autoGrow();
      syncClearBtns();
    });
  }

  // ---- delegated actions inside the results area ----
  resultsEl.addEventListener("click", (e) => {
    const frag = e.target.closest(".ex-frag");
    if (frag) { sendToSearch(frag.getAttribute("data-frag")); return; }
    const copyBtn = e.target.closest(".js-copy-list");
    if (copyBtn) { if (lastWords.length) copyText(lastWords.join("\n"), copyBtn); return; }
    const act = e.target.closest(".js-act");
    if (act) runEmptyAction(act.getAttribute("data-act"));
  });
  function runEmptyAction(a) {
    if (a === "mode-any") {
      const b = matchBtns.find((x) => x.getAttribute("data-mode") === "any");
      if (b) b.click();
    } else if (a === "fuzzy-on") {
      fuzzyEl.checked = true;
      doSearch();
    } else if (a === "stress-on") {
      setIgnoreStress(true);
    } else if (a === "sense-clear") {
      senseClearEl.click();
    } else if (a === "sense-related") {
      const b = senseRelBtns.find((x) => x.getAttribute("data-rel") === "related");
      if (b) b.click();
    }
  }

  // ---- slant-rhyme (fuzzy) group editor ----
  // Two independent sections: consonants (seeded defaults) and vowels
  // (unseeded — all loose until the user groups them). A picked-up sound can
  // only drop into boxes of its own section, so a vowel can never land in a
  // consonant group or vice versa.
  const fuzzyDialog = $("fuzzyDialog");
  const fzGroupsEl = $("fzGroups");
  const fzvGroupsEl = $("fzvGroups");
  const fuzzyCustomTag = $("fuzzyCustomTag");
  let fzEdit = null;      // consonant working copy while the dialog is open
  let fzvEdit = null;     // vowel working copy
  let fzPicked = null;    // sound currently "picked up"
  let fzPickedSet = null; // which section it came from: "cons" | "vows"

  function syncFuzzyTag() {
    if (fuzzyCustomTag) fuzzyCustomTag.hidden = fuzzyIsDefault(fuzzyGroups) && vowelsIsDefault(vowelGroups);
  }

  function fzLoose(groups, alphabet) {
    const used = new Set();
    groups.forEach((g) => g.forEach((c) => used.add(c)));
    return alphabet.filter((c) => !used.has(c));
  }

  function renderFzSection(rootEl, edit, alphabet, setName, looseLabel) {
    if (!rootEl) return;
    rootEl.innerHTML = "";
    const picked = fzPickedSet === setName ? fzPicked : null;
    const removeFromAll = (c) => edit.forEach((g) => {
      const i = g.indexOf(c);
      if (i >= 0) g.splice(i, 1);
    });
    const mkChip = (c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ph-key fz-chip" + (picked === c ? " picked" : "");
      b.title = picked === c ? "Tap a group to move " + c + " there" : "Pick up " + c;
      b.innerHTML = "<b></b>";
      b.firstChild.textContent = c;
      b.addEventListener("click", (e) => {
        e.stopPropagation(); // don't also trigger the box's move handler
        if (fzPicked === c && fzPickedSet === setName) { fzPicked = null; fzPickedSet = null; }
        else { fzPicked = c; fzPickedSet = setName; }
        renderFzEditor();
      });
      return b;
    };
    const mkBox = (label, chips, drop) => {
      const box = document.createElement("div");
      box.className = "fz-box" + (picked ? " droppable" : "");
      const h = document.createElement("div");
      h.className = "fz-box-label";
      h.textContent = label;
      box.appendChild(h);
      const row = document.createElement("div");
      row.className = "fz-row";
      chips.forEach((c) => row.appendChild(mkChip(c)));
      box.appendChild(row);
      const doDrop = () => {
        if (picked == null) return;
        drop(picked);
        fzPicked = null;
        fzPickedSet = null;
        renderFzEditor();
      };
      box.addEventListener("click", doDrop);
      if (picked != null) {
        // keyboard path: a picked-up chip must be droppable without a mouse
        box.tabIndex = 0;
        box.setAttribute("role", "button");
        box.setAttribute("aria-label", "Move " + picked + " to " + label);
        box.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          doDrop();
        });
      }
      return box;
    };
    edit.forEach((g, gi) => {
      rootEl.appendChild(mkBox("Group " + (gi + 1), g, (c) => { removeFromAll(c); g.push(c); }));
    });
    rootEl.appendChild(mkBox(looseLabel, fzLoose(edit, alphabet), removeFromAll));
  }

  function renderFzEditor() {
    renderFzSection(fzGroupsEl, fzEdit, ALL_CONSONANTS, "cons", "Loose sounds — each matches only itself");
    renderFzSection(fzvGroupsEl, fzvEdit, ALL_VOWELS, "vows", "Loose vowels — each matches only itself");
  }

  function openFuzzyDialog() {
    fzEdit = fuzzyGroups.map((g) => g.slice());
    fzvEdit = vowelGroups.map((g) => g.slice());
    fzPicked = null;
    fzPickedSet = null;
    renderFzEditor();
    if (typeof fuzzyDialog.showModal === "function") fuzzyDialog.showModal();
    else fuzzyDialog.setAttribute("open", "");
  }
  function closeFuzzyDialog() {
    fzPicked = null;
    fzPickedSet = null;
    if (fuzzyDialog.open) fuzzyDialog.close();
    else fuzzyDialog.removeAttribute("open");
  }

  if (fuzzyDialog) {
    $("fuzzyCfg").addEventListener("click", openFuzzyDialog);
    $("fzClose").addEventListener("click", closeFuzzyDialog);
    $("fzCancel").addEventListener("click", closeFuzzyDialog);
    $("fzNewGroup").addEventListener("click", () => { if (fzEdit) { fzEdit.push([]); renderFzEditor(); } });
    $("fzvNewGroup").addEventListener("click", () => { if (fzvEdit) { fzvEdit.push([]); renderFzEditor(); } });
    $("fzReset").addEventListener("click", () => {
      if (!fzEdit) return;
      fzEdit = DEFAULT_FUZZY_GROUPS.map((g) => g.slice());
      fzvEdit = DEFAULT_VOWEL_GROUPS.map((g) => g.slice());   // = all vowels loose
      fzPicked = null;
      fzPickedSet = null;
      renderFzEditor();
    });
    $("fzDone").addEventListener("click", () => {
      if (!fzEdit) return;
      // groups need 2+ sounds; anything smaller falls loose (matches itself)
      fuzzyGroups = fzEdit.map((g) => g.slice()).filter((g) => g.length >= 2);
      vowelGroups = fzvEdit.map((g) => g.slice()).filter((g) => g.length >= 2);
      CONS_MAP = buildRepMap(fuzzyGroups);
      VOW_MAP = buildRepMap(vowelGroups);
      try {
        if (fuzzyIsDefault(fuzzyGroups)) localStorage.removeItem(FUZZY_KEY);
        else localStorage.setItem(FUZZY_KEY, JSON.stringify(fuzzyGroups));
        if (vowelsIsDefault(vowelGroups)) localStorage.removeItem(VOWEL_FUZZY_KEY);
        else localStorage.setItem(VOWEL_FUZZY_KEY, JSON.stringify(vowelGroups));
      } catch (e) { /* localStorage unavailable */ }
      rebuildFuzzKeys();
      syncFuzzyTag();
      closeFuzzyDialog();
      // refresh whatever the user is LOOKING AT — pinned tabs re-run search()
      // against the rebuilt keys too, and live re-renders even when the box
      // was cleared after its last search
      if (activeTabId === "live" && fragInput.value.trim()) doSearch();
      else { const t = tabById(activeTabId); if (t) renderTabContent(t); }
    });
  }

  // ---- definitions, without leaving the site ----
  // Two CORS-open sources feed one dialog: Urban Dictionary's JSON API for
  // slang, Wiktionary's REST API for standard English. A click on a UD
  // badge/tag or the Define button pulls the definitions into a native dialog
  // (our styling, no ads) instead of bouncing the visitor off-site. The link
  // out lives in the dialog footer; a failed fetch falls back to a link.
  const udDialog = $("udDialog");
  const udBodyEl = $("udBody");
  const udTermEl = $("udTerm");
  const udSrcEl = $("udSrc");
  const udOutEl = $("udOut");
  const udFootUdEl = $("udFootUd");
  const udFootWikEl = $("udFootWik");
  const wikOutEl = $("wikOut");
  const UD_API = "https://api.urbandictionary.com/v0/define?term=";
  const WIK_API = "https://en.wiktionary.org/api/rest_v1/page/definition/";
  const UD_DEFS_SHOWN = 3;
  const WIK_POS_SHOWN = 4;      // parts of speech per term
  const WIK_DEFS_SHOWN = 5;     // senses per part of speech
  const udDefCache = new Map(); // term -> API list sorted by thumbs-up
  const wikDefCache = new Map(); // term -> PoS blocks (null = page not found)
  let udSeq = 0;                // ignore a slow response after another open/close

  function udEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  // UD marks cross-references with [brackets] — render them as plain text
  const udPlain = (s) => String(s || "").replace(/\[([^\]]*)\]/g, "$1");

  function renderUdDefs(term, list) {
    udBodyEl.innerHTML = "";
    if (!list.length) {
      udBodyEl.appendChild(udEl("p", "ud-status", "Urban Dictionary has no definitions for this one."));
      return;
    }
    list.slice(0, UD_DEFS_SHOWN).forEach((d) => {
      const card = udEl("article", "ud-def");
      card.appendChild(udEl("p", "ud-def-text", udPlain(d.definition)));
      if (d.example) card.appendChild(udEl("p", "ud-def-ex", udPlain(d.example)));
      const meta = udEl("p", "ud-def-meta");
      // the API stopped reporting real vote counts (everything comes back 0) —
      // only show votes when it actually sends some
      if ((d.thumbs_up || 0) + (d.thumbs_down || 0) > 0) {
        const up = udEl("span", "ud-votes");
        up.innerHTML = icon("ic-thumbs-up");
        up.appendChild(document.createTextNode((d.thumbs_up || 0).toLocaleString()));
        meta.appendChild(up);
        const down = udEl("span", "ud-votes down");
        down.innerHTML = icon("ic-thumbs-down");
        down.appendChild(document.createTextNode((d.thumbs_down || 0).toLocaleString()));
        meta.appendChild(down);
      }
      const year = String(d.written_on || "").slice(0, 4);
      meta.appendChild(udEl("span", null, "by " + (d.author || "anonymous") + (year ? ", " + year : "")));
      const permalink = safeHttpUrl(d.permalink);
      if (permalink) {
        const a = udEl("a", "ud-def-link", "open");
        a.href = permalink;
        a.target = "_blank";
        a.rel = "noopener";
        meta.appendChild(a);
      }
      card.appendChild(meta);
      udBodyEl.appendChild(card);
    });
    if (list.length > UD_DEFS_SHOWN) {
      udBodyEl.appendChild(udEl("p", "ud-status",
        "Top " + UD_DEFS_SHOWN + " of " + list.length.toLocaleString() + " definitions — the rest are on urbandictionary.com."));
    }
  }

  // shared dialog boot: title, source label + matching footer, loading state
  function defDialogStart(term, src) {
    const seq = ++udSeq;
    udTermEl.textContent = term;
    udSrcEl.textContent = "on " + src;
    udFootUdEl.hidden = src !== "Urban Dictionary";
    udFootWikEl.hidden = src !== "Wiktionary";
    udBodyEl.innerHTML = "";
    udBodyEl.appendChild(udEl("p", "ud-status", "Fetching definitions…"));
    if (typeof udDialog.showModal === "function") { if (!udDialog.open) udDialog.showModal(); }
    else udDialog.setAttribute("open", "");
    return seq;
  }

  // slang (UD-sourced terms) reads best on Urban Dictionary; everything else
  // gets the regular dictionary
  function openDefDialog(term) {
    if (udGenerated.has(term) || newGenerated.has(term)) openUdDialog(term);
    else openWikDialog(term);
  }

  function openUdDialog(term) {
    if (!udDialog) { window.open(udLink(term), "_blank", "noopener"); return; }
    const seq = defDialogStart(term, "Urban Dictionary");
    udOutEl.href = udLink(term);
    const cached = udDefCache.get(term);
    if (cached) { renderUdDefs(term, cached); return; }
    fetchT(UD_API + encodeURIComponent(term), null, TIMEOUT.quick)
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then((j) => {
        const list = (j && Array.isArray(j.list) ? j.list : [])
          .slice().sort((a, b) => (b.thumbs_up || 0) - (a.thumbs_up || 0));
        udDefCache.set(term, list);
        if (seq === udSeq) renderUdDefs(term, list);
      })
      .catch(() => {
        if (seq !== udSeq) return;
        udBodyEl.innerHTML = "";
        const p = udEl("p", "ud-status", "Couldn’t reach Urban Dictionary — ");
        const a = udEl("a", null, "open it there instead");
        a.href = udLink(term);
        a.target = "_blank";
        a.rel = "noopener";
        p.appendChild(a);
        p.appendChild(document.createTextNode("."));
        udBodyEl.appendChild(p);
      });
  }

  // Wiktionary definition HTML is stripped to plain text via an inert
  // DOMParser document (never attached, nothing executes)
  function htmlToText(html) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    return (doc.body.textContent || "").replace(/\s+/g, " ").trim();
  }

  function wikPageLink(term) {
    return "https://en.wiktionary.org/wiki/" + encodeURIComponent(term.replace(/ /g, "_"));
  }

  // response -> [{pos, senses: [text]}] (empty array = page exists, no usable text)
  function parseWikDefs(j) {
    const sections = Array.isArray(j && j.en) ? j.en
      : Object.keys(j || {}).map((k) => j[k]).find(Array.isArray) || [];
    const blocks = [];
    sections.slice(0, WIK_POS_SHOWN).forEach((sec) => {
      const senses = (Array.isArray(sec.definitions) ? sec.definitions : [])
        .map((d) => htmlToText(d.definition))
        .filter(Boolean)
        .slice(0, WIK_DEFS_SHOWN);
      if (senses.length) blocks.push({ pos: sec.partOfSpeech || "", senses: senses });
    });
    return blocks;
  }

  function renderWikDefs(term, blocks) {
    udBodyEl.innerHTML = "";
    if (!blocks || !blocks.length) {
      const p = udEl("p", "ud-status", "Wiktionary doesn’t have this one — ");
      const a = udEl("a", null, "search it there");
      a.href = "https://en.wiktionary.org/w/index.php?search=" + encodeURIComponent(term);
      a.target = "_blank";
      a.rel = "noopener";
      p.appendChild(a);
      p.appendChild(document.createTextNode("."));
      udBodyEl.appendChild(p);
      return;
    }
    blocks.forEach((b) => {
      const card = udEl("article", "ud-def");
      if (b.pos) card.appendChild(udEl("p", "wik-pos", b.pos));
      const ol = udEl("ol", "wik-defs");
      b.senses.forEach((s) => ol.appendChild(udEl("li", null, s)));
      card.appendChild(ol);
      udBodyEl.appendChild(card);
    });
  }

  function openWikDialog(term) {
    if (!udDialog) { window.open(wikPageLink(term), "_blank", "noopener"); return; }
    const seq = defDialogStart(term, "Wiktionary");
    wikOutEl.href = wikPageLink(term);
    const cached = wikDefCache.get(term);
    if (cached !== undefined) { renderWikDefs(term, cached); return; }
    const fetchDef = (title) => fetchT(WIK_API + encodeURIComponent(title.replace(/ /g, "_")), null, TIMEOUT.quick)
      .then((r) => {
        if (r.status === 404) return null;
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
    // pages are case-sensitive: try the lowercase term, then Capitalized
    // (proper nouns — CMUdict stores everything lowercased)
    fetchDef(term)
      .then((j) => (j !== null ? j : fetchDef(term.charAt(0).toUpperCase() + term.slice(1))))
      .then((j) => {
        const blocks = j === null ? null : parseWikDefs(j);
        wikDefCache.set(term, blocks);
        if (seq === udSeq) renderWikDefs(term, blocks);
      })
      .catch(() => {
        if (seq !== udSeq) return;
        udBodyEl.innerHTML = "";
        const p = udEl("p", "ud-status", "Couldn’t reach Wiktionary — ");
        const a = udEl("a", null, "open it there instead");
        a.href = wikPageLink(term);
        a.target = "_blank";
        a.rel = "noopener";
        p.appendChild(a);
        p.appendChild(document.createTextNode("."));
        udBodyEl.appendChild(p);
      });
  }

  function closeUdDialog() {
    udSeq++;
    if (udDialog.open) udDialog.close();
    else udDialog.removeAttribute("open");
  }

  if (udDialog) $("udClose").addEventListener("click", closeUdDialog);

  // ---- back to top ----
  if (toTopBtn) {
    window.addEventListener("scroll", () => { toTopBtn.hidden = window.scrollY < 600; }, { passive: true });
    toTopBtn.addEventListener("click", () => window.scrollTo({ top: 0, behavior: SMOOTH }));
  }

  // word-sense panel (offline bundles load lazily only if the AI path fails)
  let senseTimer = null;
  senseWordEl.addEventListener("input", () => {
    clearTimeout(senseTimer);
    senseTimer = setTimeout(() => { if (fragInput.value.trim()) doSearch(); }, 220);
  });
  senseWordEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (fragInput.value.trim()) doSearch(); } });
  senseClearEl.addEventListener("click", () => {
    senseWordEl.value = ""; setSenseStatus("");
    if (fragInput.value.trim()) doSearch();
  });
  senseRelBtns.forEach((b) => {
    b.addEventListener("click", () => {
      senseRelBtns.forEach((o) => o.classList.remove("on"));
      b.classList.add("on");
      senseRel = b.getAttribute("data-rel");
      savePrefs();
      if (senseWordEl.value.trim() && fragInput.value.trim()) doSearch();
    });
  });
  sensePanelEl.addEventListener("toggle", savePrefs);
  if (phonePanel) phonePanel.addEventListener("toggle", savePrefs);
  matchBtns.forEach((b) => {
    b.addEventListener("click", () => {
      matchBtns.forEach((o) => o.classList.remove("on"));
      b.classList.add("on");
      mode = b.getAttribute("data-mode");
      savePrefs();
      if (fragInput.value.trim()) doSearch();
    });
  });
  sortBtns.forEach((b) => {
    b.addEventListener("click", () => {
      sortBtns.forEach((o) => o.classList.remove("on"));
      b.classList.add("on");
      sortMode = b.getAttribute("data-sort");
      savePrefs();
      if (fragInput.value.trim()) doSearch();
    });
  });

  // ---- drop your best line (the wall) ----
  // Backend = /api/rhymer/lines on runcabin.com — a fixed-function relay next
  // to the sense proxy: it AI-checks every submission for spam before it goes
  // on the wall (see RhymerLinesController in the Cabin repo). The whole
  // section stays hidden unless the wall GET answers, so the page still works
  // over file:// and degrades cleanly if the endpoint is down or not yet
  // deployed.
  const PEN_KEY = "rf_penname";
  function linesApiUrl() {
    return devOverride("RF_LINES_URL") || "https://runcabin.com/api/rhymer/lines";
  }

  function lineWhen(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const opts = { month: "short", day: "numeric" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString(undefined, opts);
  }

  // m:ss for clip lengths and countdowns.
  function clipTime(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  function iconUse(btn, id) {
    const use = btn.querySelector("use");
    if (use) use.setAttribute("href", id);
  }

  // One player for every clip on the wall: starting one stops the last.
  const wallAudio = { el: null, btn: null, row: null };
  function wallStop() {
    if (wallAudio.el) wallAudio.el.pause();
    if (wallAudio.btn) {
      iconUse(wallAudio.btn, "#ic-play");
      wallAudio.btn.setAttribute("aria-label", wallAudio.btn.dataset.label || "Play");
    }
    if (wallAudio.row) wallAudio.row.classList.remove("playing");
    wallAudio.btn = null;
    wallAudio.row = null;
  }

  function clipRow(entry) {
    const row = document.createElement("div");
    row.className = "line-audio";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "voice-btn";
    btn.dataset.label = "Play " + entry.penName + "'s clip";
    btn.setAttribute("aria-label", btn.dataset.label);
    btn.innerHTML = '<svg aria-hidden="true"><use href="#ic-play"></use></svg>';
    const meter = document.createElement("span");
    meter.className = "voice-meter";
    meter.setAttribute("aria-hidden", "true");
    const fill = document.createElement("span");
    meter.appendChild(fill);
    const dur = document.createElement("span");
    dur.className = "voice-time";
    const total = entry.durationMs || 0;
    dur.textContent = total ? clipTime(total) : "";
    row.append(btn, meter, dur);

    btn.addEventListener("click", () => {
      if (wallAudio.btn === btn && wallAudio.el && !wallAudio.el.paused) { wallStop(); return; }
      wallStop();
      if (!wallAudio.el) {
        wallAudio.el = new Audio();
        wallAudio.el.preload = "none";
      }
      const a = wallAudio.el;
      a.ontimeupdate = () => {
        const len = isFinite(a.duration) && a.duration > 0 ? a.duration * 1000 : total;
        if (len) fill.style.width = Math.min(100, (a.currentTime * 1000 / len) * 100) + "%";
        dur.textContent = clipTime(Math.max(0, (len || 0) - a.currentTime * 1000));
      };
      a.onended = () => { fill.style.width = "0%"; dur.textContent = total ? clipTime(total) : ""; wallStop(); };
      const src = linesApiUrl() + "/" + entry.id + "/audio";
      if (a.dataset.src !== src) { a.src = src; a.dataset.src = src; }
      wallAudio.btn = btn;
      wallAudio.row = row;
      row.classList.add("playing");
      iconUse(btn, "#ic-pause");
      btn.setAttribute("aria-label", "Pause");
      const p = a.play();
      if (p && p.catch) p.catch(() => { wallStop(); linesNoteSet("Couldn't play that clip right now.", "err"); });
    });
    return row;
  }

  function lineCard(entry, fresh) {
    const fig = document.createElement("figure");
    fig.className = "line-card" + (fresh ? " fresh" : "") + (entry.audio ? " has-audio" : "");
    const q = document.createElement("blockquote");
    q.textContent = entry.line;           // textContent only — never HTML (for a clip: its transcript)
    const cap = document.createElement("figcaption");
    const pen = document.createElement("span");
    pen.className = "line-pen";
    pen.textContent = "— " + entry.penName;
    const when = document.createElement("span");
    when.className = "line-when";
    when.textContent = lineWhen(entry.at);
    cap.append(pen, when);
    if (entry.audio && entry.id) {
      if (entry.title) {
        const t = document.createElement("div");
        t.className = "line-title";
        t.textContent = entry.title;      // textContent only, like the line
        fig.append(t);
      }
      fig.append(clipRow(entry));
    }
    fig.append(q, cap);
    return fig;
  }

  function renderWall(lines) {
    const wall = $("linesWall");
    wall.textContent = "";
    if (!lines.length) {
      const empty = document.createElement("p");
      empty.className = "lines-empty";
      empty.textContent = "The wall is fresh — no lines yet. Yours could be the first.";
      wall.appendChild(empty);
      return;
    }
    lines.forEach((l) => wall.appendChild(lineCard(l, false)));
  }

  function linesNoteSet(msg, kind) {
    const note = $("linesNote");
    note.textContent = msg;
    note.classList.remove("ok", "err");
    if (kind) note.classList.add(kind);
  }

  function initLines() {
    const panel = $("linesPanel");
    const form = $("linesForm");
    const penEl = $("penName");
    const lineEl = $("lineInput");
    const btn = $("lineSubmit");
    if (!panel || !form) return;

    let request;
    try {
      request = fetchT(linesApiUrl(), null, TIMEOUT.quick);
    } catch (e) { return; }   // file:// quirks — keep the section hidden
    request
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("wall " + r.status))))
      .then((data) => {
        renderWall(data.lines || []);
        // Reveal BEFORE touching localStorage: with cookies/site-data blocked,
        // even reading window.localStorage throws, and we must not let a lost
        // pen-name prefill hide the whole (successfully rendered) wall.
        panel.hidden = false;
        try { penEl.value = localStorage.getItem(PEN_KEY) || ""; } catch (e) {}
      })
      .catch(() => {});       // backend absent — section stays hidden

    const voice = initVoice();

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const penName = penEl.value.trim();
      if (penName.length < 1) { linesNoteSet("Pick a pen name first.", "err"); penEl.focus(); return; }
      if (voice.recording()) return;
      const take = voice.take();
      const line = lineEl.value.trim();
      if (!take && line.length < 4) { linesNoteSet("That line needs a few more syllables.", "err"); lineEl.focus(); return; }

      btn.disabled = true;
      btn.classList.add("busy");
      voice.lock(true);

      let request;
      if (take) {
        // The clip itself goes up with its title; the server reads its length,
        // turns it into text, and judges the whole clip (a looser bouncer than
        // the one for typed lines).
        linesNoteSet("Listening to your clip…");
        const fd = new FormData();
        fd.append("penName", penName);
        const title = voice.title();
        if (title) fd.append("title", title);
        fd.append("audio", take.blob, take.type.indexOf("mp4") >= 0 ? "bar.m4a" : "bar.webm");
        request = fetchT(linesApiUrl() + "/voice", { method: "POST", body: fd }, TIMEOUT.voice);
      } else {
        linesNoteSet("Checking your line…");
        request = fetchT(linesApiUrl(), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ penName: penName, line: line }),
        }, TIMEOUT.line);
      }

      request
        .then((r) => {
          if (r.status === 429) throw new Error("slow-down");
          return r.json().then((d) => ({ http: r.status, d }));
        })
        .then(({ http, d }) => {
          if (d.status === "approved") {
            try { localStorage.setItem(PEN_KEY, penName); } catch (e) {}
            const wall = $("linesWall");
            const empty = wall.querySelector(".lines-empty");
            if (empty) empty.remove();
            wall.prepend(lineCard({
              id: d.id, penName: d.penName, line: d.line, at: d.at,
              audio: !!d.audio, durationMs: d.durationMs, title: d.title,
            }, true));
            if (take) voice.done(); else lineEl.value = "";
            linesNoteSet("That's a bar — it's on the wall.", "ok");
            if (announceEl) announceEl.textContent = "Your line is on the wall.";
          } else if (d.status === "rejected") {
            const heard = take && d.heard ? " We heard: “" + d.heard + "”" : "";
            linesNoteSet((d.reason || "That one didn't make the wall.") + heard, "err");
          } else {
            linesNoteSet(d.error || "Couldn't check your line right now — try again in a minute.", "err");
          }
        })
        .catch((err) => {
          linesNoteSet(err && err.message === "slow-down"
            ? "Easy — three drops a minute. Give it a moment."
            : err && err.name === "TimeoutError"
              ? "The wall took too long to answer — try again in a minute."
              : "Couldn't reach the wall — try again in a minute.", "err");
        })
        .finally(() => {
          btn.disabled = false;
          btn.classList.remove("busy");
          voice.lock(false);
        });
    });
  }

  // ---- voice bars: record up to 30 s instead of typing ----
  // MediaRecorder gives WebM/Opus in Chrome, Edge and Firefox and MP4/AAC in
  // Safari; the server checks the real length again and refuses past 30 s.
  // Browsers without a recorder never see the mic button.
  const VOICE_MAX_MS = 30000;
  const VOICE_MAX_BYTES = 600 * 1024;
  const VOICE_SILENT_PEAK = 0.015;   // loudest sample under ~-36 dBFS: nothing was said

  function initVoice() {
    const recBtn = $("lineRecord");
    const strip = $("voiceStrip");
    const shell = $("lineShell");
    const lineEl = $("lineInput");
    const submit = $("lineSubmit");
    const playBtn = $("voicePlay");
    const stopBtn = $("voiceStop");
    const redoBtn = $("voiceRedo");
    const discardBtn = $("voiceDiscard");
    const timeEl = $("voiceTime");
    const barEl = $("voiceBar");
    const dotEl = strip ? strip.querySelector(".voice-dot") : null;
    const titleShell = $("titleShell");
    const titleEl = $("clipTitle");
    const none = { recording: () => false, take: () => null, title: () => "", clear() {}, done() {}, lock() {} };
    if (!recBtn || !strip) return none;
    const md = navigator.mediaDevices;
    if (!window.MediaRecorder || !md || !md.getUserMedia) return none;

    recBtn.hidden = false;
    $("voiceNote").hidden = false;

    let rec = null;
    let stream = null;
    let chunks = [];
    let startedAt = 0;
    let ticker = null;
    let cutoff = null;
    let take = null;        // { blob, url, ms, type }
    let player = null;
    // Mic level while recording: the dot swells with the voice, and a take
    // that never rose above a whisper is not sent (speech-to-text makes up
    // words from silence). Only trusted when the level meter actually ran.
    let meter = null;       // { ctx, analyser, buf }
    let peak = 0;

    function pickType() {
      const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4"];
      for (const t of prefs) {
        try { if (MediaRecorder.isTypeSupported(t)) return t; } catch (e) {}
      }
      return "";
    }

    function setMode(mode) {   // "off" | "recording" | "ready"
      const on = mode !== "off";
      strip.hidden = !on;
      shell.hidden = on;
      recBtn.hidden = on;
      if (titleShell) titleShell.hidden = !on;   // a clip can carry a title; a typed line can't
      strip.classList.toggle("recording", mode === "recording");
      strip.classList.toggle("ready", mode === "ready");
      stopBtn.hidden = mode !== "recording";
      playBtn.hidden = redoBtn.hidden = discardBtn.hidden = mode !== "ready";
      submit.disabled = mode === "recording";
      if (mode === "ready") submit.focus();
      if (mode !== "recording") barEl.style.width = "0%";
    }

    function releaseMic() {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    function stopPlayer() {
      if (player) { player.pause(); player.currentTime = 0; }
      iconUse(playBtn, "#ic-play");
      playBtn.setAttribute("aria-label", "Play your take");
      if (take) { timeEl.textContent = clipTime(take.ms); barEl.style.width = "0%"; }
    }

    function clear() {
      stopPlayer();
      if (take) URL.revokeObjectURL(take.url);
      take = null;
      player = null;
      setMode("off");
    }

    function level() {
      if (!meter || meter.ctx.state !== "running") return 0;
      meter.analyser.getFloatTimeDomainData(meter.buf);
      let p = 0;
      for (let i = 0; i < meter.buf.length; i++) p = Math.max(p, Math.abs(meter.buf[i]));
      return p;
    }

    function tick() {
      const ms = performance.now() - startedAt;
      timeEl.textContent = clipTime(VOICE_MAX_MS - ms) + " left";
      barEl.style.width = Math.min(100, ms / VOICE_MAX_MS * 100) + "%";
      const p = level();
      peak = Math.max(peak, p);
      if (dotEl) dotEl.style.transform = "scale(" + (1 + Math.min(0.8, p * 3)).toFixed(2) + ")";
    }

    function stopMeter() {
      const heard = meter && meter.ctx.state === "running" ? peak : null;   // null: the meter never ran
      if (meter) { try { meter.ctx.close(); } catch (e) {} }
      meter = null;
      if (dotEl) dotEl.style.transform = "";
      return heard;
    }

    function stop() {
      clearInterval(ticker);
      clearTimeout(cutoff);
      ticker = cutoff = null;
      if (rec && rec.state !== "inactive") rec.stop();
    }

    async function start() {
      clear();
      wallStop();
      peak = 0;
      // The meter's context is made inside the click, before any await, so
      // Safari lets it run; if it doesn't, the take is never judged silent.
      let ctx = null;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) { ctx = new AC(); ctx.resume(); }
      } catch (e) { ctx = null; }
      try {
        stream = await md.getUserMedia({ audio: true });
      } catch (err) {
        if (ctx) ctx.close();
        linesNoteSet(err && err.name === "NotAllowedError"
          ? "The mic is blocked. Allow it for this site to record, or type your bar."
          : "Couldn't open a mic. Type your bar instead.", "err");
        return;
      }
      const type = pickType();
      try {
        rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 });
      } catch (err) {
        releaseMic();
        if (ctx) ctx.close();
        linesNoteSet("This browser can't record here. Type your bar instead.", "err");
        return;
      }
      if (ctx) {
        try {
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 2048;
          ctx.createMediaStreamSource(stream).connect(analyser);
          meter = { ctx: ctx, analyser: analyser, buf: new Float32Array(analyser.fftSize) };
        } catch (e) { try { ctx.close(); } catch (e2) {} meter = null; }
      }
      chunks = [];
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) chunks.push(ev.data); };
      rec.onstop = () => {
        const ms = Math.min(VOICE_MAX_MS, performance.now() - startedAt);
        const blobType = (rec && rec.mimeType) || (chunks[0] && chunks[0].type) || "audio/webm";
        const blob = new Blob(chunks, { type: blobType });
        rec = null;
        chunks = [];
        releaseMic();
        const heard = stopMeter();
        if (heard !== null && heard < VOICE_SILENT_PEAK) {
          setMode("off");
          linesNoteSet("Didn't hear anything. Check your mic and try again.", "err");
          return;
        }
        if (ms < 1000 || blob.size < 256) {
          setMode("off");
          linesNoteSet("Too short. Give it at least a second.", "err");
          return;
        }
        if (blob.size > VOICE_MAX_BYTES) {
          setMode("off");
          linesNoteSet("That take is too big to send. Try a shorter one.", "err");
          return;
        }
        take = { blob: blob, url: URL.createObjectURL(blob), ms: ms, type: blobType };
        timeEl.textContent = clipTime(ms);
        setMode("ready");
        linesNoteSet("Play it back, record again, or drop it on the wall.");
      };
      rec.start();
      startedAt = performance.now();
      setMode("recording");
      tick();
      ticker = setInterval(tick, 200);
      cutoff = setTimeout(stop, VOICE_MAX_MS);   // the hard stop at 30 s
      linesNoteSet("Recording. Say your bar, then hit stop.");
      if (announceEl) announceEl.textContent = "Recording. You have 30 seconds.";
      stopBtn.focus();
    }

    recBtn.addEventListener("click", start);
    stopBtn.addEventListener("click", stop);
    redoBtn.addEventListener("click", start);
    discardBtn.addEventListener("click", () => {
      clear();
      linesNoteSet("Take thrown away. Type your bar, or record another.");
      lineEl.focus();
    });
    playBtn.addEventListener("click", () => {
      if (!take) return;
      if (!player) {
        player = new Audio(take.url);
        player.ontimeupdate = () => {
          barEl.style.width = Math.min(100, player.currentTime * 1000 / take.ms * 100) + "%";
          timeEl.textContent = clipTime(take.ms - player.currentTime * 1000);
        };
        player.onended = stopPlayer;
      }
      if (!player.paused) { stopPlayer(); return; }
      wallStop();
      iconUse(playBtn, "#ic-pause");
      playBtn.setAttribute("aria-label", "Stop playback");
      const p = player.play();
      if (p && p.catch) p.catch(stopPlayer);
    });

    return {
      recording: () => !!rec,
      take: () => take,
      // Kept through "record again" and a rejected send; cleared once the clip is on the wall.
      title: () => (titleEl ? titleEl.value.trim() : ""),
      clear: clear,
      done() { clear(); if (titleEl) titleEl.value = ""; },
      lock(on) {
        [playBtn, redoBtn, discardBtn].forEach((b) => { b.disabled = on; });
        if (titleEl) titleEl.disabled = on;
      },
    };
  }

  // ---- boot ----
  function boot() {
    loadPrefs(); // sticky settings first; a ?q= URL below still overrides
    syncFuzzyTag();
    statusEl.innerHTML = '<span class="loading-pill"><span class="spinner"></span>Loading dictionary…</span>';
    // defer parse one frame so the loading state paints
    setTimeout(() => {
      const t0 = performance.now ? performance.now() : 0;
      parseData();
      const ms = performance.now ? Math.round(performance.now() - t0) : 0;
      statusEl.innerHTML =
        "<b style=\"color:var(--muted)\">" + entries.length.toLocaleString() +
        "</b> pronunciations loaded" + (ms ? " in " + ms + " ms" : "") +
        " · CMU Pronouncing Dictionary + " + udInfo.size.toLocaleString() +
        " Urban Dictionary terms + " + newInfo.size.toLocaleString() +
        " new words of the 2020s + " + modInfo.size.toLocaleString() +
        " modern words + " + coInfo.size.toLocaleString() +
        " company names · ranked by commonality.";
      [wordInput, lookupBtn, fragInput, searchBtn].forEach((el) => el.removeAttribute("disabled"));
      initLines();   // best-lines wall — reveals itself only if the API answers
      initNote();    // a note from Ryan — only for the one visitor it is meant for
      loadTabs();
      renderTabBar();
      syncClearBtns();
      if (!restoreFromUrl()) {
        renderTabContent(tabs[0]); // blank state with tap-to-try examples
        wordInput.focus();
      }
    }, 30);
  }

  // ---- a note from Ryan for one visitor ----
  // /api/rhymer/note on runcabin.com (RhymerNoteController in the Cabin repo)
  // answers 200 only for the one visitor a note is meant for and 204 for
  // everyone else, so this code holds no visitor's details and shows nothing
  // to anyone else. Once per browser; a reply goes to Ryan and never appears
  // on the site.
  const NOTE_SEEN_KEY = "rf_note_seen:";
  function noteApiUrl() {
    return window.RF_NOTE_URL || "https://runcabin.com/api/rhymer/note";
  }

  function initNote() {
    if (!window.fetch || typeof HTMLDialogElement === "undefined") return;
    fetch(noteApiUrl(), { headers: { Accept: "application/json" }, cache: "no-store" })
      .then((r) => (r.status === 200 ? r.json() : null))
      .then((note) => {
        if (!note || !note.text) return;
        const key = NOTE_SEEN_KEY + note.id;
        try { if (localStorage.getItem(key)) return; } catch (e) { /* storage blocked: show it */ }
        showNote(note, key);
      })
      .catch(() => { /* no note */ });
  }

  function showNote(note, key) {
    if (!document.getElementById("note-style")) {
      const st = document.createElement("style");
      st.id = "note-style";
      st.textContent =
        ".note-dialog { width: min(520px, calc(100vw - 28px)); }" +
        ".note-dialog .fz-head h2 { white-space: pre-wrap; }" +
        ".note-from { margin: 0 0 14px; }" +
        ".note-label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }" +
        ".note-dialog textarea { width: 100%; min-height: 110px; resize: vertical; }" +
        ".note-status { min-height: 1.4em; margin: 6px 0 0; font-size: 13px; color: var(--muted); }" +
        ".note-help { margin: 12px 0 0; }";
      document.head.appendChild(st);
    }

    const dlg = document.createElement("dialog");
    dlg.className = "fz-dialog note-dialog";
    dlg.setAttribute("aria-labelledby", "noteText");
    dlg.innerHTML =
      '<div class="fz-head">' +
        '<svg aria-hidden="true"><use href="#ic-feather"></use></svg>' +
        '<h2 id="noteText"></h2>' +
        '<button class="clear-btn" type="button" data-close title="Close (Esc)" aria-label="Close">' +
          '<svg aria-hidden="true"><use href="#ic-x"></use></svg></button>' +
      "</div>" +
      '<p class="fz-hint note-from">&mdash; Ryan, who made this site</p>' +
      '<form class="note-form">' +
        '<label class="note-label" for="noteReply">Write back if you want. Only I see it.</label>' +
        '<textarea id="noteReply" rows="4" maxlength="4000"></textarea>' +
        '<p class="note-status" role="status" aria-live="polite"></p>' +
        '<div class="fz-actions">' +
          '<span class="fz-spacer"></span>' +
          '<button class="btn ghost" type="button" data-close>Not now</button>' +
          '<button class="btn" type="submit"><svg aria-hidden="true"><use href="#ic-send"></use></svg>Send</button>' +
        "</div>" +
      "</form>" +
      '<p class="fz-hint note-help">If things are heavy right now, you can call or text 9-8-8, any time.</p>';
    dlg.querySelector("#noteText").textContent = note.text;

    const form = dlg.querySelector(".note-form");
    const box = dlg.querySelector("#noteReply");
    const status = dlg.querySelector(".note-status");
    const send = form.querySelector('button[type="submit"]');

    dlg.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => dlg.close()));
    dlg.addEventListener("close", () => dlg.remove());

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const text = box.value.trim();
      if (!text) { box.focus(); return; }
      send.disabled = true;
      status.textContent = "Sending...";
      fetch(noteApiUrl() + "/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text }),
      })
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          form.innerHTML = '<p class="note-status">Got it. Thank you.</p>';
        })
        .catch(() => {
          send.disabled = false;
          status.textContent = "That didn't send. Try again in a minute.";
        });
    });

    document.body.appendChild(dlg);
    dlg.showModal();
    try { localStorage.setItem(key, "1"); } catch (e) { /* storage blocked */ }
    fetch(noteApiUrl() + "/seen", { method: "POST" }).catch(() => { /* best effort */ });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
