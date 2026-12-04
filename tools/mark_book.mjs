#!/usr/bin/env node
// Add reading markers to an EPUB. The format is in docs/reading-markers.md.
//
//   node tools/mark_book.mjs book.epub --in-place
//   node tools/mark_book.mjs book.epub --out marked.epub --config markers.json
//   node tools/mark_book.mjs book.epub --dry-run --samples 20
//
// What it does, in this order:
//   1. "mark" rules from the config put data-rsvp on the elements they select
//   2. every paragraph gets its sentences wrapped in <span class="pr-s">
//   3. "units" from the config are wrapped in <span data-rsvp="unit">
//
// Only the paragraphs it changes are rewritten; the rest of each file stays
// byte for byte what it was. Running it twice changes nothing the second time.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The same class the reader styles: SENTENCE_CLASS in src/hooks/useReaderSettings.js.
export const SENTENCE_CLASS = 'pr-s';

const VOID_TAGS = new Set(['br', 'img', 'hr', 'wbr', 'input', 'image']);
// Inline elements that can be closed at the end of one sentence and opened
// again at the start of the next without changing what the book says.
const REOPENABLE = new Set(['em', 'i', 'b', 'strong', 'span', 'u', 'small', 'big', 's', 'sub', 'sup', 'font', 'cite', 'tt', 'code', 'mark', 'ins', 'del']);
const BLOCK_TAGS = 'p|div|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|dl|dt|dd|h[1-6]|blockquote|section|article|aside|header|footer|nav|figure|figcaption|pre|hr|form';

