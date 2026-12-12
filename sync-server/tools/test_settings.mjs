// Per-user settings: isolated per user, clamped on save, partial merges preserve
// untouched fields, and deleting a user cascades their saved settings row.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { initDB } from '../src/db.js';
import { settingsRouter } from '../src/routes/settings.js';
import { hashPassword } from '../src/users.js';

const results = [];
const check = (n, pass, detail = '') => results.push({ n, pass, detail });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-settings-'));
const db = initDB(path.join(tmp, 'test.db'));

const u1 = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
    .run('alex', hashPassword('pass12345'), 'admin').lastInsertRowid;
const u2 = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)')
    .run('guest', hashPassword('pass12345'), 'user').lastInsertRowid;

const app = express();
app.use(express.json());
app.use((req, res, next) => {
    const uid = Number(req.headers['x-test-user']) || u1;
    req.user = { id: uid };
    next();
});
app.use('/api/settings', settingsRouter(db));

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function reqJson(method, userId, body) {
    const res = await fetch(`${baseUrl}/api/settings`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            'x-test-user': String(userId),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
}

try {
    const empty1 = await reqJson('GET', u1);
    check('initial GET returns empty settings object',
        empty1.status === 200 && Object.keys(empty1.data.settings).length === 0,
        JSON.stringify(empty1));

    // User 1 saves custom multipliers + speed + tone (with out-of-range values to test clamping)
    const put1 = await reqJson('PUT', u1, {
        settings: {
            rsvpMultipliers: {
                sentenceEndMultiplier: 3.4,
                clauseMultiplier: 2.1,
                dashMultiplier: 1.6,
                nameMultiplier: 9.0, // clamps to 3
                longWordMultiplier: 0.5, // clamps to 1
                titleMultiplier: 4.5,
            },
            rsvpSpeed: 475,
            rsvpTone: 'soft',
        },
    });
    check('PUT clamps out-of-range multipliers and saves valid fields',
        put1.status === 200
        && put1.data.settings.rsvpMultipliers.sentenceEndMultiplier === 3.4
        && put1.data.settings.rsvpMultipliers.nameMultiplier === 3
        && put1.data.settings.rsvpMultipliers.longWordMultiplier === 1
        && put1.data.settings.rsvpSpeed === 475
        && put1.data.settings.rsvpTone === 'soft',
        JSON.stringify(put1));

    // User 2 still has empty settings (per-user isolation)
    const empty2 = await reqJson('GET', u2);
    check('another user does not see user 1 multipliers',
        empty2.status === 200 && empty2.data.settings.rsvpMultipliers === undefined,
        JSON.stringify(empty2));

    // User 2 saves their own distinct multipliers
    const put2 = await reqJson('PUT', u2, {
        settings: {
            rsvpMultipliers: { sentenceEndMultiplier: 1.2 },
            rsvpSpeed: 250,
            rsvpTone: 'dim',
        },
    });
    check('user 2 saves independent multipliers without affecting user 1',
        put2.status === 200 && put2.data.settings.rsvpMultipliers.sentenceEndMultiplier === 1.2,
        JSON.stringify(put2));

    // Partial PUT for user 1 preserves previously saved multipliers & tone
    const partial1 = await reqJson('PUT', u1, {
        settings: {
            rsvpMultipliers: { clauseMultiplier: 2.8 },
        },
    });
    check('partial update preserves untouched user settings',
        partial1.status === 200
        && partial1.data.settings.rsvpMultipliers.sentenceEndMultiplier === 3.4
        && partial1.data.settings.rsvpMultipliers.clauseMultiplier === 2.8
        && partial1.data.settings.rsvpSpeed === 475
        && partial1.data.settings.rsvpTone === 'soft',
        JSON.stringify(partial1));

    // Deleting user 2 cascades to user_settings while leaving user 1 intact
    db.prepare('DELETE FROM users WHERE id = ?').run(u2);
    const u2Row = db.prepare('SELECT 1 FROM user_settings WHERE user_id = ?').get(u2);
    const u1After = await reqJson('GET', u1);
    check('deleting a user cascades user_settings and keeps other users intact',
        !u2Row && u1After.data.settings.rsvpMultipliers.sentenceEndMultiplier === 3.4,
        JSON.stringify({ u2Row, u1After }));
} finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.n}${r.detail && !r.pass ? `  (${r.detail})` : ''}`);
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
process.exitCode = passed === results.length ? 0 : 1;
