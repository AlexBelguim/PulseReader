// Tests for tools/mark_book.mjs: the markers it writes into a book.
//
// The rule that matters most: marking a book never changes what it says. Every
// case below also checks that the text reads exactly as it did before.
import { markDocument, plainText, wrapSentences } from './mark_book.mjs';

const results = [];
const check = (name, pass, detail = '') => results.push({ name, pass, detail });

const sentencesOf = (inner) => {
    const wrapped = wrapSentences(inner);
    if (!wrapped) return null;
    return [...wrapped.html.matchAll(/<span class="pr-s">([\s\S]*?)<\/span>(?=\s*(?:<span class="pr-s">|$))/g)].map((m) => m[1]);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const splits = (name, inner, expected) => {
    const got = sentencesOf(inner);
    const wrapped = wrapSentences(inner);
    check(name, same(got, expected) && plainText(wrapped.html) === plainText(inner), JSON.stringify(got));
};

splits('two plain sentences', 'It was late. Nobody came.', ['It was late.', 'Nobody came.']);
splits('a single sentence is still wrapped', 'It was late.', ['It was late.']);
splits('a title is not the end of a sentence', 'Mr. Dursley hummed. Mrs. Dursley did not.', ['Mr. Dursley hummed.', 'Mrs. Dursley did not.']);
splits('initials are not either', 'J. K. Rowling wrote it. Then came the U.S. edition.', ['J. K. Rowling wrote it.', 'Then came the U.S. edition.']);
splits('speech followed by "said" stays whole', '“What?” said Harry. “Now?”', ['“What?” said Harry.', '“Now?”']);
splits('speech followed by a name and a speech verb stays whole', '“What?” Harry asked. “Now?”', ['“What?” Harry asked.', '“Now?”']);
splits('speech followed by a new sentence is split', '“Run!” Harry looked back at the door.', ['“Run!”', 'Harry looked back at the door.']);
splits('a full stop inside quotes ends the sentence', '“I see.” He left.', ['“I see.”', 'He left.']);
splits('unless a speech tag follows it', '“Alright.” Sirius said with a laugh. “Fine.” The plump witch said quickly.', ['“Alright.” Sirius said with a laugh.', '“Fine.” The plump witch said quickly.']);
splits('a speech verb in the next sentence does not count', '“No.” He left. Harry said nothing.', ['“No.”', 'He left.', 'Harry said nothing.']);
splits('a title in a speech tag', '“Quite.” Mr. Weasley said. “Come.”', ['“Quite.” Mr. Weasley said.', '“Come.”']);
splits('"No." is an answer, "No. 4" is a number', 'He lived at No. 4 then. “No.” She frowned.', ['He lived at No. 4 then.', '“No.”', 'She frowned.']);
splits('an ellipsis alone ends nothing', 'Well… I suppose so. Fine.', ['Well… I suppose so.', 'Fine.']);
splits('a lower-case word after a full stop is no new sentence', 'It cost 5 p. each. Cheap.', ['It cost 5 p. each.', 'Cheap.']);
splits('emphasis spanning two sentences is closed and reopened',
    '<em>Not now. Not ever.</em> He turned.',
    ['<em>Not now.</em>', '<em>Not ever.</em>', 'He turned.']);
splits('a closing tag stays with its sentence', '<em>Yes.</em> Harry nodded.', ['<em>Yes.</em>', 'Harry nodded.']);
splits('nested emphasis is reopened in order',
    '<strong><em>One. Two.</em></strong>',
    ['<strong><em>One.</em></strong>', '<strong><em>Two.</em></strong>']);
splits('a link is never cut in two', '<a href="n.xhtml">See here. And there.</a> Done.', ['<a href="n.xhtml">See here. And there.</a>', 'Done.']);
splits('an element with an id is never cut in two', '<span id="x">One. Two.</span>', ['<span id="x">One. Two.</span>']);
splits('entities for quotes are understood', 'He said &ldquo;No.&rdquo; &ldquo;Why?&rdquo; she asked.', ['He said &ldquo;No.&rdquo;', '&ldquo;Why?&rdquo; she asked.']);
splits('a line break inside a sentence is kept', 'Dear Harry,<br/>Come at once. Bring the cloak.', ['Dear Harry,<br/>Come at once.', 'Bring the cloak.']);

check('nothing to mark in a scene break', wrapSentences('* * *') === null);
check('a marked paragraph is left alone', wrapSentences('<span class="pr-s">Done.</span>') === null);

const doc = (body) => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>T. One. Two.</title></head><body>${body}</body></html>`;

{
    const before = doc('<h1>Chapter One. Again.</h1>\n<p class="a">First. Second.</p>\n<div class="note"><p>Third.</p></div>\n<p class="break">* * *</p>');
    const { text, stats } = markDocument(before);
    check('paragraphs are marked, headings and the head are not',
        text.includes('<h1>Chapter One. Again.</h1>') && text.includes('<title>T. One. Two.</title>')
        && text.includes('<p class="a"><span class="pr-s">First.</span> <span class="pr-s">Second.</span></p>')
        && text.includes('<div class="note"><p><span class="pr-s">Third.</span></p></div>')
        && text.includes('<p class="break">* * *</p>'), text);
    check('the counts are right', stats.paragraphs === 2 && stats.sentences === 3, JSON.stringify(stats));
    const again = markDocument(text);
    check('marking twice changes nothing', again.text === text && again.stats.paragraphs === 0);
    check('the text reads the same', plainText(text) === plainText(before));
}

{
    const config = { units: ['You-Know-Who', { text: 'He-Who-Must-Not-Be-Named', wait: 2 }] };
    const before = doc('<p>Nobody mentioned You-Know-Who. “You-Know-Who’s gone,” he said. Not He-Who-Must-Not-Be-Named, surely.</p>');
    const { text, stats } = markDocument(before, config);
    check('a unit is wrapped with what is stuck to it',
        text.includes('<span data-rsvp="unit">You-Know-Who.</span>')
        && text.includes('<span data-rsvp="unit">“You-Know-Who’s</span>')
        && text.includes('<span data-rsvp="unit" data-rsvp-wait="2">He-Who-Must-Not-Be-Named,</span>'), text);
    check('units are counted', stats.units === 3, JSON.stringify(stats));
    check('a sentence ending on a unit is still split', (text.match(/class="pr-s"/g) || []).length === 3, text);
    const again = markDocument(text, config);
    check('units are not wrapped twice', again.text === text && again.stats.units === 0, again.text);
    check('the text reads the same with units', plainText(text) === plainText(before));
}

{
    const config = { mark: [{ select: 'p.break', rsvp: 'title', wait: 0.25 }, { select: 'div.letter', rsvp: 'card' }, { select: '.pagenum', rsvp: 'skip' }] };
    const before = doc('<p class="break">* * *</p><div class="letter big"><p>Dear Harry.</p></div><span class="pagenum">12</span><p class="break" data-rsvp="flow">* * *</p><p class="pagenum">Page. Twelve.</p>');
    const { text, stats } = markDocument(before, config);
    check('rules mark the elements they select',
        text.includes('<p class="break" data-rsvp="title" data-rsvp-wait="0.25">* * *</p>')
        && text.includes('<div class="letter big" data-rsvp="card">')
        && text.includes('<span class="pagenum" data-rsvp="skip">12</span>'), text);
    check('an element that already has a marker keeps it', text.includes('<p class="break" data-rsvp="flow">* * *</p>') && stats.marked === 4, JSON.stringify(stats));
    check('a skipped paragraph gets no sentence spans', text.includes('<p class="pagenum" data-rsvp="skip">Page. Twelve.</p>'), text);
}

{
    const config = { sentences: ['p', 'div.para'] };
    const before = doc('<div class="wrap"><div class="para">One. Two.</div><div class="other">Three. Four.</div></div>');
    const { text } = markDocument(before, config);
    check('other paragraph elements can be named',
        text.includes('<div class="para"><span class="pr-s">One.</span> <span class="pr-s">Two.</span></div>') && text.includes('<div class="other">Three. Four.</div>'), text);
}

let failed = 0;
for (const r of results) {
    if (!r.pass) failed += 1;
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `\n      ${r.detail}`}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