const ABBREVIATION = /^(?:Mrs?|Ms|Mx|Dr|Prof|St|Mt|Sr|Jr|Capt|Col|Gen|Lt|Sgt|Maj|Rev|Hon|Mme|Mlle|vs|etc|Vol|pp?|ca|cf|approx|Fig|Inc|Ltd|Co)\.$/;
const INITIALS = /^(?:\p{L}\.)+$/u; // J.  e.g.  U.S.  a.m.
const CLOSER = String.raw`(?:[”’"'»)\]]|&(?:rdquo|rsquo|quot|apos|#8221|#8217|#x201[dD]|#x2019);)`;
// The end of a sentence: its punctuation, any closing quotes, then a space.
const SENTENCE_END = new RegExp(String.raw`((?:[.!?]|…)+)(${CLOSER}*)(\s+)`, 'gu');
// What a new sentence starts with: a capital, a number, or an opening quote.
const SENTENCE_START = /^(?:[\p{Lu}\p{N}“‘"'([]|&(?:ldquo|lsquo|quot|apos|#8220|#8216|#x201[cC]|#x2018);)/u;
const SPEECH = 'said|asked|replied|answered|whispered|shouted|yelled|cried|called|muttered|murmured|snapped|growled|hissed|demanded|added|continued|began|repeated|exclaimed|screamed|roared|bellowed|groaned|moaned|sighed|gasped|breathed|laughed|chuckled|sneered|drawled|snarled|barked|squeaked|shrieked|wailed|sobbed|stammered|spluttered|grumbled|grunted|inquired|enquired|interrupted|insisted|suggested|agreed|warned|urged|pleaded|begged|protested|retorted|remarked|commented|announced|declared|explained|admitted|corrected|wondered|echoed|panted|croaked|rasped|squealed|thundered|boomed|blurted|huffed|scoffed|teased|giggled|snorted|spat|mumbled|stuttered|hummed|mused|noted|stated|offered|quipped|chirped|cheered|greeted|finished|concluded';
// “What?” Harry asked.  -- the question mark ends the speech, not the sentence.
// The same goes for “Fine.” the old witch said: a speech verb within a few
// words of the closing quote makes what follows the rest of that sentence.
const SPEECH_TAG = new RegExp(String.raw`^(?:(?:(?:Mrs?|Ms|Dr|Prof)\.|[\p{L}\p{N}’'-]+)\s+){1,4}?(?:${SPEECH})\b`, 'u');
const CLOSING_QUOTE = /[”"]|&(?:rdquo|quot|#8221|#x201[dD]);/;

const TOKEN = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>/g;

function tokenize(markup) {
    const tokens = [];
    let last = 0;
    for (const m of markup.matchAll(TOKEN)) {
        if (m.index > last) tokens.push({ type: 'text', raw: markup.slice(last, m.index) });
        const raw = m[0];
        if (raw.startsWith('<!--')) {
            tokens.push({ type: 'other', raw });
        } else {
            const name = /^<\/?([a-zA-Z][\w:-]*)/.exec(raw)[1].toLowerCase();
            const close = raw.startsWith('</');
            const empty = !close && (raw.endsWith('/>') || VOID_TAGS.has(name));
            tokens.push({ type: close ? 'close' : empty ? 'empty' : 'open', raw, name });
        }
        last = m.index + raw.length;
    }
    if (last < markup.length) tokens.push({ type: 'text', raw: markup.slice(last) });
    return tokens;
}

/** Where the sentences of a paragraph's plain text end. */
function sentenceEnds(plain) {
    const ends = [];
    for (const m of plain.matchAll(SENTENCE_END)) {
        const [, core, closers, space] = m;
        const end = m.index + core.length + closers.length;
        const after = plain.slice(end + space.length);
        if (!after || !SENTENCE_START.test(after)) continue;
        // "Well… I suppose so." is one sentence: an ellipsis alone ends nothing.
        if (/^…+$/.test(core) && !closers) continue;
        if (core === '.') {
            const word = plain.slice(0, m.index + 1).split(/\s/).pop().replace(/^[^\p{L}\p{N}]+/u, '');
            if (ABBREVIATION.test(word) || INITIALS.test(word)) continue;
            // "No. 4" is a number; "No." before anything else is an answer.
            if (/^Nos?\.$/.test(word) && /^\p{N}/u.test(after)) continue;
        }
        if (CLOSING_QUOTE.test(closers) && SPEECH_TAG.test(after)) continue;
        ends.push({ end, space });
    }
    return ends;
}

const canReopen = (stack) => stack.every((t) => REOPENABLE.has(t.name) && !/\s(?:id|data-rsvp)\s*=/.test(t.raw));

/**
 * Wrap each sentence of a paragraph's inner markup in a sentence span.
 *
 * A sentence that ends inside <em> closes the <em> and opens it again in the
 * next sentence. It is left whole where that is not safe (inside a link).
 *
 * @param {string} inner the paragraph's inner markup
 * @returns {{ html: string, sentences: number } | null} null to leave it alone
 */
export function wrapSentences(inner) {
    if (inner.includes(`class="${SENTENCE_CLASS}"`)) return null;
    const tokens = tokenize(inner);
    const plain = tokens.filter((t) => t.type === 'text').map((t) => t.raw).join('');
    if (!/[\p{L}\p{N}]/u.test(plain)) return null;

    const ends = sentenceEnds(plain);
    const sentences = [];
    const joins = [];
    const stack = [];
    let current = '';
    let at = 0; // index into plain
    let next = 0; // index into ends
    let pending = null; // a sentence end reached, cut not made yet
    let skipTo = 0; // plain index up to which whitespace was moved between sentences

    const cut = () => {
        const here = pending;
        pending = null;
        if (!canReopen(stack)) return;
        sentences.push(current + stack.map((t) => `</${t.name}>`).reverse().join(''));
        joins.push(here.space);
        current = stack.map((t) => t.raw).join('');
        skipTo = here.end + here.space.length;
    };

    for (const token of tokens) {
        if (token.type === 'close') {
            // A closing tag right after the full stop belongs to that sentence.
            current += token.raw;
            const i = stack.map((t) => t.name).lastIndexOf(token.name);
            if (i >= 0) stack.splice(i, 1);
            continue;
        }
        if (pending) cut();
        if (token.type === 'open') {
            stack.push(token);
            current += token.raw;
        } else if (token.type !== 'text') {
            current += token.raw;
        } else {
            const start = at;
            const stop = at + token.raw.length;
            while (at < stop) {
                if (pending) cut();
                if (at < skipTo) {
                    at = Math.min(skipTo, stop);
                    continue;
                }
                const upTo = next < ends.length && ends[next].end <= stop ? ends[next].end : stop;
                current += token.raw.slice(at - start, upTo - start);
                at = upTo;
                if (next < ends.length && ends[next].end === upTo) pending = ends[next++];
            }
        }
    }
    sentences.push(current);
    const html = sentences.map((s, i) => `<span class="${SENTENCE_CLASS}">${s}</span>${i < joins.length ? joins[i] : ''}`).join('');
    return { html, sentences: sentences.length };
}

/** What the reader sees of some markup: its text, whitespace collapsed. */
export function plainText(markup) {
    return markup.replace(TOKEN, '').replace(/\s+/g, ' ').trim();
}

function balanced(markup) {
    const stack = [];
    for (const token of tokenize(markup)) {
        if (token.type === 'open') stack.push(token.name);
        else if (token.type === 'close' && stack.pop() !== token.name) return false;
    }
    return stack.length === 0;
}

function parseSelector(selector) {
    const [tag, ...classes] = String(selector).trim().split('.');
    return { tag: tag.toLowerCase(), classes };
}

function matches(selector, name, attrs) {
    if (selector.tag && selector.tag !== '*' && selector.tag !== name) return false;
    if (!selector.classes.length) return true;
    const own = (/\sclass\s*=\s*"([^"]*)"/.exec(attrs) || /\sclass\s*=\s*'([^']*)'/.exec(attrs) || [null, ''])[1].split(/\s+/);
    return selector.classes.every((c) => own.includes(c));
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function unitPattern(units) {
    if (!units.length) return null;
    // Whatever is stuck to the phrase is read with it: an opening quote, the
    // possessive, the comma after. RSVP would otherwise show "'s" by itself.
    const edge = String.raw`(?:[^\s\p{L}\p{N}&<>]|&#?\w+;)*`;
    const possessive = String.raw`(?:(?:[’']|&rsquo;|&#8217;|&apos;)s)?`;
    const phrases = units.map((u) => `(${escapeRegExp(u.text).replace(/\s+/g, String.raw`\s+`).replace(/['’]/g, "['’]")})`);
    return new RegExp(String.raw`(?<=^|\s)${edge}(?:${phrases.join('|')})${possessive}${edge}(?=\s|$)`, 'gu');
}

function wrapUnits(markup, units, pattern, stats) {
    let inUnit = 0;
    const open = [];
    return tokenize(markup).map((token) => {
        if (token.type === 'open') {
            const isUnit = /\sdata-rsvp\s*=\s*["']unit["']/.test(token.raw);
            open.push({ name: token.name, isUnit });
            if (isUnit) inUnit += 1;
            return token.raw;
        }
        if (token.type === 'close') {
            const i = open.map((t) => t.name).lastIndexOf(token.name);
            if (i >= 0 && open.splice(i, 1)[0].isUnit) inUnit -= 1;
            return token.raw;
        }
        if (token.type !== 'text' || inUnit || open.some((t) => t.name === 'script' || t.name === 'style')) return token.raw;
        return token.raw.replace(pattern, (match, ...groups) => {
            const unit = units[groups.findIndex((g, i) => i < units.length && g !== undefined)];
            stats.units += 1;
            const wait = unit?.wait ? ` data-rsvp-wait="${unit.wait}"` : '';
            return `<span data-rsvp="unit"${wait}>${match}</span>`;
        });
    }).join('');
}

/**
 * Add the markers to one XHTML document.
 *
 * @param {string} xhtml
 * @param {{ units?: Array<string | { text: string, wait?: number }>, mark?: Array<{ select: string, rsvp: string, wait?: number }>, sentences?: string[] }} [config]
 * @returns {{ text: string, stats: { paragraphs: number, sentences: number, units: number, marked: number, left: number }, samples: string[] }}
 */
export function markDocument(xhtml, config = {}) {
    const stats = { paragraphs: 0, sentences: 0, units: 0, marked: 0, left: 0 };
    const samples = [];
    const bodyAt = xhtml.search(/<body\b/i);
    if (bodyAt < 0) return { text: xhtml, stats, samples };
    const head = xhtml.slice(0, bodyAt);
    let body = xhtml.slice(bodyAt);

    // 1. data-rsvp on the elements the config selects
    const rules = (config.mark || []).map((rule) => ({ ...rule, selector: parseSelector(rule.select) }));
    if (rules.length) {
        body = body.replace(/<([a-zA-Z][\w:-]*)\b([^>]*?)(\/?)>/g, (tag, name, attrs, slash) => {
            if (/\sdata-rsvp\s*=/.test(attrs)) return tag;
            const rule = rules.find((r) => matches(r.selector, name.toLowerCase(), attrs));
            if (!rule) return tag;
            stats.marked += 1;
            const wait = rule.wait ? ` data-rsvp-wait="${rule.wait}"` : '';
            return `<${name}${attrs.replace(/\s+$/, '')} data-rsvp="${rule.rsvp}"${wait}${slash ? ' /' : ''}>`;
        });
    }

    // 2. sentences, in every paragraph that holds text and no other block
    const targets = (config.sentences || ['p']).map(parseSelector);
    const names = [...new Set(targets.map((t) => t.tag))].map(escapeRegExp).join('|');
    const leaf = new RegExp(String.raw`<(${names})\b([^>]*)>((?:(?!<(?:${BLOCK_TAGS})\b)[\s\S])*?)</\1>`, 'gi');
    body = body.replace(leaf, (block, name, attrs, inner) => {
        if (!targets.some((t) => matches(t, name.toLowerCase(), attrs))) return block;
        if (/\sdata-rsvp\s*=\s*["']skip["']/.test(attrs)) return block;
        const wrapped = wrapSentences(inner);
        if (!wrapped) return block;
        // Never trade a book's text for a nicer layout: when the result does
        // not read exactly as before, the paragraph stays as it was.
        if (plainText(wrapped.html) !== plainText(inner) || !balanced(wrapped.html)) {
            stats.left += 1;
            return block;
        }
        stats.paragraphs += 1;
        stats.sentences += wrapped.sentences;
        if (wrapped.sentences > 1) samples.push(wrapped.html.split(`</span>`).map(plainText).filter(Boolean).join('  ⏎  '));
        return `<${name}${attrs}>${wrapped.html}</${name}>`;
    });

    // 3. units
    const units = (config.units || []).map((u) => (typeof u === 'string' ? { text: u } : u)).sort((a, b) => b.text.length - a.text.length);
    const pattern = unitPattern(units);
    if (pattern) body = wrapUnits(body, units, pattern, stats);

    return { text: head + body, stats, samples };
}

async function main(argv) {
    const args = { samples: 0 };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--out') args.out = argv[++i];
        else if (a === '--config') args.config = argv[++i];
        else if (a === '--samples') args.samples = parseInt(argv[++i], 10) || 0;
        else if (a === '--in-place') args.inPlace = true;
        else if (a === '--dry-run') args.dryRun = true;
        else rest.push(a);
    }
    const input = rest[0];
    if (!input || (!args.out && !args.inPlace && !args.dryRun)) {
        console.error('usage: node tools/mark_book.mjs <book.epub> (--in-place | --out <file> | --dry-run) [--config markers.json] [--samples N]');
        process.exit(2);
    }
    const config = args.config ? JSON.parse(fs.readFileSync(args.config, 'utf8')) : {};
    const { default: JSZip } = await import('jszip');
    const source = await JSZip.loadAsync(fs.readFileSync(input));
    const target = new JSZip();
    // An EPUB's first entry is its mimetype, stored without compression.
    target.file('mimetype', 'application/epub+zip', { compression: 'STORE', date: source.file('mimetype')?.date, createFolders: false });

    const total = { files: 0, changed: 0, paragraphs: 0, sentences: 0, units: 0, marked: 0, left: 0 };
    const samples = [];
    for (const [name, entry] of Object.entries(source.files)) {
        if (entry.dir || name === 'mimetype') continue;
        // No folder entries: the book keeps exactly the entries it had.
        const options = { compression: 'DEFLATE', date: entry.date, createFolders: false };
        if (!/\.x?html?$/i.test(name)) {
            target.file(name, await entry.async('uint8array'), options);
            continue;
        }
        const before = await entry.async('string');
        const { text, stats, samples: found } = markDocument(before, config);
        total.files += 1;
        if (text !== before) total.changed += 1;
        for (const key of ['paragraphs', 'sentences', 'units', 'marked', 'left']) total[key] += stats[key];
        samples.push(...found);
        target.file(name, text, options);
    }

    console.log(`${path.basename(input)}: ${total.changed} of ${total.files} documents changed`);
    console.log(`  ${total.paragraphs} paragraphs, ${total.sentences} sentences marked`);
    console.log(`  ${total.units} units, ${total.marked} elements marked by a rule`);
    if (total.left) console.log(`  ${total.left} paragraphs left as they were (could not be split safely)`);
    if (args.samples && samples.length) {
        const step = Math.max(1, Math.floor(samples.length / args.samples));
        console.log('\nSample paragraphs (⏎ is where a line would break):');
        for (let i = 0; i < samples.length && i / step < args.samples; i += step) console.log(`  - ${samples[i]}`);
    }
    if (args.dryRun) return;
    const output = args.inPlace ? input : args.out;
    const data = await target.generateAsync({ type: 'nodebuffer', compressionOptions: { level: 9 } });
    fs.writeFileSync(output, data);
    console.log(`  written to ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
