# A holorime algorithm

Designed by Ryan Mergen, 2026.

A **holorime** is a line rewritten into different words that sound almost the
same. Poets have written them by hand for over a century. This file defines
an algorithm that finds them and makes them mean something:

> the goal is a poet mushmouth
>
> that foal hisa slowed lush house

It is a search over sounds, scored for meaning. It does not generate text
with a model.

## The target

**The second line reads like a real sentence.** Given two results, the one a
person could say and mean beats the one that only sounds closer. The target
example is an old joke among speech recognition engineers:

> recognize speech
>
> wreck a nice beach

```
recognize speech     R EH K AH G N AY Z  S P IY CH
wreck a nice beach   R EH K AH   N AY    S B IY CH
```

All four vowels match in order. One word, `recognize`, opens into three. No
word is kept. The sound cost is 0.9: the G and the Z dropped (0.4 each) and
P for B (0.1).

## The goal: the biggest match

Explore the rhyme space and find the longest pair of lines that sound alike
and both make sense. **The machine invents both lines.** Nobody types the
first one.

The record is counted in beats (vowels), and a pair counts only when Ryan
would perform it:

| Beats | Pair |
| --- | --- |
| 4 | `recognize speech` / `wreck a nice beach` |
| 9 | Ryan's `the big blue dog withstood the abuse` / `duh, dig you, god is a good excuse` |
| 12 | The French classic by Marc Monnier, one alexandrine a line |

There are two ways to run the search, over the same sounds, prices and
scores:

- **Explore** invents both lines. See "Explore: invent both lines".
- **Rewrite** takes a line and finds its holorime (Steps 1 to 8). It has known
  answers, so it is built first and is how the parts are tested.

## Terms

| Term | Meaning |
| --- | --- |
| **Line** `L` | The input, a sequence of words. |
| **Sounds** `S` | `L`'s pronunciations joined into one phoneme sequence, word breaks removed. Stress is ignored by default. |
| **Pron(w)** | The phonemes of a word or phrase `w`, from the dictionaries (CMUdict, slang, modern words). |
| **Sound cost** `c(a, b)` | How far two phoneme sequences are apart: 0 for an exact match, small for a slant (near phonemes by their features), and a fixed rule cost for a rap bend. Vowels weigh much more than consonants (see Rules). |
| **Tail popularity** `pop(t)` | How many common words end in the rhyme tail `t`, weighted by word frequency. `-ush` and `-ouse` are high. |
| **Link** `link(a, b)` | How strongly two words belong together: word-vector similarity, raised when the two are a common word pair. |
| **Sense** `sense(line)` | How much a line reads like a real sentence, from the order of its words: how often each word follows the one before it, and whether the kinds of words (noun, verb, adjective, ...) come in an order a sentence uses. Unlike `link`, scrambling the words changes it. |
| **Overhang** | While both lines are being built, the sounds one line has said that the other has not matched yet. |
| **Seam** | A place where both lines break between words at the same spot in the lined-up sounds. |
| **Connector** | A word from a short closed list (`the`, `a`, `an`, `of`, `is`, `to`, `in`, `and`, ...). |
| **Spanning word** | One word of either line whose sounds cover two or three words of the other, across their word breaks: `hisa` for `is a`, `excuse` for `the abuse`, and the other way round, `withstood` for `is a good`. |
| **Kept word** | A word of the result that is the same word as `L` has at that place in the sounds. |
| **Dead spot** | The position in `S` where the second line got stuck: every path died: no word, slant or bend could carry on from there. |
| **Tweak** | A small change to the original line that keeps what it says: a synonym, another form of the word (tense, plural), or a connector added or dropped. |

## The algorithm

### Step 1. Find spanning words first

Before anything else, look for single words that cover the sounds of two or
three words of the other line at once. In the example, `hisa` covers `is a`.
These are the strongest moves a holorime has: they hide the word breaks, which
is what makes a holorime surprising, and they leave fewer pieces to fill.

1. For every run of two or three consecutive words in the first line, find
   single words whose pronunciation matches the run's joined sounds,
   exactly, as a slant or as a bend. Then the other way round: for every
   longer word in the first line, find runs of two or three words that
   match it.
2. Rank them by how well they match, how many words they cover (three beats
   two), and how common they are.
3. **Iterate these first.** Seed the search with the best spanning words, and
   with combinations of them that don't overlap, before any other path. The
   rest of the line is then built in the gaps between them (Step 3), and
   each gap's words must grow meaning with the spanning words on either side.
4. Do the same while massaging (Step 8): a swap that merges two or three
   words into one spanning word is tried before any other swap.

A spanning word is preferred over a landing pad. When one sits at the end of
the line, it is the ending, and Step 2 only fills in where no spanning word
reaches the end.

Both ways, in one of Ryan's pairs:

