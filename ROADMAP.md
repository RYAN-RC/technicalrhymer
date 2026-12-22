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

Phases 0 to 4 build the parts. Phase 8 puts them together.

## Phase 0: A test suite

`app.js` is about 3,000 lines with no tests in this repo. Every phase below
changes the search, so this comes first.

- Pull the search core (parsing, matching, ranking) out of `app.js` into
  modules with no DOM access, still loaded by plain `<script>` tags so the
  site keeps working over `file://`.
- Unit tests for the query language: `*`, `|`, repeated `|` parts, the match
  modes, stress on and off.
- Golden tests: 50 words with their expected top rhymes, so a ranking change
  shows up as a diff.
- Run them in CI on every push.
- **Done when:** the tests run in CI and `build/verify_probe.py` is folded in.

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

## Phase 8: Mushmouth

Rewrite a whole line into new words with nearly the same sound. The method
below was designed by Ryan Mergen. It is a search, not a generator: it builds the new line word by word and keeps the
paths that sound right and mean something.

**The search**

1. Turn the line into one run of sounds, with the word breaks thrown away.
2. **Pick the ending first.** Find the candidate last words: words or
   phrases that rhyme with the line's last sounds, exactly, as a slant
   (Phase 1) or a bend (Phase 3), preferring common rhyme endings. Each one
   is a destination: `lush house` for `mushmouth`. Now the search knows
   where it is headed, and the ending sets what the line is about.
3. Then go back to the first sound. Every word whose pronunciation matches
   the next few sounds is a candidate first word, and it scores better when
   its meaning already leans toward the chosen ending.
4. For each first word, find second words that match the next sounds **and
   grow meaning with the first**: the pair has to belong together (close in
   the GloVe vectors, or a common word pair). `slowed` then `lush` beats
   `slowed` then `lust`, because the meaning is still going somewhere.
5. Do the same on the next two words, and the next, keeping the meaning of
   the line so far and the ending in view, so each pair moves the line
   toward the ending it picked.
6. Keep only the best few hundred paths at each step (a beam search), so a
   long line stays fast. Each path keeps its own ending.
7. A path wins when its words use up every sound up to the ending and join
   it cleanly.

**Connecting words as little as possible.** `the`, `a`, `of`, `is`, `to`
and the like can soak up a stray sound, but each one costs points and there
is a cap per line. The line should be carried by real words.

**Bend toward common rhymes.** When a sound doesn't fit, the search may slant
or bend it, and it prefers the bend that lands on a rhyme ending many common
words share (`-ush`, `-ouse`) over a rare one. That is how `mushmouth` can
become `lush house`.

**Almost never the same words.** Keeping a word from the original line in
the same place costs points, and a line may keep at most one. So a kept word
survives only when it holds the meaning together better than any swap, and
the result still says something new.

**Score of a line:** sound match (how few sounds were slanted or bent, and how
far), how strongly each pair and the whole line hang together, how common the
words are, minus the connecting-word cost.

**On the page:** the top 10 lines, each shown sound by sound under the
original with the slants and bends marked. Searching runs in a Web Worker so
the page stays responsive.

**Done when:**

- `the goal is a poet mushmouth` gives back lines as good as
  `that foal hisa slowed lush house`, judged by Ryan.
- A set of 20 test lines, each with Ryan's best rewrite, runs as golden
  tests.
- A 10-syllable line finishes in under 2 seconds on a mid-range phone.

**Builds on:** Phase 1 (slants), Phase 2 (words over a run of sounds),
Phase 3 (bends) and Phase 4 (meaning scores).

## How to work on it

- Open `index.html` directly, or `python -m http.server 8731`.
- Data files are rebuilt by the scripts in `build/` (see README).
- The site's server side (search API, wall, search log) lives in a separate
  repo and is not part of this roadmap.
