// Client side of "most recent reading wins": what Pull / Full Sync take from
// the server for one book. The plane case is the reason this exists.
import { exchangeProgress, fileRefresh, getServerStatus, isNewer, planFromServer, pushProgress, updatesToSend } from '../src/services/syncService.js';

const results = [];
const check = (n, pass, detail = '') => results.push({ n, pass, detail });
const at = (h) => new Date(Date.UTC(2026, 9, 13, h)).toISOString();

// Times
check('a later time is newer', isNewer(at(12), at(10)));
check('an earlier time is not', !isNewer(at(10), at(12)));
check('anything known beats unknown', isNewer(at(1), null));
check('unknown never wins', !isNewer(null, at(1)) && !isNewer(undefined, null));
check('old server format is read as UTC', isNewer('2026-10-13 12:00:01', at(12)) && !isNewer('2026-10-13 11:59:59', at(12)));

// The plane: the server has the tablet's 40% from 10:00; the phone read
// offline to 55% at 12:00 and presses Pull first after landing.
const phone = { lastRead: 'cfi-55', progress: 0.55, progressAt: at(12), isRead: false, readAt: null };
const server = { location: 'cfi-40', progress: 0.4, updatedAt: at(10), isRead: false, readAt: null };
let plan = planFromServer(phone, server);
check('Pull after a flight keeps the reading done offline', plan.position === null && plan.read === null, JSON.stringify(plan));

// The other way round: the tablet read later than the phone.
plan = planFromServer(phone, { ...server, location: 'cfi-70', progress: 0.7, updatedAt: at(13) });
check('a newer position from another device is taken', plan.position?.cfi === 'cfi-70' && plan.position.at === at(13));

// Re-reading: the server has 60% from 09:00, the phone went back to 30% at 11:00.
plan = planFromServer({ lastRead: 'cfi-30', progress: 0.3, progressAt: at(11) }, { location: 'cfi-60', progress: 0.6, updatedAt: at(9) });
check('going back to re-read is not undone', plan.position === null);

// A book this device never opened takes the server's position.
plan = planFromServer({ lastRead: null, progressAt: null }, server);
check('a never-opened book takes the server position', plan.position?.cfi === 'cfi-40');

// A read-state-only row (no position) never touches the position.
plan = planFromServer(phone, { location: null, progress: 0, updatedAt: null, isRead: true, readAt: at(14) });
check('read-state rows leave the position alone', plan.position === null && plan.read?.isRead === true);

// Read flag: unread offline at 15:00 beats "read" from 14:00 on the server.
plan = planFromServer({ isRead: false, readAt: at(15) }, { isRead: true, readAt: at(14) });
check('marking unread offline survives Pull', plan.read === null);
plan = planFromServer({ isRead: false, readAt: at(13) }, { isRead: true, readAt: at(14) });
check('a newer "read" from another device is taken', plan.read?.isRead === true);

// Servers from before read-state had a time: "read" stays sticky.
plan = planFromServer({ isRead: false, readAt: null }, { isRead: true, readAt: null });
check('legacy server "read" still applies to an untouched book', plan.read?.isRead === true);
plan = planFromServer({ isRead: false, readAt: at(1) }, { isRead: true, readAt: null });
check('but not over a flag changed on this device', plan.read === null);

// A book replaced on the server: Full Sync fetches the file again.
const onServer = { id: 's1', file_hash: 'new', file_size: 2000 };
check('a changed file is fetched again', fileRefresh({ syncId: 's1', fileHash: 'old', fileSize: 1000 }, onServer) === 'download');
check('the same file is left alone', fileRefresh({ syncId: 's1', fileHash: 'new', fileSize: 2000 }, onServer) === null);
check('same size, new hash: still fetched', fileRefresh({ syncId: 's1', fileHash: 'old', fileSize: 2000 }, onServer) === 'download');
// Books synced before the hash was remembered have only their size to go on.
check('an older synced book with another size is fetched', fileRefresh({ syncId: 's1', fileSize: 1000 }, onServer) === 'download');
check('an older synced book of the same size takes the hash', fileRefresh({ syncId: 's1', fileSize: 2000 }, onServer) === 'adopt');
// Imported here and only now matched by title: its own file stays.
check('a book imported on this device keeps its file', fileRefresh({ fileSize: 1000 }, onServer) === 'adopt');
check('a server without hashes changes nothing', fileRefresh({ syncId: 's1', fileHash: 'old', fileSize: 2000 }, { id: 's1', file_size: 2000 }) === null);