> the big blue dog withstood the abuse
>
> duh, dig you, god is a good excuse

`withstood` opens into `is a good`, and `the abuse` closes into `excuse`.

### Step 2. Pick the ending (the landing pad)

When no spanning word from Step 1 reaches the end of the line, the line
still has to know where it is headed.

For each suffix of `S` (the last stressed vowel onward, and longer suffixes
back to the last two words of `L`), find words and two-word phrases `e` with
a low sound cost `c(Pron(e), suffix)`. Prefer endings that land on popular
rhyme tails:

```
endScore(e) = - c(Pron(e), suffix) + w_pop * log pop(tail(e)) + w_freq * zipf(e)
```

Keep the best `K_end` endings (about 30). Each becomes the destination of its
own paths. Paths seeded with spanning words are explored before paths that
rely on a landing pad alone. For `mushmouth`, `lush house` is one.

### Step 3. Build toward the ending, two words at a time

For each ending `e`, the sounds left to cover are `S[0 .. start(e))`.

A path holds: its position `i` in `S`, its words so far, its ending `e`, a
meaning vector `m` (the average of its content words' vectors, starting with
`e`'s), and its counts of connectors and kept words.

From position `i`:

1. **First word of a pair.** Try every word `w1` whose pronunciation matches
   sounds starting at `i` with low sound cost. Score it by its sound cost and
   how well it fits the line's meaning so far: `link(w1, m)`. At the very
   start, `m` is the ending, so the first word already leans toward where
   the line is going.
2. **Second word of the pair.** For each `w1`, try every `w2` matching the
   next sounds. It must **grow meaning with `w1`**: score `link(w1, w2)`
   heavily, and `link(w2, m)` lightly. `slowed lush` beats `slowed lust`.
3. **Keep it a sentence.** Score each new word by how well it follows the
   word before it (`sense`), so a path heading for a real sentence stays
   ahead of one that only collects related words.
4. Add both, update `m`, and move to the next two words.

A connector may stand in for either word of a pair to soak up a stray sound,
at a cost (rule below).

### Step 4. Bend toward common rhymes

When no word matches the next sounds closely, a sound may be slanted (a near
phoneme) or bent (a rap pronunciation rule, such as a dropped final `G` or a
schwa pushed to a full vowel). The cost of a slant or bend is lowered when it
lands the word on a popular rhyme tail:

```
c_bend(w) = c(Pron(w), sounds) - w_tail * log pop(tail(w))
```

This is how `mushmouth` becomes `lush house` and not some rare word that
matches one more phoneme.

### Step 5. Keep the best paths

After each pair, keep only the best `B` paths (a beam, about 300), across all
endings together, so a long line stays fast. Paths that have overshot the
start of their ending are dropped.

### Step 6. Finish

A path is complete when its words account for every vowel in
`S[0 .. start(e))` and its last word meets the ending without overlapping it.
Consonants left over at a join are dropped and priced. The
result is the path's words followed by `e`.

### Step 7. Stuck on the second line: tweak the first

A holorime is two lines: the original (the first line) and the one being
built to sound like it (the second line). Sometimes the second line gets
stuck: the first line has a stretch of sounds nothing can follow. Then the
search changes the first line, not the rules.

1. **Stuck on the second line** means no path finished, or the best finished
   score is below a floor. Find the dead spot: the position where the most promising paths
   died.
2. Take the original word that covers the dead spot. Try tweaks of it:
   synonyms (WordNet), other forms of the word, or adding or dropping a
   connector next to it. `mushmouth` could become `mumbler`; `poet` could
   become `poets`.

   **Keep an eye on meaning the whole time.** A tweak has to say what the
   original said, not just unlock the sounds:

   - **The word:** the tweak must stay close to the word it replaces
     (a WordNet synonym or form of it, or `link(word, tweak)` above a floor).
   - **The whole first line:** the tweaked line's meaning vector must stay
     close to the original line's. A swap that is a fine synonym on its own
     but shifts what the line is about is refused.
   - **The second line:** prefer tweaks that keep the meaning the second line
     has already built, so the reused part still fits what comes after.
   - **Drift costs points.** Every tweak pays for how far it moved the
     meaning (`drift`), so the search picks the smallest change in meaning
     that gets the second line unstuck, not just the first one that works.
3. Re-run the search on each tweaked line. Paths that ended before the
   tweaked word are reused, so only the sounds from the dead spot onward are
   searched again. A tweak inside the ending picks the ending again (Step 2).
4. If it is still stuck, tweak the next dead spot. Stop after `T_max` tweaks
   (about 2): a line changed more than that is no longer the original.

The result is then a pair: the tweaked original and its holorime, shown
together, with the tweaks marked.

### Step 8. Massage meaning in both lines

Meaning can be massaged in either line, and a change in one often means the
other has to give a little too.

1. **Massage the second line.** Once a holorime is finished, go over it word
   by word and pair by pair. Try swaps that cover the same sounds, or nearly
   (a slant or a bend), and keep a swap when it makes the line hang together
   better than it costs in sound. A finished line that reads weakly gets
   polished here rather than thrown away.
2. **After a tweak to the first line, massage the second again.** A Step 7
   tweak changes the first line's sounds and meaning. The second line's
   words around that spot are re-checked so they still make sense with the
   new first line and with each other.
3. **Back and forth.** If massaging the second line still leaves it weak at
   a spot, a small tweak to the first line there (Step 7, with all its
   meaning checks) may open better words, and the second line is massaged
   again. Each round has to raise the score.
4. **Stop** when a round no longer raises the score, or after `R_max` rounds
   (about 3). The first line's tweak limit (`T_max`) and drift cost still
   apply across all rounds.

The first line is the poet's, so the second line is massaged first and the
first line is touched only when the second can't get there alone.

## Explore: invent both lines

A first draft of the method, not settled yet.

1. **Start from a spanning word.** Take a word and a run of two or three words
   that sound like it (`recognize` and `wreck a nice`), one for each line.
   Every such pair in the dictionary is a possible start.
2. **The line that is behind goes next.** One line always has an overhang.
   Add a word to the other line that matches the overhang at a low sound
   cost. Whatever that word says past the overhang becomes the new overhang,
   and the lines trade places.
3. **Keep both lines sentences.** Score `sense` for each line on its own, and
   rank a path by its weaker line, so one good line can't carry a bad one.
4. **Grow both ways.** Add words before the start as well as after it.
5. **Close the pair** when the overhang is gone, or is only a consonant or
   two that can be dropped at their price, and both lines are finished
   sentences.
6. **Keep the best paths** at every length, not just the best overall, so
   long pairs are not crowded out by short ones.

What makes a long pair count:

- **One sentence a line.** Short holorimes set end to end are not a long one.
  If a pair can be cut into two that each stand alone, it counts as the longer
  of the two.
- **Seams cost points, but are allowed.** The fewer there are, the more the
  word breaks are hidden. `wreck a nice beach` has none. Ryan's nine-beat pair
  has five and is still a good holorime.

## Rules

- **Vowels carry the line.** This is the first rule. The second line's vowels
  follow the first line's in order, each one matching or coming close.
  Changing a vowel costs by how far it moved; losing or adding one costs a
  lot, because it changes the beat.
- **It reads like a real sentence.** Among lines that keep the vowels, the
  one that reads like a sentence wins, even over a closer sound match.
- **Consonants are cheap, and similar ones are cheapest.** They can be
  swapped, dropped or added. A swap inside the same family of sounds (K for
  T, SH for Z) costs least; see Consonant families. `blue` can become `you`,
  and `withstood` can lose its S and T.

  Both come from Ryan's own pairs. The vowels of the second one:

  ```
  the big blue dog withstood the abuse   AH IH UW AO IH UH AH AH UW
  duh dig you god is a good excuse       AH IH UW AA IH AH UH IH UW
  ```

- **Spanning words before landing pads.** Paths with more spanning words are
  explored first and score higher. A landing pad is the fallback, not the
  plan.
- **Connectors as few as possible.** Each connector costs `p_conn`, and a line
  may use at most one connector for every three content words. The line
  should be carried by real words. The exception is opening up a longer word:
  up to two connectors that come from splitting one word (`is a good` for
  `withstood`) still cost points but don't count toward the limit.
- **Almost never the same words.** Each kept word costs `p_keep`, and a line
  may keep at most one. A kept word survives only when it holds the meaning
  together better than any swap.
- **Tweak only when stuck, and as little as possible.** The original line is
  changed only after the search fails on it, only at a dead spot, at most
  `T_max` times, and each tweak must keep what the line says.

## Consonant families

Consonants are grouped by what they sound like to the ear.

| Family | Sounds | Twins (same mouth shape, voice off / on) |
| --- | --- | --- |
| **Knocks** (hard, stopped) | P T K B D G | P/B, T/D, K/G |
| **Hisses and buzzes** | S SH CH Z ZH JH | S/Z, SH/ZH, CH/JH |
| **Breaths** (soft air) | F TH V DH HH | F/V, TH/DH |
| **Hums** (through the nose) | M N NG | |
| **Glides** (flowing) | L R W Y | |

What a consonant swap costs, cheapest first. The prices are starting points,
to be tuned on Ryan's pairs:

| Swap | Price | Examples |
| --- | --- | --- |
| Twins | 0.1 | S for Z, T for D |
| Same family | 0.2 | K for T, SH for Z, M for N |
| Neighbors | 0.4 | see below |
| Drop or add one | 0.4 | the B and L of `blue` |
| Anything else | 0.8 | the same as dropping one and adding the other |

Neighbors are families the ear can slide between:

- Breaths and hisses: `mouth` to `house` (TH to S).
- Breaths and knocks: `the` to `duh` (DH to D).
- Hums and glides: `mush` to `lush` (M to L).
- Hums and knocks: `mad` to `bad` (M to B).
- CH and JH also sit next to the knocks, because they start with a T or a D.

This is for the holorime search. The site's fuzzy groups and its "sounds like"
scores are separate: they keep voiced and unvoiced sounds further apart, and
score SH and Z as distant.

## Score of a result

```
score = - W_sound * (total sound cost, after bends)
        + W_pair  * (sum of link(w1, w2) over the pairs)
        + W_line  * (average link of each content word to the final m)
        + W_sense * sense(second line)
        + W_span  * (spanning words, counting each by the words it covers)
        + W_end   * endScore(e)
        + W_freq  * (average zipf of the words)
        - p_seam  * seams
        - p_conn  * connectors
        - p_keep  * kept words
        - p_tweak * tweaks to the original
        - W_drift * meaning drift of the tweaked first line
```

`W_sense` is the largest of the meaning weights: `link` only says that words
belong to the same subject, and gives a scrambled line the same average as the
sentence it came from.

All weights are plain constants in one file, set by hand against lines Ryan
has rated, and pinned by golden tests. Nothing is learned automatically.

## Output

The top 10 results, each shown sound by sound under the original line, with
slants, bends, connectors and kept words marked. When the original was
tweaked, the tweaked line is shown above its holorime with the changed words
marked, and results that needed no tweak rank first.

## The collaborative result box

A result is a starting point, not a final answer. The box holds one pair of
lines, and the poet and the search work on it together: the search keeps the
sounds matching, the poet decides what is worth saying.

- **Start** from nothing (Explore invents both lines), from a word, or from a
  typed line (Rewrite).
- **Lock** any word or run of words, in either line. The search keeps what is
  locked and fills in around it.
- **Swap** a word: pick it and see the other words that fit the same sounds,
  best first, each with what it does to the score.
- **Type** over any word in either line. The box shows at once which sounds no
  longer match, and offers words for the other line that bring them back.
- **Grow** the pair at the start or the end, to make the match longer.
- **See** both lines sound by sound the whole time, with the beats, the seams,
  and every slant, bend and drop marked.
- **Rate** a pair by ear, and keep the good ones. Kept pairs stay in the
  browser, can be exported as text, and show the record: the longest one kept.

Ratings are for choosing the plain constants in the score by hand. Nothing is
learned from them automatically, and nothing typed leaves the browser.

## Tests

- In the result box, a locked word is never changed by a search, a swap or a
  grow, in either line.
- Every word offered as a swap keeps the pair's sounds within the allowed cost.
- Explore, started from `recognize` and `wreck a nice`, finds
  `recognize speech` / `wreck a nice beach`.
- The longest pair Ryan would perform is written down with its beats and
  seams, and a change to the search never makes it impossible to find.
- Two short holorimes set end to end score as the longer one, not as their sum.
- `recognize speech` gives back `wreck a nice beach` in its top 10.
- A real sentence beats its own scrambles: `wreck a nice beach` and
  `god is a good excuse` each score higher than the same words in any other
  order that isn't a sentence too.
- `the goal is a poet mushmouth` gives back lines Ryan rates as good as
  `that foal hisa slowed lush house`.
- 20 test lines, each with Ryan's best rewrite, run as golden tests.
- Every consonant is in exactly one family, and a swap inside a family always
  costs less than a swap outside it.
- Every one of Ryan's pairs is allowed by the rules. A pair of his that breaks
  one means the rule is wrong, not the pair.
- For `the goal is a poet mushmouth`, a spanning word for `is a` (such as
  `hisa`) is found in Step 1 and appears in the top results.
- A line with a stretch nothing can follow gets a tweak at that spot, not a
  failure, and the tweak keeps what the line says.
- A tweak that unlocks the sounds but changes what the first line means is
  refused, even when it is a dictionary synonym of the word.
- After a tweak to the first line, the second line around that spot still
  makes sense: massaging it raises its score or leaves it unchanged, never
  lower.
- A 10-syllable line finishes in under 2 seconds on a mid-range phone, in a
  Web Worker.

## What it needs

Near rhymes (ROADMAP Phase 1), words over a run of sounds (Phase 2), rap bends
(Phase 3) and meaning scores (Phase 4).

`sense` also needs two things this repo does not have yet: counts of which
words follow which, and the kinds each word can be (noun, verb, ...). The
source is still to be picked, needs an open license, and goes in
`THIRD-PARTY.md`.
