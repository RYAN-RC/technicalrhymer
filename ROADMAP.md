# Roadmap

Where Technical Rhymer goes next. All of it is search, ranking and interface
code over the dictionaries this repo already ships. Nothing here trains or
fine-tunes a model, or builds data for one.

Each phase ships on its own and is small enough to finish and publish in a few
sessions.

## The goal: a poet mushmouth

Type a line, get it back as different words that sound almost the same and
still make sense:

> the goal is a poet mushmouth
>
> that foal hisa slowed lush house

The target is a second line that reads like a real sentence, the way
`recognize speech` becomes `wreck a nice beach`.

From there the search goes exploring: it invents both lines, and the goal is
the longest match it can find where both still make sense.

What people get is a collaborative result box: the search proposes a pair of
lines, the poet locks, swaps and retypes words, and the search keeps the two
lines sounding alike.

This is Phase 8, defined in [HOLORIME.md](HOLORIME.md), and it comes next. Its
milestones build the parts of Phases 1 to 4 that it needs; what is left of
those phases follows.

## Phase 0: A test suite

**Built.** The search core lives in `core.js`, and `npm test` covers it. Every
phase below changes the search, so this came first.

- Pull the search core (parsing, matching, ranking) out of `app.js` into
  modules with no DOM access, still loaded by plain `<script>` tags so the
  site keeps working over `file://`.
- Unit tests for the query language: `*`, `|`, repeated `|` parts, the match
  modes, stress on and off.
- Golden tests: 50 words with their expected top rhymes, so a ranking change
  shows up as a diff.
- Run them in CI on every push.
- **Done when:** the tests run in CI and the old `build/verify_probe.py` check is
  folded in (now `tests/probe.test.js`).
- **Still open:** Ryan reads the golden rankings and marks the ones that are
  wrong, so later phases know what to fix.

## Phase 1: Slant rhymes that score properly

Today a sound either matches or it doesn't. Rappers rhyme on near-sounds.

- Score phonemes by their features: place, manner and voicing for consonants,
  height, backness and rounding for vowels. `M` / `N` and `IH` / `EH` are
  close; `M` / `S` is not.
- A "near rhyme" match mode ranked by that distance, so `purple` / `circle` and
  `orange` / `porridge` show up, ranked below perfect rhymes.
- **Done when:** near rhymes appear in their own section and the golden tests
  cover them.

## Phase 2: Multi-word rhymes

The famous ones are phrases: `orange` / `door hinge`, `Elvis` / `smell this`.

- Given a word's sound, find two- and three-word phrases whose joined sounds
  match it. Search runs over a phrase index built from common word pairs.
- Rank so real phrases come first: common words, natural word order.
- Keep it fast in the browser: build the phrase index offline in `build/`,
  load it lazily like the word vectors.
- **Done when:** a search for `orange` returns `door hinge` in its first page,
  in under 200 ms on a mid-range phone.

## Phase 3: Rap pronunciation

Rappers bend words to make them land. Today the site only knows the
dictionary's way.

- Hand-written rules for the common bends: dropped final `G` (`runnin'`),
  stress moved to the end of a line, `ER` / `AH R` swaps, a schwa pushed to a
  full vowel, regional vowel mergers.
- A "Rap mode" switch that searches with the bends switched on, and shows which
  rule made each match.
- Rules live in one data file with an example for each, so a rule can be added
  without touching the engine.
- **Done when:** Rap mode is on the site with at least 10 rules, each with a
  test.

## Phase 4: The most surprising rhymes

A ranking for the rhyme nobody saw coming.

- Score every result on:
  - **Sound:** how well it rhymes (Phases 1 to 3).
  - **Meaning distance:** how far apart the two words are, using the GloVe
    vectors already in `vec-data.js`. `treasure` / `pleasure` are close;
    `orange` / `door hinge` are far.
  - **Rarity:** less common words and phrases score higher (the Zipf scores
    already in `freq-data.js`).
  - **Shape:** more syllables matched and multi-word matches score higher.
- A "Most surprising" sort next to the existing ones, with a short reason on
  each result ("strong rhyme, unrelated meaning, 3 syllables").
- The weights are plain constants in one file, set by hand against a list of
  pairs Ryan rates, and covered by golden tests.
- **Done when:** the sort is live and its top 10 for the golden words match
  Ryan's picks more often than not.

## Phase 5: Paste a verse, see its rhymes

- A box where you paste a verse. Every rhyme group gets its own color: end
  rhymes, internal rhymes and multis, including across line breaks.