// ---- Automatic exchange (services/autoSync) ----
//
// What it sends: only books this device has from the server, and only ones it
// knows something about. A book never opened here must not be sent as "0%".
const library = [
    { id: 1, syncId: 's1', title: 'Read here', lastRead: 'cfi-a', progress: 0.3, progressAt: at(9) },
    { id: 2, syncId: 's2', title: 'Never opened' },
    { id: 3, title: 'Imported, not on the server', lastRead: 'cfi-x', progress: 0.5, progressAt: at(9) },
    { id: 4, syncId: 's4', title: 'Marked read', isRead: true, readAt: at(8) },
];
const sent = updatesToSend(library);
check('auto: sends linked books with something to say', sent.map((u) => u.book_id).join() === 's1,s4', JSON.stringify(sent));
check('auto: a position goes with the time it was read', sent[0].location === 'cfi-a' && sent[0].updated_at === at(9));
check('auto: after a page turn only that book is sent', updatesToSend(library, [4]).map((u) => u.book_id).join() === 's4');
check('auto: a book not on the server is never sent', updatesToSend(library, [3]).length === 0);

// The exchange itself, against a stand-in server.
globalThis.document = { baseURI: 'http://reader.test/' };
const withServer = async (rows, run) => {
    const calls = [];
    globalThis.fetch = async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body), keepalive: options.keepalive });
        return { ok: true, json: async () => ({ success: true, progress: rows }) };
    };
    return { result: await run(), calls };
};
const applied = [];
const fns = {
    updateProgressFn: async (id, cfi, progress, when) => applied.push({ id, cfi, progress, when }),
    updateBookFn: async (id, updates) => applied.push({ id, ...updates }),
};

{
    // The PC read on to 60% at 14:00; this phone last read 30% at 09:00.
    applied.length = 0;
    const rows = [{ book_id: 's1', location: 'cfi-pc', progress: 0.6, updated_at: at(14), is_read: 0, read_updated_at: null }];
    const { result, calls } = await withServer(rows, () => exchangeProgress(library, fns));
    check('auto: nothing is forced onto the server', calls.length === 1 && calls[0].body.force === false && calls[0].url.endsWith('/api/sync/progress'));
    check('auto: the newer position from the other device is taken', applied.length === 1 && applied[0].cfi === 'cfi-pc' && applied[0].when === at(14), JSON.stringify(applied));
    check('auto: and reported, with where this device was', result.moved.length === 1 && result.moved[0].bookId === 1
        && result.moved[0].from.cfi === 'cfi-a' && result.moved[0].to.cfi === 'cfi-pc', JSON.stringify(result.moved));
}
{
    // The phone read offline at 15:00; the server still has the PC's 14:00.
    applied.length = 0;
    const offline = [{ ...library[0], lastRead: 'cfi-phone', progress: 0.7, progressAt: at(15) }];
    const rows = [{ book_id: 's1', location: 'cfi-pc', progress: 0.6, updated_at: at(14), is_read: 0, read_updated_at: null }];
    const { result } = await withServer(rows, () => exchangeProgress(offline, fns));
    check('auto: reading done offline is kept over an older server position', applied.length === 0 && result.moved.length === 0 && result.sent === 1);
}
{
    // A page turned while the request was in flight: the reply is compared
    // with where the reader is now, not where they were when it left.
    applied.length = 0;
    const rows = [{ book_id: 's1', location: 'cfi-pc', progress: 0.6, updated_at: at(14), is_read: 0, read_updated_at: null }];
    const currentOf = async (book) => ({ ...book, lastRead: 'cfi-just-now', progress: 0.31, progressAt: at(16) });
    const { result } = await withServer(rows, () => exchangeProgress(library, { ...fns, currentOf }));
    check('auto: a page turned during the request is not undone', applied.length === 0 && result.moved.length === 0, JSON.stringify(applied));
}
{
    // Same place, newer time (the other device opened the book on that page).
    applied.length = 0;
    const rows = [{ book_id: 's1', location: 'cfi-a', progress: 0.3, updated_at: at(14), is_read: 0, read_updated_at: null }];
    const { result } = await withServer(rows, () => exchangeProgress(library, fns));
    check('auto: the same position with a newer time moves nothing on screen', result.moved.length === 0 && result.changed === 1);
}
{
    // Marked read on the other device.
    applied.length = 0;
    const rows = [{ book_id: 's1', location: 'cfi-a', progress: 0.3, updated_at: at(9), is_read: 1, read_updated_at: at(13) }];
    const { result } = await withServer(rows, () => exchangeProgress(library, fns));
    check('auto: a read flag set elsewhere arrives too', applied.length === 1 && applied[0].isRead === true && result.moved.length === 0, JSON.stringify(applied));
}
{
    applied.length = 0;
    const rows = [{ book_id: 's9', location: 'cfi-z', progress: 0.9, updated_at: at(14), is_read: 0, read_updated_at: null }];
    const { result, calls } = await withServer(rows, () => exchangeProgress(library, { ...fns, only: [1], keepalive: true }));
    check('auto: a book this device does not have is ignored', applied.length === 0 && result.changed === 0);
    check('auto: the request can outlive the page', calls[0].keepalive === true && calls[0].body.progress.length === 1);
}

