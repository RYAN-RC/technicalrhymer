/* Technical Rhymer search core: the dictionaries, query parsing, matching
   and search, with no page, storage or network access. app.js (the page) and
   the tests in tests/ both use it.

   In the browser it sets window.RhymerCore; under Node it is a module.
     const rhymer = RhymerCore.create({ data: window });  // data: CMU_DATA, CMU_FREQ, ...
     rhymer.parseData();
     rhymer.search("AO R AH N JH", { mode: "end", ignoreStress: true, fuzzy: false });
*/
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RhymerCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VOWEL_DIGIT = /[0-2]$/;
  const VOWEL_BASE = new Set(["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"]);
  const isVowelTok = (t) => VOWEL_DIGIT.test(t) || VOWEL_BASE.has(t);
  const stripStress = (p) => p.replace(/[0-2]/g, "");
  const sylCount = (p) => (p.match(/[0-2]/g) || []).length;

  // Fuzzy matching: "like-sounding" sound classes. Consonant DEFAULTS group by
  // manner + voicing; the user can regroup them (gear next to the Fuzzy
  // toggle) and the page keeps custom groups in storage. Sounds in the same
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

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // One search instance over one set of dictionaries.
  //   opts.data         object holding the data strings (CMU_DATA, CMU_FREQ,
  //                     UD_DATA, NEW_DATA, MOD_DATA, CO_DATA); read by parseData()
  //   opts.fuzzyGroups  consonant groups for fuzzy matching (default: built in)
  //   opts.vowelGroups  vowel groups (default: none)
  function create(opts) {
    opts = opts || {};
    const data = opts.data || {};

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



    let CONS_MAP = buildRepMap(opts.fuzzyGroups || DEFAULT_FUZZY_GROUPS);
    let VOW_MAP = buildRepMap(opts.vowelGroups || DEFAULT_VOWEL_GROUPS);
    // The page's sound-group editor calls this, then rebuildFuzzKeys().
    function setGroups(consonantGroups, vowelGroups) {
      CONS_MAP = buildRepMap(consonantGroups);
      VOW_MAP = buildRepMap(vowelGroups);
    }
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
      const raw = data.CMU_FREQ || "";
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
      const raw = data.CMU_DATA || "";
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
      const raw = data.UD_DATA || "";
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
      const raw = data.NEW_DATA || "";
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
      const raw = data.MOD_DATA || "";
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
      const raw = data.CO_DATA || "";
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

    return {
      entries,
      byWord,
      freq,
      udInfo,
      udGenerated,
      newInfo,
      newGenerated,
      modInfo,
      modGenerated,
      coInfo,
      coGenerated,
      fuzzToken,
      fuzzStr,
      setGroups,
      rebuildFuzzKeys,
      parseData,
      indexEntry,
      coLabel,
      udLink,
      hamWithin,
      gapHamWithin,
      spellSuggestions,
      rhymeTail,
      parseQuery,
      spelledQuery,
      mixedQuery,
      spellMatcher,
      spelledDisplay,
      soundTailFor,
      queryDisplay,
      indexOfSub,
      countOcc,
      rhymeMultiplicity,
      matchOrdered,
      matchUnordered,
      soundsLikePass,
      search,
      byAlpha,
      byCommon,
      bySyllable,
    };
  }

  return {
    create,
    VOWEL_DIGIT,
    VOWEL_BASE,
    isVowelTok,
    stripStress,
    sylCount,
    ALL_CONSONANTS,
    ALL_VOWELS,
    DEFAULT_FUZZY_GROUPS,
    DEFAULT_VOWEL_GROUPS,
    sanitizeFuzzyGroups,
    buildRepMap,
    groupsEqual,
    fuzzyIsDefault,
    vowelsIsDefault,
    escapeHtml,
  };
});