- Click a group to see its sounds lined up phoneme by phoneme.
- Works with Rap mode from Phase 3.
- Nothing pasted leaves the browser and nothing is saved.
- **Done when:** a verse up to 32 lines is marked in under a second.

## Phase 6: Fresh slang

- A monthly job in `build/` that finds new slang terms, gives them a
  pronunciation, and opens a pull request with the diff so a person approves
  each batch.
- Every term keeps the year it first appeared, as `new-data.js` does now.
- **Done when:** the job runs on a schedule and its first pull request merges.

## Phase 7: Other languages

- Sounds written in IPA, the international phonetic alphabet, for every new
  language. English keeps ARPABET, with a mapping table between them.
- Pronunciations from Wiktionary through the WikiPron data and the epitran
  tool; each source and its license goes in `THIRD-PARTY.md`.
- Each language rhymes its own way: Spanish has full rhyme and vowel-only
  rhyme, French matches the sounds before the last vowel, Japanese counts
  morae. Each gets its own rule file, written with a native speaker.
- A language picker; the URL keeps the language so searches can be shared.
- Order: Spanish, then French, then by demand.
- **Done when:** Spanish search ships with its own golden tests.

## Phase 8: Mushmouth, a holorime algorithm

Rewrite a whole line into different words with nearly the same sound that
still make sense. The algorithm, designed by Ryan Mergen, is defined in
[HOLORIME.md](HOLORIME.md). In short:

1. Look first for single words that cover two or three words of the other
   line (`hisa` for `is a`), and build around those. They beat a landing
   pad.
2. Where no spanning word reaches the end, pick the last word's rhyme first,
   so the line knows where it is headed.
3. Build the rest two words at a time, each pair growing meaning and
   leaning toward the ending.
4. Slant and bend sounds toward common rhymes when they don't fit.
5. Match the vowels in order and let consonants give. Use connecting words as
   little as possible, except when opening up a longer word. Keep at most one
   word of the original line, only when it holds the meaning together.
6. Keep the best few hundred paths at each step, and score the finished
   lines for sound, meaning, commonness and, above the other meaning scores,
   whether they read like a real sentence.
7. When the second line gets stuck, tweak the first line (the original) at
   the stuck spot, with a synonym or another form of the word, and search
   again from there. The tweak must keep what the first line means, and the
   smallest change in meaning wins.
8. Massage meaning in both lines: polish the second line's words for sense,
   and when the first line is tweaked, re-massage the second to match. Go
   back and forth while the score rises, a few rounds at most.

Then explore: invent both lines, growing whichever one is behind, and chase
the longest pair Ryan would perform. The one to beat first is his own, at nine
beats.

**On the page:** the collaborative result box. The search proposes, and the
poet locks words, swaps them, types over them and grows the pair, in either
line, while both lines are shown sound by sound with the slants and bends
marked.

### Milestones

Part 1, rewrite a typed line. It has known answers, so it comes first.

| | Build | Done when |
| --- | --- | --- |
| 1 | Score how close two lines sound | Ryan's rewrites beat 1,000 random lines |
| 2 | Rap bends, and squished words like `hisa` | 10 rules, each with a test |
| 3 | Words that cross word breaks | `recognize` gives `wreck a nice` |
| 4 | Fast phrase lookup | `orange` gives `door hinge` in under 200 ms |
| 5 | Word order | Ryan's lines beat their own scrambles |
| 6 | Meaning across the whole line | It ranks lines the way Ryan does more often than not |
| 7 | The full search | `recognize speech` gives `wreck a nice beach` in the top 10 |
| 8 | Speed | A 10-syllable line takes under 2 seconds |

Part 2, invent both lines and work on them together.

| | Build | Done when |
| --- | --- | --- |
| 9 | Grow both lines at once | Started from `recognize`, it finds `recognize speech` / `wreck a nice beach` by itself |
| 10 | Finish and polish both lines as real sentences | Ryan calls both lines real sentences in most of its top 10 |
| 11 | The collaborative result box | Lock, swap, type, grow and rate all work in either line, and a locked word never changes |
| 12 | Chase the record | A pair longer than nine beats that Ryan would perform |

Tweaking a typed first line when the search is stuck (Step 7 in HOLORIME.md)
comes after these.

**Done when:** the tests in HOLORIME.md pass.

## How to work on it

- Open `index.html` directly, or `python -m http.server 8731`.
- Data files are rebuilt by the scripts in `build/` (see README).
- The site's server side (search API, wall, search log) lives in a separate
  repo and is not part of this roadmap.
