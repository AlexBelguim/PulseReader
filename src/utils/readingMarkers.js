// Reading markers: what a book can say about how it should be read.
// The format is documented in docs/reading-markers.md.
//
//   data-rsvp="title"   a block shown whole in RSVP, held long enough to read
//   data-rsvp="card"    a block shown whole in RSVP, until the reader moves on
//   data-rsvp="unit"    inline text shown in RSVP as one centred group
//   data-rsvp="skip"    not read in RSVP at all
//   data-rsvp="flow"    read word by word, even where a card would be automatic
//   data-rsvp-wait="2"  how much longer to stay on the words (or title) inside
//   class="pr-s"        one sentence (see SENTENCE_CLASS in useReaderSettings)
//
// Headings and lists are recognised without a marker, so an unmarked book
// still gets its chapter titles and lists shown properly.

const TITLE_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const CARD_TAGS = new Set(['ul', 'ol', 'dl', 'table', 'pre']);

// Past these an unmarked heading or list is more likely layout than content
// (whole chapters set in a table, a "heading" that is really a paragraph), and
// one long card would hide most of a chapter behind a single button.
const MAX_AUTO_TITLE_CHARS = 200;
const MAX_AUTO_CARD_CHARS = 1500;

const MIN_WAIT = 0.25;
const MAX_WAIT = 10;

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

/**
 * How RSVP treats an element as a whole: 'title', 'card', 'skip', or null to
 * read the words inside it one by one.
 *
 * @param {Element} el
 * @returns {'title' | 'card' | 'skip' | null}
 */
export function blockKind(el) {
    const marker = el.getAttribute?.('data-rsvp');
    if (marker === 'title' || marker === 'card' || marker === 'skip') return marker;
    if (marker === 'flow' || marker === 'unit') return null;
    const tag = el.tagName?.toLowerCase();
    const limit = TITLE_TAGS.has(tag) ? MAX_AUTO_TITLE_CHARS : CARD_TAGS.has(tag) ? MAX_AUTO_CARD_CHARS : 0;
    if (!limit) return null;
    const length = clean(el.textContent).length;
    if (!length || length > limit) return null;
    return TITLE_TAGS.has(tag) ? 'title' : 'card';
}

const LINE_TAGS = 'li, tr, p, dt, dd, div, h1, h2, h3, h4, h5, h6';

/**
 * The lines of a card: one per list item, table row or paragraph inside it, or
 * the element's own text when it has none of those.
 *
 * @param {Element} el
 * @returns {string[]}
 */
export function cardLines(el) {
    if (el.tagName?.toLowerCase() === 'pre') {
        return (el.textContent || '').split('\n').map((line) => line.trimEnd()).filter((line) => line.trim());
    }
    // A <br> ends a line too: a letter set as one paragraph with breaks.
    const lines = (node) => {
        const copy = node.cloneNode(true);
        copy.querySelectorAll('br').forEach((br) => br.replaceWith(node.ownerDocument.createTextNode('\n')));
        return (copy.textContent || '').split('\n').map(clean).filter(Boolean);
    };
    // Innermost only: a <div> wrapping three <p>s is three lines, not four.
    const rows = [...el.querySelectorAll(LINE_TAGS)].filter((row) => !row.querySelector(LINE_TAGS));
    if (!rows.length) return lines(el);
    return rows.flatMap((row) => (row.tagName?.toLowerCase() === 'tr'
        ? [[...row.children].map((cell) => clean(cell.textContent)).filter(Boolean).join('  ·  ')].filter(Boolean)
        : lines(row)));
}

/**
 * The wait multiplier in force at an element: the nearest data-rsvp-wait at or
 * above it, or 1.
 *
 * @param {Element | null} el
 * @returns {number}
 */
export function waitOf(el) {
    const value = parseFloat(el?.closest?.('[data-rsvp-wait]')?.getAttribute('data-rsvp-wait'));
    if (!Number.isFinite(value) || value <= 0) return 1;
    return Math.min(MAX_WAIT, Math.max(MIN_WAIT, value));
}

/**
 * How long to stay on a unit that names no wait of its own. A unit is several
 * words read as one ("You-Know-Who"), so it gets more than one word's time, but
 * less than reading its parts separately would take.
 *
 * @param {string} text
 * @returns {number}
 */
export function unitWait(text) {
    const parts = clean(text).split(/[\s\-–—]+/).filter(Boolean).length;
    return 1 + 0.35 * Math.max(0, parts - 1);
}

/**
 * A font size that lets `chars` monospace characters fit across the screen, or
 * null when the normal size already does. RSVP used to clip whatever was too
 * wide, so a long word lost both ends on a phone.
 *
 * @param {number} chars characters that must fit on one line
 * @returns {string | null} a CSS font-size
 */
export function fitFontSize(chars) {
    // The RSVP face is monospace: 0.6em a character, plus its letter-spacing.
    const CHAR_EM = 0.62;
    if (chars <= 9) return null;
    return `min(var(--rsvp-size), ${(92 / (chars * CHAR_EM)).toFixed(2)}vw)`;
}
