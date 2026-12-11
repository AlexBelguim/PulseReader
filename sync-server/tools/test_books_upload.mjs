// Regression test: uploading a book via POST /api/books writes it into its
// series folder, names any attached cover after the epub without clobbering
// series cover.jpg, and updates an existing DB row when re-uploaded to the same path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { initDB } from '../src/db.js';
import { booksRouter } from '../src/routes/books.js';

const results = [];
const check = (n, pass, detail = '') => results.push({ n, pass, detail });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-books-upload-'));
const dbDir = path.join(tmpDir, 'db');
const booksDir = path.join(tmpDir, 'books');
fs.mkdirSync(dbDir, { recursive: true });
fs.mkdirSync(path.join(booksDir, 'Fantasy'), { recursive: true });

const seriesCoverPath = path.join(booksDir, 'Fantasy', 'cover.jpg');
const seriesCoverBytes = Buffer.from('original-series-cover-bytes');
fs.writeFileSync(seriesCoverPath, seriesCoverBytes);

const db = initDB(path.join(dbDir, 'pulsereader.db'));
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
    req.user = { id: 1, username: 'admin', role: 'admin' };
    next();
});
app.use('/api/books', booksRouter(db, booksDir));

const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
});

try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const form1 = new FormData();
    form1.append('title', 'The Way of Kings');
    form1.append('author', 'Brandon Sanderson');
    form1.append('series', 'Fantasy');
    form1.append('epub', new Blob([Buffer.from('fake-epub-v1')], { type: 'application/epub+zip' }), 'The Way of Kings.epub');
    form1.append('cover', new Blob([Buffer.from('fake-cover-png')], { type: 'image/png' }), 'cover.png');

    const res1 = await fetch(`${baseUrl}/api/books`, {
        method: 'POST',
        headers: { Connection: 'close' },
        body: form1,
    });
    const book1 = await res1.json();

    check('first upload returns 201 with book id and file_hash',
        res1.status === 201 && Boolean(book1.id) && Boolean(book1.file_hash), `status=${res1.status}`);
    check('epub saved under series folder',
        fs.existsSync(path.join(booksDir, 'Fantasy', 'The Way of Kings.epub')));
    check('per-book cover named after epub, not cover.jpg',
        book1.cover_path === path.join('Fantasy', 'The Way of Kings.png')
        && fs.existsSync(path.join(booksDir, 'Fantasy', 'The Way of Kings.png')),
        `cover_path=${book1.cover_path}`);
    check('existing series cover.jpg left untouched',
        fs.readFileSync(seriesCoverPath).equals(seriesCoverBytes));

    // Re-upload same filepath with updated epub content
    const form2 = new FormData();
    form2.append('title', 'The Way of Kings');
    form2.append('author', 'B. Sanderson');
    form2.append('series', 'Fantasy');
    form2.append('epub', new Blob([Buffer.from('fake-epub-v2-longer')], { type: 'application/epub+zip' }), 'The Way of Kings.epub');

    const res2 = await fetch(`${baseUrl}/api/books`, {
        method: 'POST',
        headers: { Connection: 'close' },
        body: form2,
    });
    const book2 = await res2.json();
    const allBooks = db.prepare('SELECT * FROM books').all();

    check('re-upload of same filepath returns 200 and reuses existing row id',
        res2.status === 200 && book2.id === book1.id && allBooks.length === 1,
        `status=${res2.status}, rows=${allBooks.length}`);
    check('re-upload updates metadata, file_hash, and preserves existing cover_path',
        book2.author === 'B. Sanderson' && book2.file_hash !== book1.file_hash && book2.cover_path === book1.cover_path);
} finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.n}${r.detail ? `  (${r.detail})` : ''}`);
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
process.exitCode = passed === results.length ? 0 : 1;
