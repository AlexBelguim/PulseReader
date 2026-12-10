import { homeGuard } from './home-guard.mjs';

/**
 * Signing in with Home's login (HOME_LOGIN=1, where PulseReader is hosted beside Home on the NAS).
 *
 * home-guard.mjs is a copy of Home's guard/home-guard.mjs. Home is where the home's people sign in for every app;
 * who has PulseReader, and whether as a user or an admin, is set there under People. PulseReader then has no
 * password, sign-in form or account management of its own: a browser carries Home's cookie, and Home says whose it
 * is. The API_KEY header for scripts stays as it was.
 *
 * Each person on Home is one account here (users.home_id), so reading and listening progress, kept per account
 * number, stays theirs: on a first visit Home's admin takes over the admin account that was here, anyone else the
 * account of their own name, else a new one. The name and the role follow Home; a name it had before is kept in
 * users.former_name, so a device that last synced under the old name knows it is still the same person.
 *
 * The guard also refuses a request for a name that isn't PulseReader's (DNS rebinding) and a POST from another
 * site's page, and answers its own pages: /_home/login?to=, /_home/logout, /_home/me.
 */
export const HOME_LOGIN = process.env.HOME_LOGIN === '1';

export function homeLogin(db) {
    if (!HOME_LOGIN) return null;
    for (const col of ['home_id', 'former_name']) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = ?").get(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} TEXT`);
    }
    // Nothing is refused by the guard for want of a sign-in: /api checks it (middleware/auth.js). The page itself and
    // its files stay open, so the installed app opens offline and shows its own Sign in button.
    const guard = homeGuard({
        app: 'pulsereader',
        needs: () => 0,
        hosts: ['booklib.apsonater.win', ...(process.env.LOGIN_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)],
    });

    const roleOf = (rank) => (rank >= 2 ? 'admin' : 'user');
    const freeName = (name, mine) => {
        const base = String(name).trim().slice(0, 40) || 'reader';
        for (let n = 1; ; n++) {
            const candidate = n === 1 ? base : `${base} ${n}`;
            const row = db.prepare('SELECT id FROM users WHERE username = ?').get(candidate);
            if (!row || row.id === mine) return candidate;
        }
    };

    /** The account of someone signed in on Home who has PulseReader: the full users row, as req.user always was. */
    const accountOf = db.transaction((person, rank) => {
        let u = db.prepare('SELECT * FROM users WHERE home_id = ?').get(person.id);
        if (!u) {
            const claim = (id) => db.prepare('UPDATE users SET home_id = ? WHERE id = ? AND home_id IS NULL').run(person.id, id).changes > 0;
            const firstAdmin = person.admin && !db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND home_id IS NOT NULL").get()
                && db.prepare("SELECT id FROM users WHERE role = 'admin' AND home_id IS NULL ORDER BY id LIMIT 1").get();
            const sameName = db.prepare('SELECT id FROM users WHERE username = ? AND home_id IS NULL').get(person.name);
            if (!(firstAdmin && claim(firstAdmin.id)) && !(sameName && claim(sameName.id))) {
                // no password works on it: there is no sign-in here to try one on
                db.prepare("INSERT INTO users (username, password_hash, role, home_id) VALUES (?, '!home', ?, ?)")
                    .run(freeName(person.name), roleOf(rank), person.id);
            }
            u = db.prepare('SELECT * FROM users WHERE home_id = ?').get(person.id);
            console.log(`[login] ${person.name} is account ${u.id} (${u.username})`);
        }
        const name = u.username === person.name ? u.username : freeName(person.name, u.id);
        if (name !== u.username || u.role !== roleOf(rank)) {
            db.prepare('UPDATE users SET username = ?, role = ?, former_name = CASE WHEN username != ? THEN username ELSE former_name END WHERE id = ?')
                .run(name, roleOf(rank), name, u.id);
            u = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
        }
        return u;
    });

    return {
        /** Express, before everything: who Home says is signed in, as req.home. */
        middleware: (req, res, next) => {
            guard(req, res).then((who) => {
                if (!who) return;
                req.home = who;
                next();
            }, next);
        },
        /** The users row of whoever Home says this is, or null (nobody, or not given PulseReader). */
        userOf: (req) => (req.home?.user && req.home.rank ? accountOf(req.home.user, req.home.rank) : null),
    };
}