// ---- Push with and without uploading new local books ----
{
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
        requests.push({ url, method: options.method || 'GET', body: options.body });
        if (url.endsWith('/health')) {
            return { ok: true, json: async () => ({ status: 'ok', app: 'pulsereader', version: '1.0.0' }) };
        }
        if (url.endsWith('/api/auth/me')) {
            return { ok: true, json: async () => ({ authenticated: true, user: { username: 'reader', role: 'admin' } }) };
        }
        if (url.endsWith('/api/sync/status')) {
            return { ok: true, json: async () => ({ books: [] }) };
        }
        if (url.endsWith('/api/books')) {
            return { ok: true, json: async () => ({ id: 'srv-new-1', file_hash: 'hash-new-1', series: 'Fantasy' }) };
        }
        if (url.endsWith('/api/sync/progress')) {
            return { ok: true, json: async () => ({ success: true, progress: [] }) };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };
    await getServerStatus();

    const newLocalBooks = [{
        id: 10,
        title: 'Way of Kings',
        author: 'Brandon Sanderson',
        series: 'Stormlight',
        data: new Uint8Array([1, 2, 3, 4]).buffer,
        cover: new Blob(['png-bytes'], { type: 'image/png' }),
        lastRead: 'cfi-start',
        progress: 0.15,
        progressAt: at(12),
    }];

    requests.length = 0;
    const bookUpdatesNoUpload = [];
    const noUploadRes = await pushProgress(newLocalBooks, async (id, u) => bookUpdatesNoUpload.push({ id, ...u }));
    check('push (default): does not upload new local books',
        noUploadRes.synced === true && noUploadRes.uploaded === 0 && !requests.some((r) => r.url.endsWith('/api/books')));

    requests.length = 0;
    const bookUpdates = [];
    const uploadRes = await pushProgress(
        newLocalBooks,
        async (id, u) => bookUpdates.push({ id, ...u }),
        { uploadNewBooks: true }
    );
    const uploadCall = requests.find((r) => r.url.endsWith('/api/books') && r.method === 'POST');
    const fd = uploadCall?.body;
    const epubEntry = fd?.get('epub');
    const coverEntry = fd?.get('cover');
    const progressCall = requests.find((r) => r.url.endsWith('/api/sync/progress'));
    const sentProgress = progressCall ? JSON.parse(progressCall.body) : null;

    check('push (uploadNewBooks): uploads unsynced local book with FormData metadata',
        uploadRes.synced === true && uploadRes.uploaded === 1 && uploadRes.pushed === 1
        && fd?.get('series') === 'Stormlight' && fd?.get('title') === 'Way of Kings'
        && epubEntry?.name?.endsWith('.epub') && coverEntry?.name === 'cover.png');
    check('push (uploadNewBooks): persists returned syncId, fileHash, and series',
        bookUpdates.length === 1 && bookUpdates[0].syncId === 'srv-new-1'
        && bookUpdates[0].fileHash === 'hash-new-1' && bookUpdates[0].series === 'Fantasy');
    check('push (uploadNewBooks): pushes progress for newly uploaded book',
        sentProgress?.force === true && sentProgress?.progress?.[0]?.book_id === 'srv-new-1');
}

for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.n}${r.pass ? '' : `  (${r.detail})`}`);
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
