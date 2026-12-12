import { displayWord, isTitle } from './tokenize.js';

export const TITLE_HOLD_MS = 1200;

export const DEFAULT_RSVP_MULTIPLIERS = Object.freeze({
    sentenceEndMultiplier: 2.5,
    clauseMultiplier: 1.5,
    dashMultiplier: 1.3,
    nameMultiplier: 1.0,
    longWordMultiplier: 1.05,
    titleMultiplier: 2.5,
});

export const RSVP_MULTIPLIER_BOUNDS = Object.freeze({
    sentenceEndMultiplier: [1, 5],
    clauseMultiplier: [1, 4],
    dashMultiplier: [1, 3],
    nameMultiplier: [1, 3],
    longWordMultiplier: [1, 1.5],
    titleMultiplier: [1, 6],
});

/**
 * Clamp and validate RSVP delay multipliers against allowed bounds, falling
 * back to `base` for missing or non-numeric entries.
 *
 * @param {object} raw
 * @param {object} [base=DEFAULT_RSVP_MULTIPLIERS]
 * @returns {object}
 */
export function sanitizeRsvpMultipliers(raw, base = DEFAULT_RSVP_MULTIPLIERS) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const [key, [min, max]] of Object.entries(RSVP_MULTIPLIER_BOUNDS)) {
        const val = Number(src[key]);
        if (Number.isFinite(val)) {
            out[key] = Math.round(Math.min(max, Math.max(min, val)) * 100) / 100;
        } else {
            out[key] = base[key] ?? DEFAULT_RSVP_MULTIPLIERS[key];
        }
    }
    return out;
}

const TRAILING_CLOSERS_RE = /["”'’)\]}]+$/;
const LEADING_OPENERS_RE = /^["""''([{\u2018\u201c]+/;
const SENTENCE_END_CHARS = ['.', '!', '?', '…'];
const CLAUSE_END_CHARS = [',', ';', ':', '—', '–', '-'];

/**
 * Strip trailing closing quotes/brackets so punctuation inside dialogue
 * (`"Stop!"`, `“Hello.”`, `"Wait,"`) receives its pause multiplier.
 *
 * @param {string} word
 * @returns {string}
 */
export function stripTrailingClosers(word) {
    return typeof word === 'string' ? word.replace(TRAILING_CLOSERS_RE, '') : '';
}

/**
 * Whether `word` ends a sentence (ignoring trailing quotes/brackets and titles like "Mr.").
 *
 * @param {string} word
 * @returns {boolean}
 */
export function endsSentence(word) {
    const core = stripTrailingClosers(word);
    if (!core) return false;
    return SENTENCE_END_CHARS.includes(core.slice(-1)) && !isTitle(core);
}

/**
 * Whether `word` ends a clause rather than a sentence.
 *
 * @param {string} word
 * @returns {boolean}
 */
export function endsClause(word) {
    const core = stripTrailingClosers(word);
    if (!core || endsSentence(word)) return false;
    return CLAUSE_END_CHARS.includes(core.slice(-1));
}

function isCapitalizedWord(word) {
    const cleanWord = String(word).replace(LEADING_OPENERS_RE, '');
    if (!cleanWord) return false;
    const first = cleanWord[0];
    return first === first.toUpperCase() && first !== first.toLowerCase();
}

/**
 * Pure per-word display duration (ms) applying WPM, punctuation, dash, proper-noun,
 * length, and per-marker wait multipliers.
 *
 * @param {string} word
 * @param {{ unit?: boolean, wait?: number } | null | undefined} meta
 * @param {boolean} prevEndedSentence
 * @param {object} timing
 * @returns {number}
 */
export function computeWordDelay(word, meta, prevEndedSentence, timing) {
    const wpm = Math.max(1, Number(timing?.wpm) || 300);
    const base = Math.round(60000 / wpm);
    if (!word) return Math.max(16, base);

    const {
        sentenceEndMultiplier = 1,
        clauseMultiplier = 1,
        dashMultiplier = 1,
        nameMultiplier = 1,
        longWordMultiplier = 1,
    } = timing || {};

    const unit = Boolean(meta?.unit);
    let multiplier = 1;

    if (sentenceEndMultiplier > 1 && endsSentence(word)) {
        multiplier *= sentenceEndMultiplier;
    } else if (clauseMultiplier > 1 && endsClause(word)) {
        multiplier *= clauseMultiplier;
    }

    if (!unit && dashMultiplier > 1 && (word.includes('-') || word.includes('—') || word.includes('–'))) {
        multiplier *= dashMultiplier;
    }

    if (nameMultiplier > 1 && !prevEndedSentence && isCapitalizedWord(word)) {
        multiplier *= nameMultiplier;
    }

    const shownLength = displayWord(word).length;
    if (!unit && longWordMultiplier > 1 && shownLength > 6) {
        multiplier *= (1 + (shownLength - 6) * (longWordMultiplier - 1));
    }

    return Math.max(16, Math.round(base * multiplier * (meta?.wait || 1)));
}

/**
 * Hold duration (ms) for a title card / chapter heading stop.
 *
 * @param {{ lines?: string[], wait?: number } | null | undefined} stop
 * @param {number} wpm
 * @param {number} titleMultiplier
 * @returns {number}
 */
export function computeTitleHoldMs(stop, wpm, titleMultiplier) {
    const base = Math.round(60000 / Math.max(1, Number(wpm) || 300));
    const wordCount = (stop?.lines || []).join(' ').split(/\s+/).filter(Boolean).length;
    return Math.round(TITLE_HOLD_MS + wordCount * base * (Number(titleMultiplier) || 1) * (stop?.wait || 1));
}

/**
 * Suffix table of remaining display duration (ms) from each word index `i` to the end
 * of the section, factoring in every active multiplier and upcoming title holds.
 * Index `words.length - 1` maps to 0.
 *
 * @param {string[]} words
 * @param {Array<{ unit?: boolean, wait?: number }>} wordMeta
 * @param {Array<{ wordIndex: number, kind?: string, lines?: string[], wait?: number }>} imageStops
 * @param {object} timing
 * @returns {number[]}
 */
export function buildRemainingMs(words, wordMeta = [], imageStops = [], timing = {}) {
    const n = Array.isArray(words) ? words.length : 0;
    if (n === 0) return [];

    const wordDelays = new Array(n);
    let prevEnded = true;
    for (let i = 0; i < n; i++) {
        const w = words[i];
        wordDelays[i] = computeWordDelay(w, wordMeta?.[i], prevEnded, timing);
        prevEnded = endsSentence(w);
    }

    const stopHoldByIndex = new Map();
    const wpm = timing?.wpm || 300;
    const titleMultiplier = timing?.titleMultiplier || 1;
    for (const stop of imageStops || []) {
        if (!stop || stop.kind !== 'title') continue;
        const idx = stop.wordIndex;
        if (typeof idx !== 'number' || idx <= 0 || idx >= n) continue;
        const hold = computeTitleHoldMs(stop, wpm, titleMultiplier);
        stopHoldByIndex.set(idx, (stopHoldByIndex.get(idx) || 0) + hold);
    }

    const remainingMs = new Array(n);
    remainingMs[n - 1] = 0;
    for (let i = n - 2; i >= 0; i--) {
        const nextIdx = i + 1;
        remainingMs[i] = remainingMs[nextIdx] + wordDelays[nextIdx] + (stopHoldByIndex.get(nextIdx) || 0);
    }
    return remainingMs;
}
