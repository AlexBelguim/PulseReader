# Reading markers

An EPUB is HTML. A book can therefore carry a few small hints about how it
should be read, and PulseReader follows them: a chapter title is held on screen
long enough to read, a letter is shown whole instead of one word at a time, a
phrase like "You-Know-Who" appears as one group, and on a narrow screen each
sentence starts on its own line.

The markers are ordinary attributes and one class. Other readers ignore them, so
a marked book stays a normal EPUB.

Marking never changes what the book says. It only adds attributes and `<span>`
wrappers around text that is already there.

## The markers

| Marker | Goes on | What PulseReader does |
| --- | --- | --- |
| `data-rsvp="title"` | a block | RSVP shows the whole block at once and moves on by itself once there has been time to read it. |
| `data-rsvp="card"` | a block | RSVP shows the whole block as plain text and waits for **Next**, the way it waits at a picture. |
| `data-rsvp="unit"` | an inline `<span>` | RSVP shows the text inside as one centred group, with no red focus letter. |
| `data-rsvp="skip"` | a block or inline element | RSVP does not read it at all. The normal page still shows it. |
| `data-rsvp="flow"` | a block | RSVP reads it word by word, even where a card or title would be automatic. |
| `data-rsvp-wait="2"` | any element | RSVP stays that many times longer on every word inside (0.25 to 10). On a title it stretches the hold. On a unit it replaces the automatic wait. |
| `class="pr-s"` | an inline `<span>` | One sentence. The reading page can put each on its own line (Settings, **Sentence per Line**: automatic on narrow screens and large fonts). |

### What needs no marker

- **Headings** (`h1` to `h6`, up to 200 characters) are titles.
- **Lists, tables and `<pre>`** (`ul`, `ol`, `dl`, `table`, `pre`, up to 1500
  characters) are cards. Longer ones are read word by word, because a whole
  chapter set in a table should not hide behind one button. Mark a long one
  `card` if it really is one, or a short one `flow` if it reads as prose.
- **Pictures** stop RSVP as they always did.
- **"Mr. Dursley"**: a title and the name after it are already shown together.

### How each one looks

- A **title** is centred, one line per line of the heading. It stays for about a
  second plus the reading time of its words (RSVP settings, **Titles**), then
  reading carries on. Skipped onto by hand, it waits like a card.
- A **card** shows its lines: one per list item, table row, paragraph or `<br>`
  inside it. It scrolls if it is long. On a phone held sideways there is little
  room, and since reading is paused the phone can be turned upright for it.
- A **unit** is centred as a whole. Without a `data-rsvp-wait` of its own it
  stays 35% longer for every extra part ("You-Know-Who" has three parts: 1.7
  times a word).
- **Sentence per line** only changes where lines start. Nothing is added to the
  text and no line is longer or shorter than the sentence itself.

## Examples

```html
<!-- a chapter heading that is not an <h1> -->
<p class="chapter-title" data-rsvp="title">The Boy Who Lived</p>

<!-- a scene break: shown briefly, as a pause -->
<p class="break" data-rsvp="title" data-rsvp-wait="0.25">* * *</p>

<!-- a letter, shown whole -->
<div class="letter" data-rsvp="card">
  <p>Dear Mr. Potter,</p>
  <p>We are pleased to inform you that you have been accepted.</p>
  <p>Yours sincerely,<br/>Minerva McGonagall</p>
</div>

<!-- a name that reads as one thing -->
<p><span class="pr-s">Nobody spoke of
  <span data-rsvp="unit">You-Know-Who.</span></span>
  <span class="pr-s">Not in that house.</span></p>

<!-- a page number left in the text by a conversion -->
<span class="pagenum" data-rsvp="skip">212</span>

<!-- a spell, shouted: stay on it twice as long -->
<em data-rsvp-wait="2">Expecto Patronum!</em>
```

## Rules

1. **The text stays the same.** Add attributes and `<span>`s. Never add, remove
   or reorder words, and never move text from one element to another.
2. **A unit holds whole words**, with whatever is stuck to them: the opening
   quote, the `’s`, the comma or full stop after. RSVP would otherwise show
   `’s` as a word by itself. Write `<span data-rsvp="unit">You-Know-Who’s</span>`,
   not `<span data-rsvp="unit">You-Know-Who</span>’s`.
