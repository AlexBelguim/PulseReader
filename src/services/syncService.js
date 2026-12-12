/**
 * PulseReader Sync Service
 * Talks to the PulseReader server that serves this web app. There is nothing
 * to configure: the server is always this page's own origin, and signing in
 * sets an HttpOnly session cookie that every request carries.
 */

import { getBookData } from './db.js';

// Size of a local book's epub, for matching renamed books by size. The
// library list keeps only the size; older records may still carry the file.
const localFileSize = (book) => book.fileSize || book.data?.byteLength || book.data?.size || 0;

// Relative to the page, so the app also works behind a reverse proxy that
// mounts it under a sub-path (https://example.com/reader/).
const serverUrl = (endpoint) => new URL(endpoint.replace(/^\//, ''), document.baseURI).href;

/**
 * Make an authenticated request to the server
 */
async function syncFetch(endpoint, options = {}) {
    const headers = { ...options.headers };

    // Don't set Content-Type for FormData (browser sets it with boundary)
    if (!(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(serverUrl(endpoint), {
        ...options,
        headers,
        credentials: 'same-origin',
    });

    if (!response.ok) {
        const error = await response.json().catch(() => ({ error: response.statusText }));
        throw new Error(error.error || `Server error: ${response.status}`);
    }

    return response;
}

let lastStatus = { available: false, authenticated: false };

/**
 * Is this page being served by a PulseReader server, and are we signed in?
 * Resolves { available, authenticated, version }. "available: false" means a
 * static copy (vite preview, offline from the PWA cache): the library still
 * works locally, there is just nothing to sync with.
 */
export async function getServerStatus() {
    try {
        const health = await fetch(serverUrl('/health'), { signal: AbortSignal.timeout(5000) })
            .then((r) => (r.ok ? r.json() : null));
        if (health?.app !== 'pulsereader') {
            lastStatus = { available: false, authenticated: false };
            return lastStatus;
        }
        const me = await fetch(serverUrl('/api/auth/me'), { credentials: 'same-origin' }).then((r) => r.json());
        // The account was renamed (on Home): this device's progress, last synced under the old name, is still
        // the same person's, so it stays theirs without asking.
        const last = getLastUser();
        if (me.user?.formerName && last && last.toLowerCase() === me.user.formerName.toLowerCase()) setLastUser(me.user.username);
        lastStatus = {
            available: true,
            authenticated: !!me.authenticated,
            user: me.user || null,
            version: health.version,
            // signing in is Home's (the home's one login): a button there instead of a form
            homeLogin: !!me.homeLogin,
            signedInAs: me.signedInAs || null,
        };
    } catch {
        // Offline or the server is restarting. Nothing is cleared: the session
        // cookie is untouched and the next check simply finds it again.
        lastStatus = { available: false, authenticated: false };
    }
    return lastStatus;
}

/**
 * The last known server status, without a round trip. Library uses it to
 * decide whether an edit should also be written to the server.
 */
export function isServerConnected() {
    return lastStatus.available && lastStatus.authenticated;
}

/** The signed-in account ({ username, role }), or null. */
export function currentUser() {
    return isServerConnected() ? lastStatus.user || null : null;
}

export function isAdmin() {
    return isServerConnected() && lastStatus.user?.role === 'admin';
}

// The account this device last synced as. Reading progress in IndexedDB is
// per device, so when someone else signs in here it has to be swapped out
// rather than merged into their account.
const LAST_USER_KEY = 'pulsereader-last-user';

export function getLastUser() {
    try { return localStorage.getItem(LAST_USER_KEY); } catch { return null; }
}

function setLastUser(username) {
    try { localStorage.setItem(LAST_USER_KEY, username); } catch { /* private mode */ }
}

export async function login(username, password) {
    const { user } = await syncFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
    }).then((r) => r.json());

    // Offer the login to the browser's password manager. Browsers that watch
    // form submits already prompt; this covers the ones (Chrome on Android,
    // installed PWAs) that miss a fetch-based sign-in.
    try {
        if (window.PasswordCredential && navigator.credentials?.store) {
            await navigator.credentials.store(new window.PasswordCredential({ id: username, password, name: username }));
        }
    } catch { /* not supported or the user declined */ }

    const status = await getServerStatus();
    return { status, previousUser: getLastUser(), user };
}

/** Call once the device's local progress belongs to `username`. */
export function claimDevice(username) {
    setLastUser(username);
}

export async function logout() {
    // signed in on Home: that is where a sign-out happens, for every app at once
    if (lastStatus.homeLogin) {
        window.location.assign(serverUrl('/_home/logout'));
        return lastStatus;
    }
    await syncFetch('/api/auth/logout', { method: 'POST' });
    return getServerStatus();
}

/** To Home's login, and back to this page. */
export function signInOnHome() {
    const here = window.location.pathname + window.location.search + window.location.hash;
    window.location.assign(serverUrl('/_home/login?to=' + encodeURIComponent(here)));
}

export async function changePassword(currentPassword, newPassword) {
    await syncFetch('/api/auth/password', {
        method: 'PUT',
        body: JSON.stringify({ currentPassword, newPassword }),
    });
}

// ---- Admin: accounts ----

export const listUsers = () => syncFetch('/api/users').then((r) => r.json());

export const createUser = (username, password, role = 'user') =>
    syncFetch('/api/users', { method: 'POST', body: JSON.stringify({ username, password, role }) }).then((r) => r.json());

export const updateUser = (id, changes) =>
    syncFetch(`/api/users/${id}`, { method: 'PUT', body: JSON.stringify(changes) }).then((r) => r.json());

export const deleteUser = (id) =>
    syncFetch(`/api/users/${id}`, { method: 'DELETE' }).then((r) => r.json());

/**
 * Get sync status from server (all books + progress)
 */
export async function getSyncStatus() {
    const response = await syncFetch('/api/sync/status');
    return response.json();
}

/**
 * Get all books from the server
 */
export async function getServerBooks() {
    const response = await syncFetch('/api/books');
    return response.json();
}

/**
 * Download an epub file from the server
 */
export async function downloadBook(bookId, onBytes) {
    const response = await syncFetch(`/api/books/${bookId}/download`);
    const total = Number(response.headers.get('Content-Length')) || 0;
    if (!onBytes || !response.body?.getReader) return response.arrayBuffer();

    // Read it in chunks so the sync panel can show how far along it is.
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        onBytes(loaded, total);
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out.buffer;
}

/**
 * Download a cover image from the server
 */
export async function downloadCover(bookId) {
    try {
        const response = await syncFetch(`/api/books/${bookId}/cover`);
        return response.blob();
    } catch {
        return null; // No cover available
    }
}

/**
 * Upload a book to the server
 */
export async function uploadBook(epubData, metadata) {
    const formData = new FormData();
    // Text fields MUST be appended before the file. Multer streams the parts in
    // order and its destination callback reads req.body.series to choose the
    // series folder -- with the epub first, req.body is still empty at that
    // point and every upload landed in books/Uncategorized/ regardless of
    // series.
    if (metadata.title) formData.append('title', metadata.title);
    if (metadata.author) formData.append('author', metadata.author);
    if (metadata.series) formData.append('series', metadata.series);
    const rawName = (metadata.filename || `${metadata.title || 'book'}.epub`).trim();
    const filename = /\.epub$/i.test(rawName) ? rawName : `${rawName}.epub`;
    formData.append('epub', new Blob([epubData], { type: 'application/epub+zip' }), filename);
    if (metadata.cover instanceof Blob && metadata.cover.size > 0) {
        const mime = String(metadata.cover.type || '').toLowerCase();
        const coverExt = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
        formData.append('cover', metadata.cover, `cover${coverExt}`);
    }

    const response = await syncFetch('/api/books', {
        method: 'POST',
        body: formData,
    });
    return response.json();
}

/**
 * Upload a cover image for an existing book on the server
 */
export async function uploadCover(bookId, coverBlob) {
    const formData = new FormData();
    formData.append('cover', coverBlob, 'cover.jpg');

    const response = await syncFetch(`/api/books/${bookId}/cover`, {
        method: 'PUT',
        body: formData,
    });
    return response.json();
}

/**
 * Sync reading progress with the server (batch).
 * When `force` is true the server overwrites unconditionally (explicit push).
 */
export async function syncProgress(progressUpdates, force = false, { keepalive = false } = {}) {
    const response = await syncFetch('/api/sync/progress', {
        method: 'POST',
        body: JSON.stringify({ progress: progressUpdates, force }),
        // keepalive lets the request finish after the page is hidden or closed.
        ...(keepalive ? { keepalive: true } : {}),
    });
    return response.json();
}

/**
 * Write one book's read-state and position straight to the server, so marking
 * a book read on one device doesn't wait for someone to remember to push.
 */
export async function pushBookState(book) {
    if (!book?.syncId || !isServerConnected()) return;
    // Read-state only. Sending this device's position along with it erased
    // the server's when this device had never opened the book (it sent "no
    // location, 0%"), and pushed a stale one when it had.
    await syncProgress([{
        book_id: book.syncId,
        is_read: !!book.isRead,
        read_state_only: true,
        read_updated_at: new Date().toISOString(),
    }], true);
}

// ---- Most recent reading wins ----
//
// Every position and read flag carries the time the reader actually changed
// it on a device (db.js sets them; syncing never moves them). Pull and Full
// Sync keep whichever side is newer, per book and per field, so reading done
// offline -- on a plane -- survives whichever button is pressed after
// landing, and re-reading an earlier chapter sticks. Push still means "make
// the server match this device".

const toTime = (value) => {
    if (!value) return NaN;
    // SQLite's datetime('now') shape, from servers before times were ISO.
    const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
    return Date.parse(s);
};

/** Is time `a` known and later than `b`? An unknown `b` loses to any known `a`. */
export function isNewer(a, b) {
    const ta = toTime(a);
    if (!Number.isFinite(ta)) return false;
    const tb = toTime(b);
    return !Number.isFinite(tb) || ta > tb;
}

/**
 * What of the server's state should replace this device's, for one book.
 * `server`: { location, progress, updatedAt, isRead, readAt }.
 * Returns { position: { cfi, progress, at } | null, read: { isRead, at } | null }.
 */
export function planFromServer(local, server) {
    const position = server.location && isNewer(server.updatedAt, local.progressAt)
        ? { cfi: server.location, progress: server.progress || 0, at: server.updatedAt }
        : null;

    let read = null;
    if (server.readAt) {
        if (isNewer(server.readAt, local.readAt) && !!server.isRead !== !!local.isRead) {
            read = { isRead: !!server.isRead, at: server.readAt };
        }
    } else if (server.isRead && !local.isRead && !local.readAt) {
        // A server from before read-state had a time: "read" was sticky.
        read = { isRead: true, at: null };
    }
    return { position, read };
}

/**
 * Whether Full Sync should fetch a matched book's file again: 'download' when
 * the server's copy is no longer the one on this device, 'adopt' to just note
 * the server's hash, null to leave it be.
 *
 * A book counted as synced forever once it matched, so an epub replaced on the
 * server (a fixed chapter, a longer edition under the same name) never reached
 * a device that already had it. The hash remembered at download time is what
 * tells them apart. Books from before it was stored have only their size to go
 * on, and only when the file came from the server in the first place: a book
 * imported here that merely shares a title keeps its own file.
 */
export function fileRefresh(localBook, serverBook) {
    const serverHash = serverBook.file_hash || null;
    if (localBook.fileHash && serverHash) {
        return localBook.fileHash === serverHash ? null : 'download';
    }
    const localSize = localFileSize(localBook);
    if (localBook.syncId && localSize && serverBook.file_size && localSize !== serverBook.file_size) {
        return 'download';
    }
    return serverHash && !localBook.fileHash ? 'adopt' : null;
}

const fromStatusRow = (b) => ({
    location: b.last_read, progress: b.progress, updatedAt: b.progress_updated_at,
    isRead: b.is_read === 1, readAt: b.read_updated_at,
});
const fromProgressRow = (r) => ({
    location: r.location, progress: r.progress, updatedAt: r.updated_at,
    isRead: r.is_read === 1, readAt: r.read_updated_at,
});

/** Apply a plan locally; returns true when anything changed. */
async function applyPlan(localBook, plan, updateProgressFn, updateBookFn) {
    if (plan.position) {
        await updateProgressFn(localBook.id, plan.position.cfi, plan.position.progress, plan.position.at);
    }
    if (plan.read) {
        await updateBookFn(localBook.id, { isRead: plan.read.isRead, readAt: plan.read.at });
    }
    return !!(plan.position || plan.read);
}

/** What this device knows about a book, in the shape the server takes. */
const toUpdate = (localBook, serverId) => ({
    book_id: serverId,
    location: localBook.lastRead || null,
    progress: localBook.progress || 0,
    is_read: !!localBook.isRead,
    updated_at: localBook.progressAt || null,
    read_updated_at: localBook.readAt || null,
});

/**
 * Match local books to server books by syncId, then title, then file size.
 * Returns [{ localBook, serverBook }] with each server book matched once.
 */
function matchLocalToServer(localBooks, serverBooks) {
    const serverById = new Map();
    const serverByTitle = new Map();
    const serverByFileSize = new Map();
    for (const book of serverBooks) {
        serverById.set(book.id, book);
        if (book.title) serverByTitle.set(book.title.toLowerCase(), book);
        if (book.file_size) serverByFileSize.set(book.file_size, book);
    }

    const matchedServerIds = new Set();
    const pairs = [];
    for (const localBook of localBooks) {
        let serverBook = null;
        if (localBook.syncId && serverById.has(localBook.syncId)) {
            serverBook = serverById.get(localBook.syncId);
        }
        if (!serverBook && localBook.title) {
            const key = localBook.title.toLowerCase();
            if (serverByTitle.has(key) && !matchedServerIds.has(serverByTitle.get(key).id)) {
                serverBook = serverByTitle.get(key);
            }
        }
        if (!serverBook) {
            const localSize = localFileSize(localBook);
            if (localSize > 0 && serverByFileSize.has(localSize) && !matchedServerIds.has(serverByFileSize.get(localSize).id)) {
                serverBook = serverByFileSize.get(localSize);
            }
        }
        if (serverBook && !matchedServerIds.has(serverBook.id)) {
            pairs.push({ localBook, serverBook });
            matchedServerIds.add(serverBook.id);
        }
    }
    return pairs;
}

/**
 * PUSH — send local reading progress + read-state up to the server.
 * Progress only: never uploads/downloads book files. The server takes the
 * local state as truth (force overwrite).
 */
export async function pushProgress(localBooks, updateBookFn, options = {}) {
    if (!isServerConnected()) {
        return { synced: false, reason: 'Not signed in to the PulseReader server' };
    }

    const { uploadNewBooks = false, onProgress = () => {} } = options;
    const result = { pushed: 0, uploaded: 0, errors: [] };
    try {
        const serverStatus = await getSyncStatus();
        const pairs = matchLocalToServer(localBooks, serverStatus.books);
        const matchedLocalIds = new Set(pairs.map((p) => p.localBook.id));

        const updates = [];
        for (const { localBook, serverBook } of pairs) {
            // Link the local book to its server id for future syncs.
            if (!localBook.syncId && updateBookFn) {
                try { await updateBookFn(localBook.id, { syncId: serverBook.id }); } catch { /* ignore */ }
            }
            // Only push books this device actually knows something about.
            //
            // The server applies these with forceUpsert, which overwrites
            // unconditionally -- that is the point of Push. But a book this
            // device has never opened has no progress row at all (addBook only
            // seeds one when there is something to seed), so it arrives here as
            // progress undefined / lastRead undefined and would be sent as
            // "0%, no location, unread", silently erasing a position another
            // device set. Pushing a genuine reset still works: a book you have
            // opened has a lastRead, so it passes this guard.
            const hasLocalState =
                (localBook.progress ?? 0) > 0 || localBook.isRead || !!localBook.lastRead;
            if (!hasLocalState) continue;

            updates.push(toUpdate(localBook, serverBook.id));
        }

        if (uploadNewBooks) {
            for (const localBook of localBooks) {
                if (matchedLocalIds.has(localBook.id) || localBook.syncId) continue;
                onProgress({ step: 'upload', message: `Uploading "${localBook.title}"…` });
                try {
                    const data = localBook.data || await getBookData(localBook.id);
                    if (!data) throw new Error('the book file is missing on this device');
                    const serverResult = await uploadBook(data, {
                        title: localBook.title,
                        author: localBook.author,
                        series: localBook.series || 'Uncategorized',
                        filename: `${localBook.title}.epub`,
                        cover: localBook.cover,
                    });
                    if (serverResult?.id) {
                        if (updateBookFn) {
                            try {
                                await updateBookFn(localBook.id, {
                                    syncId: serverResult.id,
                                    fileHash: serverResult.file_hash || null,
                                    ...(serverResult.series ? { series: serverResult.series } : {}),
                                });
                            } catch { /* ignore */ }
                        }
                        result.uploaded++;
                        const hasLocalState =
                            (localBook.progress ?? 0) > 0 || localBook.isRead || !!localBook.lastRead;
                        if (hasLocalState) {
                            updates.push(toUpdate(localBook, serverResult.id));
                        }
                    }
                } catch (err) {
                    result.errors.push(`Failed to upload "${localBook.title}": ${err.message}`);
                }
            }
        }

        if (updates.length > 0) {
            await syncProgress(updates, true);
            result.pushed = updates.length;
        }
        return { synced: true, ...result };
    } catch (err) {
        return { synced: false, reason: err.message, ...result };
    }
}

/**
 * PULL — take the server's reading progress + read-state down to local.
 * Progress only: never uploads/downloads book files. Per book, the server's
 * position and read flag replace this device's only when they are newer, so
 * pulling before pushing no longer throws away reading done offline.
 */
export async function pullProgress(localBooks, updateProgressFn, updateBookFn) {
    if (!isServerConnected()) {
        return { synced: false, reason: 'Not signed in to the PulseReader server' };
    }

    const result = { pulled: 0, keptLocal: 0, errors: [] };
    try {
        const serverStatus = await getSyncStatus();
        const pairs = matchLocalToServer(localBooks, serverStatus.books);

        for (const { localBook, serverBook } of pairs) {
            if (!localBook.syncId && updateBookFn) {
                try { await updateBookFn(localBook.id, { syncId: serverBook.id }); } catch { /* ignore */ }
            }

            try {
                const server = fromStatusRow(serverBook);
                const changed = await applyPlan(localBook, planFromServer(localBook, server), updateProgressFn, updateBookFn);
                if (changed) result.pulled++;
                else if (server.location && localBook.lastRead && server.location !== localBook.lastRead) result.keptLocal++;
            } catch (err) {
                result.errors.push(`Failed to update "${localBook.title}": ${err.message}`);
            }
        }
        return { synced: true, ...result };
    } catch (err) {
        return { synced: false, reason: err.message, ...result };
    }
}

/**
 * Which books' state an automatic exchange sends: the ones this device has
 * from the server (a syncId) and knows something about. `only` narrows it to
 * the books just read, so a page turn does not resend the whole library.
 *
 * @param {object[]} localBooks from getBooks()
 * @param {Iterable<number> | null} [only] local book ids
 * @returns {object[]} updates in the shape the server takes
 */
export function updatesToSend(localBooks, only = null) {
    const wanted = only ? new Set(only) : null;
    return localBooks
        .filter((b) => b.syncId && (!wanted || wanted.has(b.id)))
        .filter((b) => b.lastRead || b.isRead || b.readAt)
        .map((b) => toUpdate(b, b.syncId));
}

/**
 * AUTO: send what this device read and take what is newer on the server, in
 * one request. Nothing is forced either way: per book, the most recent
 * reading wins (the server applies the same rule to what it is sent).
 *
 * Only books already linked to the server take part; matching by title is
 * left to Full Sync, where the reader sees what is being matched.
 *
 * `currentOf(localBook)` re-reads a book's state just before the server's is
 * compared with it, because the reader may have turned a page while the
 * request was in flight.
 *
 * @returns {Promise<{ sent: number, moved: Array<{ bookId: number, title: string,
 *   from: { cfi: string | null, progress: number, at: string | null },
 *   to: { cfi: string, progress: number, at: string } }>, changed: number }>}
 */
export async function exchangeProgress(localBooks, { only = null, keepalive = false, currentOf, updateProgressFn, updateBookFn }) {
    const updates = updatesToSend(localBooks, only);
    const reply = await syncProgress(updates, false, { keepalive });

    const bySyncId = new Map(localBooks.filter((b) => b.syncId).map((b) => [String(b.syncId), b]));
    const result = { sent: updates.length, moved: [], changed: 0 };
    for (const row of reply.progress || []) {
        const known = bySyncId.get(String(row.book_id));
        if (!known) continue;
        const local = currentOf ? await currentOf(known) : known;
        const plan = planFromServer(local, fromProgressRow(row));
        if (!(await applyPlan(local, plan, updateProgressFn, updateBookFn))) continue;
        result.changed += 1;
        if (plan.position && plan.position.cfi !== local.lastRead) {
            result.moved.push({
                bookId: local.id,
                title: local.title,
                from: { cfi: local.lastRead || null, progress: local.progress || 0, at: local.progressAt || null },
                to: plan.position,
            });
        }
    }
    return result;
}

/**
 * Trigger a rescan of the books folder on the server
 */
export async function triggerRescan() {
    const response = await syncFetch('/api/sync/rescan', { method: 'POST' });
    return response.json();
}

/**
 * Rename a series on the server (moves files on disk + updates DB)
 */
export async function renameSeries(oldName, newName) {
    const response = await syncFetch('/api/books/series/rename', {
        method: 'PUT',
        body: JSON.stringify({ oldName, newName }),
    });
    return response.json();
}

/**
 * Update a book's metadata on the server
 */
export async function updateServerBook(bookId, updates) {
    const response = await syncFetch(`/api/books/${bookId}`, {
        method: 'PUT',
        body: JSON.stringify(updates),
    });
    return response.json();
}

/**
 * Full sync operation — SERVER IS SOURCE OF TRUTH for the book catalog.
 *
 * 0. Trigger server rescan so the DB reflects current disk state
 * 1. Get server book list
 * 2. Match local books to server books (by syncId, title, or file size)
 * 3. Update local metadata from server for matched books, and fetch again
 *    the ones whose file changed on the server
 * 4. Upload local covers to server for matched books missing server covers
 * 5. Download new server books not found locally
 * 6. Upload truly new local books (no syncId = never been on server) to server
 * 7. Delete local books that have a syncId but no longer exist on server (server deleted them)
 * 8. Sync reading progress
 */
/**
 * `onProgress` (optional) is called as the sync moves along, so a long one
 * doesn't look stalled: { step, message } for each phase, plus { index, total,
 * title, loaded, size } while books download.
 *
 * `replaceFileFn(localId, epubData, fileHash)` (optional) swaps in a newer
 * file for a book this device already has; without it such books are left on
 * their old file.
 */
export async function performFullSync(localBooks, addBookFn, updateProgressFn, updateBookFn, deleteBookFn, onProgress = () => {}, replaceFileFn = null) {
    if (!isServerConnected()) {
        return { synced: false, reason: 'Not signed in to the PulseReader server' };
    }

    const results = {
        downloaded: 0,
        refreshed: 0,
        uploaded: 0,
        updated: 0,
        deleted: 0,
        coversUploaded: 0,
        progressSynced: 0,
        errors: [],
    };

    try {
        // Trigger a rescan first so the server DB reflects current disk state
        // (handles renamed/moved/deleted files on the server)
        onProgress({ step: 'scan', message: "Scanning the server's books folder…" });
        try {
            await triggerRescan();
        } catch (err) {
            console.warn('Server rescan failed, continuing with existing state:', err.message);
        }

        // Get server state (now up-to-date after rescan)
        onProgress({ step: 'compare', message: 'Comparing libraries…' });
        const serverStatus = await getSyncStatus();
        const serverBooks = serverStatus.books;

        // Build server lookup maps
        const serverById = new Map();
        const serverByTitle = new Map();
        const serverByFileSize = new Map();
        for (const book of serverBooks) {
            serverById.set(book.id, book);
            serverByTitle.set(book.title.toLowerCase(), book);
            if (book.file_size) {
                serverByFileSize.set(book.file_size, book);
            }
        }

        // Track which server books and local books are matched
        const matchedServerIds = new Set();
        const matchedLocalIds = new Set();

        // Match books: by syncId first, then title, then file size
        const matchedPairs = []; // { localBook, serverBook }

        for (const localBook of localBooks) {
            let serverBook = null;

            // Try matching by syncId first (most reliable)
            if (localBook.syncId && serverById.has(localBook.syncId)) {
                serverBook = serverById.get(localBook.syncId);
            }

            // Fall back to title matching
            if (!serverBook) {
                const key = localBook.title.toLowerCase();
                if (serverByTitle.has(key) && !matchedServerIds.has(serverByTitle.get(key).id)) {
                    serverBook = serverByTitle.get(key);
                }
            }

            // Fall back to file size matching (handles renamed books)
            if (!serverBook) {
                const localSize = localFileSize(localBook);
                if (localSize > 0 && serverByFileSize.has(localSize) && !matchedServerIds.has(serverByFileSize.get(localSize).id)) {
                    serverBook = serverByFileSize.get(localSize);
                }
            }

            if (serverBook && !matchedServerIds.has(serverBook.id)) {
                matchedPairs.push({ localBook, serverBook });
                matchedServerIds.add(serverBook.id);
                matchedLocalIds.add(localBook.id);
            }
        }

        // --- Step 1: Update local metadata from server for matched books ---
        const toRefresh = []; // matched books whose file changed on the server
        for (const { localBook, serverBook } of matchedPairs) {
            const updates = {};

            if (!localBook.syncId) {
                updates.syncId = serverBook.id;
            }

            const refresh = fileRefresh(localBook, serverBook);
            if (refresh === 'adopt') {
                updates.fileHash = serverBook.file_hash;
            } else if (refresh === 'download' && replaceFileFn) {
                toRefresh.push({ localBook, serverBook });
            }

            if (serverBook.title && serverBook.title !== localBook.title) {
                updates.title = serverBook.title;
            }

            if (serverBook.author && serverBook.author !== localBook.author) {
                updates.author = serverBook.author;
            }

            if (serverBook.series && serverBook.series !== localBook.series) {
                updates.series = serverBook.series;
            }

            // Read-state is reconciled with the position in step 4, newest wins.

            if (!localBook.cover && serverBook.cover_path) {
                try {
                    const cover = await downloadCover(serverBook.id);
                    if (cover) {
                        updates.cover = cover;
                    }
                } catch { /* ignore */ }
            }

            if (Object.keys(updates).length > 0) {
                try {
                    await updateBookFn(localBook.id, updates);
                    results.updated++;
                } catch (err) {
                    results.errors.push(`Failed to update "${localBook.title}": ${err.message}`);
                }
            }

            // Upload local cover to server if server has no cover but local does
            if (localBook.cover && !serverBook.cover_path) {
                try {
                    await uploadCover(serverBook.id, localBook.cover);
                    results.coversUploaded++;
                } catch (err) {
                    results.errors.push(`Failed to upload cover for "${localBook.title}": ${err.message}`);
                }
            }
        }

        // --- Step 1b: Fetch again the books whose file changed on the server ---
        // The reading position stays: it is the same book, and a place that
        // lands a little off beats starting over.
        for (const [i, { localBook, serverBook }] of toRefresh.entries()) {
            const status = { step: 'download', index: i + 1, total: toRefresh.length, title: serverBook.title };
            onProgress({ ...status, loaded: 0, size: serverBook.file_size || 0 });
            try {
                const epubData = await downloadBook(serverBook.id, (loaded, size) =>
                    onProgress({ ...status, loaded, size: size || serverBook.file_size || 0 }));
                await replaceFileFn(localBook.id, epubData, serverBook.file_hash || null);
                results.refreshed++;
            } catch (err) {
                results.errors.push(`Failed to update the file of "${serverBook.title}": ${err.message}`);
            }
        }

        // --- Step 2: Download books that exist on server but not locally ---
        const toDownload = serverBooks.filter((b) => !matchedServerIds.has(b.id));
        for (const [i, serverBook] of toDownload.entries()) {
            const status = { step: 'download', index: i + 1, total: toDownload.length, title: serverBook.title };
            onProgress({ ...status, loaded: 0, size: serverBook.file_size || 0 });
            try {
                const epubData = await downloadBook(serverBook.id, (loaded, size) =>
                    onProgress({ ...status, loaded, size: size || serverBook.file_size || 0 }));
                const cover = await downloadCover(serverBook.id);

                await addBookFn({
                    title: serverBook.title,
                    author: serverBook.author || 'Unknown Author',
                    series: serverBook.series,
                    cover: cover,
                    data: epubData,
                    progress: serverBook.progress || 0,
                    lastRead: serverBook.last_read || null,
                    isRead: serverBook.is_read === 1,
                    // The server's own times, so this device never claims
                    // reading it didn't do.
                    progressAt: serverBook.progress_updated_at || null,
                    readAt: serverBook.read_updated_at || null,
                    syncId: serverBook.id,
                    fileHash: serverBook.file_hash || null,
                });

                results.downloaded++;
            } catch (err) {
                results.errors.push(`Failed to download "${serverBook.title}": ${err.message}`);
            }
        }

        // --- Step 3: Handle unmatched local books ---
        //
        // Deleting here is the destructive half of sync: deleteBookFn drops the
        // epub blob, the progress record and the locations cache. An empty (or
        // suspiciously small) server list is far more likely to mean the server
        // could not see its books volume than that the user deleted their
        // library, so refuse to mirror that emptiness. Without this, one boot
        // scan against an unmounted volume plus one Full Sync erases every
        // reading position on the device too.
        const previouslySynced = localBooks.filter((b) => b.syncId).length;
        const deletionsWouldBe = localBooks.filter(
            (b) => b.syncId && !matchedLocalIds.has(b.id)
        ).length;
        const wipingEverything = previouslySynced > 0 && deletionsWouldBe === previouslySynced;
        const skipDeletions = serverBooks.length === 0 || wipingEverything;

        if (skipDeletions && deletionsWouldBe > 0) {
            results.errors.push(
                `Skipped removing ${deletionsWouldBe} local book(s): the server reported ` +
                `${serverBooks.length} book(s), which would have deleted everything previously ` +
                'synced. Check the server can see its books folder, then sync again.'
            );
        }

        for (const localBook of localBooks) {
            if (matchedLocalIds.has(localBook.id)) continue;

            if (localBook.syncId) {
                // This book was previously synced but no longer exists on server → delete locally
                if (skipDeletions) continue;
                try {
                    await deleteBookFn(localBook.id);
                    results.deleted++;
                } catch (err) {
                    results.errors.push(`Failed to delete "${localBook.title}": ${err.message}`);
                }
            } else {
                // This book was added locally and never synced → upload to server
                onProgress({ step: 'upload', message: `Uploading "${localBook.title}"…` });
                try {
                    // The library list doesn't carry file contents; fetch this one.
                    const data = localBook.data || await getBookData(localBook.id);
                    if (!data) throw new Error('the book file is missing on this device');
                    const serverResult = await uploadBook(data, {
                        title: localBook.title,
                        author: localBook.author,
                        series: localBook.series || 'Uncategorized',
                        filename: `${localBook.title}.epub`,
                        cover: localBook.cover,
                    });

                    if (serverResult?.id) {
                        try {
                            await updateBookFn(localBook.id, {
                                syncId: serverResult.id,
                                fileHash: serverResult.file_hash || null,
                                ...(serverResult.series ? { series: serverResult.series } : {}),
                            });
                        } catch { /* ignore */ }
                        matchedPairs.push({ localBook, serverBook: serverResult });
                    }

                    results.uploaded++;
                } catch (err) {
                    results.errors.push(`Failed to upload "${localBook.title}": ${err.message}`);
                }
            }
        }

        // --- Step 4: Sync reading progress, both ways, newest wins ---
        // Send what this device has (with the times it was read); the server
        // keeps the newer side per book. Then take back whatever the server
        // ended up with that is newer than this device's.
        const progressUpdates = [];
        for (const { localBook, serverBook } of matchedPairs) {
            if (localBook.lastRead || localBook.isRead || localBook.readAt) {
                progressUpdates.push(toUpdate(localBook, serverBook.id));
            }
        }

        // Always call syncProgress (even with empty array) so we receive
        // the server's current state, including changes from other devices.
        onProgress({ step: 'progress', message: 'Syncing reading progress…' });
        const syncResult = await syncProgress(progressUpdates);

        for (const row of syncResult.progress || []) {
            const matched = matchedPairs.find((p) => p.serverBook.id === row.book_id);
            if (!matched) continue;
            try {
                const plan = planFromServer(matched.localBook, fromProgressRow(row));
                if (await applyPlan(matched.localBook, plan, updateProgressFn, updateBookFn)) {
                    results.progressSynced++;
                }
            } catch (err) {
                results.errors.push(`Failed to update "${matched.localBook.title}": ${err.message}`);
            }
        }

        return { synced: true, ...results };
    } catch (err) {
        return { synced: false, reason: err.message, ...results };
    }
}

/** Fetch the signed-in user's saved settings from the server. */
export async function getUserSettings() {
    const response = await syncFetch('/api/settings');
    return response.json();
}

/** Save per-user settings (RSVP multipliers, speed, tone) to the server. */
export async function saveUserSettings(settings, { keepalive = false } = {}) {
    const response = await syncFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
        keepalive,
    });
    return response.json();
}
