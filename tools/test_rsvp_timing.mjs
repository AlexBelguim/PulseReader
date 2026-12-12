import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildRemainingMs,
    computeTitleHoldMs,
    computeWordDelay,
    DEFAULT_RSVP_MULTIPLIERS,
    endsClause,
    endsSentence,
    sanitizeRsvpMultipliers,
} from '../src/utils/rsvpTiming.js';

const baselineTiming = {
    wpm: 300, // 200ms per word
    sentenceEndMultiplier: 1.0,
    clauseMultiplier: 1.0,
    dashMultiplier: 1.0,
    nameMultiplier: 1.0,
    longWordMultiplier: 1.0,
    titleMultiplier: 1.0,
};

test('punctuation detection handles closing quotes, brackets, titles, and clauses', () => {
    assert.equal(endsSentence('done.'), true);
    assert.equal(endsSentence('"Stop!"'), true);
    assert.equal(endsSentence('“Hello.”'), true);
    assert.equal(endsSentence('(really?)'), true);
    assert.equal(endsSentence('Wait…'), true);
    assert.equal(endsSentence('Mr.'), false);
    assert.equal(endsSentence('"Mr.'), false);

    assert.equal(endsClause('wait,'), true);
    assert.equal(endsClause('"Wait,"'), true);
    assert.equal(endsClause('done.'), false);
    assert.equal(endsClause('word'), false);
});

test('computeWordDelay applies each multiplier without side effects', () => {
    assert.equal(computeWordDelay('hello', null, true, baselineTiming), 200);

    // Sentence end + quoted sentence end
    const withSent = { ...baselineTiming, sentenceEndMultiplier: 2.5 };
    assert.equal(computeWordDelay('"Stop!"', null, false, withSent), 500);

    // Clause pause
    const withClause = { ...baselineTiming, clauseMultiplier: 1.5 };
    assert.equal(computeWordDelay('"Wait,"', null, false, withClause), 300);

    // Compound dash pause
    const withDash = { ...baselineTiming, dashMultiplier: 1.5 };
    assert.equal(computeWordDelay('well-known', null, true, withDash), 300);

    // Proper noun vs start-of-sentence capitalization
    const withName = { ...baselineTiming, nameMultiplier: 2.0 };
    assert.equal(computeWordDelay('Alice', null, false, withName), 400);
    assert.equal(computeWordDelay('Alice', null, true, withName), 200);

    // Long word length scaling (>6 chars)
    const withLong = { ...baselineTiming, longWordMultiplier: 1.25 };
    // 10 chars -> 4 chars over 6 -> 1 + 4 * 0.25 = 2.0x -> 400ms
    assert.equal(computeWordDelay('unbelievable'.slice(0, 10), null, false, withLong), 400);

    // Per-marker wait multiplier
    assert.equal(computeWordDelay('pause', { wait: 2 }, true, baselineTiming), 400);
});

test('buildRemainingMs responds to all delay multipliers and title holds', () => {
    const words = [
        'Start',
        'Alice',      // mid-sentence capitalized -> nameMultiplier
        'walked,',    // clause -> clauseMultiplier
        'slow-paced', // dash -> dashMultiplier
        'extraordinary', // >6 chars -> longWordMultiplier
        '"away!"',    // quoted sentence end -> sentenceEndMultiplier
    ];
    const stops = [
        { wordIndex: 4, kind: 'title', lines: ['Chapter', 'One'], wait: 1 },
    ];

    const base = buildRemainingMs(words, [], stops, baselineTiming);
    assert.equal(base[words.length - 1], 0);

    const changedChecks = [
        { key: 'sentenceEndMultiplier', value: 3.0 },
        { key: 'clauseMultiplier', value: 2.5 },
        { key: 'dashMultiplier', value: 2.0 },
        { key: 'nameMultiplier', value: 2.0 },
        { key: 'longWordMultiplier', value: 1.2 },
        { key: 'titleMultiplier', value: 3.5 },
    ];

    for (const { key, value } of changedChecks) {
        const next = buildRemainingMs(words, [], stops, { ...baselineTiming, [key]: value });
        assert.ok(
            next[0] > base[0],
            `Expected remaining time at index 0 to increase when ${key}=${value} (${next[0]} vs ${base[0]})`
        );
    }

    assert.equal(computeTitleHoldMs({ lines: ['Chapter One'], wait: 1 }, 300, 2.5), 1200 + 2 * 200 * 2.5);
});

test('sanitizeRsvpMultipliers validates, clamps bounds, and falls back to base/defaults', () => {
    assert.deepEqual(sanitizeRsvpMultipliers(null), DEFAULT_RSVP_MULTIPLIERS);

    const sanitized = sanitizeRsvpMultipliers({
        sentenceEndMultiplier: 9.9,   // max 5
        clauseMultiplier: 0.2,        // min 1
        dashMultiplier: 1.8,
        nameMultiplier: 'not-a-num',  // fallback
        longWordMultiplier: 1.12,
        titleMultiplier: 10,          // max 6
    });

    assert.deepEqual(sanitized, {
        sentenceEndMultiplier: 5,
        clauseMultiplier: 1,
        dashMultiplier: 1.8,
        nameMultiplier: DEFAULT_RSVP_MULTIPLIERS.nameMultiplier,
        longWordMultiplier: 1.12,
        titleMultiplier: 6,
    });
});
