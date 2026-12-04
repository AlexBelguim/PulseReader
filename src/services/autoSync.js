// Reading positions keep themselves in step with the server.
//
// Without this, reading on one device and forgetting to press Push left every
// other device on the old page. Now a position goes to the server a few
// seconds after it changes, and the server's newer positions come back when
// the app opens, returns to the foreground or opens a book. Nothing is forced
// in either direction: per book, the most recent reading wins, by the time
// the reader actually turned the page (db.js stamps it; see progressMerge.js
// on the server for the same rule).
//
// Offline, nothing is lost and nothing blocks: the position stays on the
// device with its time and is sent at the next exchange that gets through.
//
// Push, Pull and Full Sync stay manual. Book files are never fetched here.

import { getBooks, getProgress, setProgressListener, updateBook, updateBookProgress, whenProgressSaved } from './db.js';
import { currentUser, exchangeProgress, getLastUser, getServerStatus, isServerConnected } from './syncService.js';

const AUTO_KEY = 'pulse-auto-sync';

// A page turn is sent once the reader has been still this long...
const SEND_AFTER_MS = 3000;
// ...or this long after the first unsent one, for RSVP, which never is still.
const SEND_AT_LATEST_MS = 20000;
// Coming back to the app asks the server again, but not on every focus flick.
const ASK_AGAIN_AFTER_MS = 20000;
const STATUS_CHECK_EVERY_MS = 15000;
// How long opening a book waits for the server's answer before opening where
// this device last was. A late answer still moves the page (see Reader).
const OPEN_WAIT_MS = 1500;
// After a failed request the server is taken to be out of reach for a while
// (away from home), and opening a book does not wait for it at all.
const OUT_OF_REACH_MS = 120000;

export function isAutoSyncOn() {
    try {
        return localStorage.getItem(AUTO_KEY) !== '0';
    } catch {
        return true;
    }
}

export function setAutoSync(on) {
    try {
        localStorage.setItem(AUTO_KEY, on ? '1' : '0');
    } catch { /* private mode: on for this visit only */ }
    if (on) syncNow({ all: true });
}

const listeners = new Set();

/**
 * Hear about positions the server changed on this device.
 *
 * @param {(event: { moved: Array<{ bookId: number, title: string, from: object, to: object }>, changed: number }) => void} listener
 * @returns {() => void} stop listening
 */
export function onPositionsSynced(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

const status = { lastSyncedAt: null, lastError: null };

/** When positions last went through, and why the last attempt failed (or null). */
export const autoSyncStatus = () => ({ ...status });

// Books read on this device since the last exchange that got through.
const unsent = new Set();
let firstUnsentAt = 0;
let sendTimer = null;
let running = null;
let wantAll = false;
let wantKeepalive = false;
let askedAllAt = 0;
let statusCheckedAt = 0;
let failedAt = 0;

async function ready() {
    if (!isAutoSyncOn()) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (!isServerConnected()) {
        if (Date.now() - statusCheckedAt < STATUS_CHECK_EVERY_MS) return false;
        statusCheckedAt = Date.now();
        await getServerStatus();
        if (!isServerConnected()) return false;
    }
    // The positions on this device belong to whoever synced here last. Until
    // the sign-in screen has settled whose they are, they go nowhere.
    const owner = getLastUser();
    const user = currentUser();
    return !(owner && user && owner.toLowerCase() !== user.username.toLowerCase());
}

// A book's state as it is now, not as it was when the request left.
const currentOf = async (book) => {
    await whenProgressSaved();
    const p = await getProgress(book.id);
    if (!p) return book;
    return {
        ...book,
        lastRead: p.cfi ?? null,
        progress: p.percentage ?? 0,
        isRead: p.isRead ?? false,
        progressAt: p.updatedAt ?? null,
        readAt: p.readAt ?? null,
    };
};

async function drain() {
    const total = { ok: false, moved: [], changed: 0 };
    while (wantAll || unsent.size) {
        const all = wantAll;
        const keepalive = wantKeepalive;
        wantAll = false;
        wantKeepalive = false;
        try {
            if (!(await ready())) break;
            const sending = new Set(unsent);
            const result = await exchangeProgress(await getBooks(), {
                only: all ? null : [...sending],
                keepalive,
                currentOf,
                updateProgressFn: (id, cfi, progress, at) => updateBookProgress(id, cfi, progress, at),
                updateBookFn: (id, updates) => updateBook(id, updates),
            });
            // What was read while the request was in flight is still unsent.
            for (const id of sending) unsent.delete(id);
            if (!unsent.size) firstUnsentAt = 0;
            if (all) askedAllAt = Date.now();
            failedAt = 0;
            status.lastSyncedAt = Date.now();
            status.lastError = null;
            total.ok = true;
            total.changed += result.changed;
            total.moved.push(...result.moved);
            if (result.changed) {
                for (const listener of listeners) {
                    try { listener({ moved: result.moved, changed: result.changed }); } catch { /* a listener's problem */ }
                }
            }
        } catch (err) {
            // Out of reach. The positions keep their times and go out with the
            // next exchange; nothing is retried in a loop.
            failedAt = Date.now();
            status.lastError = err?.message || 'The server could not be reached';
            break;
        }
    }
    return total;
}

/**
 * Exchange positions with the server now. `all` sends every book this device
 * has read and is how newer positions are asked for; without it only the
 * books read since the last exchange are sent. Calls made while one is in
 * flight are folded into it.
 *
 * @returns {Promise<{ ok: boolean, moved: object[], changed: number }>}
 */
export function syncNow({ all = false, keepalive = false } = {}) {
    if (all) wantAll = true;
    if (keepalive) wantKeepalive = true;
    if (!running) {
        running = drain().finally(() => {
            running = null;
        });
    }
    return running;
}

function send(options) {
    clearTimeout(sendTimer);
    sendTimer = null;
    if (unsent.size) syncNow(options);
}

function noteRead(bookId) {
    unsent.add(bookId);
    if (!firstUnsentAt) firstUnsentAt = Date.now();
    clearTimeout(sendTimer);
    const latest = firstUnsentAt + SEND_AT_LATEST_MS - Date.now();
    sendTimer = setTimeout(send, Math.max(0, Math.min(SEND_AFTER_MS, latest)));
}

function askIfDue() {
    if (Date.now() - askedAllAt > ASK_AGAIN_AFTER_MS) syncNow({ all: true });
}

/**
 * Before a book opens: get the server's newer position for it, if there is
 * one and the server answers quickly. Resolves with how this book moved
 * ({ from, to }), or null when it did not (or the answer is still on its way).
 *
 * @param {number} bookId
 */
export async function freshenBeforeOpening(bookId) {
    const exchange = syncNow({ all: true });
    if (Date.now() - failedAt < OUT_OF_REACH_MS) return null;
    const result = await Promise.race([
        exchange,
        new Promise((resolve) => setTimeout(() => resolve(null), OPEN_WAIT_MS)),
    ]);
    return result?.moved.find((m) => m.bookId === bookId) || null;
}

let started = false;

/** Start listening for reading, and for the moments worth asking the server. */
export function startAutoSync() {
    if (started) return;
    started = true;
    setProgressListener(noteRead);
    document.addEventListener('visibilitychange', () => {
        // Hidden is the last moment a phone reliably gives a page.
        if (document.visibilityState === 'hidden') send({ keepalive: true });
        else askIfDue();
    });
    window.addEventListener('pagehide', () => send({ keepalive: true }));
    window.addEventListener('focus', askIfDue);
    window.addEventListener('online', () => syncNow({ all: true }));
    syncNow({ all: true });
}