3. **A unit is short**: a name, an epithet, a spell, a number with its unit. More
   than four or five words is a sentence, and a sentence is better read as words.
4. **A sentence span holds exactly one sentence**, and the spaces between
   sentences stay outside the spans. Speech and its tag are one sentence:
   `“What?” said Harry.`
5. **Sentence spans go in every paragraph or in none.** A paragraph of one
   sentence still gets its span, so the spacing is even.
6. **A card is something the eye takes in as a whole**: a letter, a note, a sign,
   a list, a short table, a poem, a newspaper headline. Not a long passage, and
   not a paragraph that merely happens to be in italics.
7. **Do not nest** a card or title inside another. Units and sentence spans may
   sit inside anything.

## The tool

`tools/mark_book.mjs` does the mechanical part for any EPUB:

```bash
# see what it would do, with 20 sample paragraphs to judge the sentence breaks
node tools/mark_book.mjs book.epub --dry-run --samples 20

# mark the book where it is
node tools/mark_book.mjs book.epub --in-place --config markers.json

# or write a copy
node tools/mark_book.mjs book.epub --out marked.epub --config markers.json
```

Without a config it wraps the sentences of every `<p>`. A config adds the parts
that depend on the book:

```json
{
  "units": [
    "You-Know-Who",
    { "text": "He-Who-Must-Not-Be-Named", "wait": 2 }
  ],
  "mark": [
    { "select": "p.break", "rsvp": "title", "wait": 0.25 },
    { "select": "div.letter", "rsvp": "card" },
    { "select": "span.pagenum", "rsvp": "skip" }
  ],
  "sentences": ["p", "div.para"]
}
```

- `units`: phrases to wrap as units, matched as whole words with the case
  written. The punctuation and `’s` stuck to a phrase go inside the unit.
- `mark`: puts `data-rsvp` (and `data-rsvp-wait`) on the elements a selector
  picks. A selector is a tag, a class, or both: `p`, `.note`, `p.note`.
- `sentences`: which elements are paragraphs, for books that do not use `<p>`.
  The default is `["p"]`.

It only rewrites the paragraphs it marks, leaves alone anything already marked
(so it can be run again after a book is updated), and leaves a paragraph as it
was when it cannot split it without changing how it reads.

Sentences are found by rule: a full stop, question mark or exclamation mark,
any closing quotes, a space, then a capital, a number or an opening quote.
Titles and initials ("Mr.", "J. K.") end nothing, and neither does speech
followed by "said Harry" or "Harry asked". A sentence that ends inside `<em>`
closes the `<em>` and opens it again; one inside a link is left whole.

## Marking a new book: instructions for an agent

1. **Look at how the book is built.** Unzip it, read two or three chapters of
   its XHTML and note: what element holds a paragraph, how chapter titles are
   written (an `h1`, or a styled `p`?), how scene breaks are written, and what
   classes the publisher used for letters, notes, verse, signs and the like.
2. **Dry run**: `node tools/mark_book.mjs book.epub --dry-run --samples 30`.
   Read the samples. If sentences break in wrong places because of something
   particular to this book, fix the cause (often paragraphs in an element other
   than `<p>`: name it under `sentences`).
3. **Write `markers.json`** for the book:
   - `mark` rules for what the book's own classes make findable: chapter titles
     that are not headings (`title`), scene breaks (`title` with a wait of
     `0.25`), letters, notes, signs and verse (`card`), page numbers and
     footnote marks (`skip`).
   - `units` for the phrases that read as one thing in this book: hyphenated
     epithets ("You-Know-Who"), invented compound names, spells. Search the text
     to see how often each occurs and how it is written. Leave ordinary names
     and titles out: "Mr. Dursley" is already handled, and a unit for every name
     makes the rhythm worse, not better.
4. **Mark by hand what a rule cannot find**: a letter set as plain paragraphs
   needs a `<div data-rsvp="card">` around it, written into the XHTML. Follow
   the rules above. If it is unclear whether something is a card, leave it.
5. **Run the tool**, then check: the EPUB still opens, every changed XHTML file
   is still well-formed XML, and the text of each chapter is unchanged apart
   from whitespace.
6. **Keep `markers.json`** beside the book's sources, so the same marking can be
   repeated when the book is updated.

Replacing a book's file on the server is enough: each device fetches the new
file at its next sync. A reading position saved before the marking still
opens on the right paragraph.
