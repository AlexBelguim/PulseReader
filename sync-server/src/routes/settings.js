import { Router } from 'express';

const MULTIPLIER_BOUNDS = {
    sentenceEndMultiplier: [1, 5],
    clauseMultiplier: [1, 4],
    dashMultiplier: [1, 3],
    nameMultiplier: [1, 3],
    longWordMultiplier: [1, 1.5],
    titleMultiplier: [1, 6],
};

const VALID_TONES = new Set(['bright', 'soft', 'dim']);

/**
 * Validate and clamp per-user reader/RSVP settings, merging partial updates onto
 * `existing`. Unrecognized keys are dropped so only bounded preferences persist.
 *
 * @param {object} raw
 * @param {object} [existing={}]
 * @returns {object}
 */
export function sanitizeUserSettings(raw, existing = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const prev = existing && typeof existing === 'object' ? existing : {};
    const next = { ...prev };

    if (src.rsvpMultipliers && typeof src.rsvpMultipliers === 'object') {
        const prevMult = prev.rsvpMultipliers && typeof prev.rsvpMultipliers === 'object'
            ? prev.rsvpMultipliers
            : {};
        const merged = { ...prevMult };
        for (const [key, [min, max]] of Object.entries(MULTIPLIER_BOUNDS)) {
            if (src.rsvpMultipliers[key] === undefined) continue;
            const n = Number(src.rsvpMultipliers[key]);
            if (Number.isFinite(n)) {
                merged[key] = Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
            }
        }
        next.rsvpMultipliers = merged;
    }

    if (src.rsvpSpeed !== undefined) {
        const wpm = Number(src.rsvpSpeed);
        if (Number.isFinite(wpm)) {
            next.rsvpSpeed = Math.round(Math.min(1000, Math.max(50, wpm)));
        }
    }

    if (src.rsvpTone !== undefined && VALID_TONES.has(src.rsvpTone)) {
        next.rsvpTone = src.rsvpTone;
    }

    return next;
}

function parseSettingsJson(raw) {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

/** Per-user persisted settings (`/api/settings`). */
export function settingsRouter(db) {
    const router = Router();

    router.get('/', (req, res) => {
        try {
            const row = db.prepare(
                'SELECT settings_json, updated_at FROM user_settings WHERE user_id = ?'
            ).get(req.user.id);
            if (!row) {
                return res.json({ settings: {}, updated_at: null });
            }
            res.json({
                settings: parseSettingsJson(row.settings_json),
                updated_at: row.updated_at || null,
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    router.put('/', (req, res) => {
        try {
            const incoming = req.body?.settings !== undefined ? req.body.settings : req.body;
            if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
                return res.status(400).json({ error: 'Expected settings object' });
            }

            const existingRow = db.prepare(
                'SELECT settings_json FROM user_settings WHERE user_id = ?'
            ).get(req.user.id);
            const existing = parseSettingsJson(existingRow?.settings_json);
            const merged = sanitizeUserSettings(incoming, existing);
            const json = JSON.stringify(merged);

            db.prepare(`
                INSERT INTO user_settings (user_id, settings_json, updated_at)
                VALUES (?, ?, datetime('now'))
                ON CONFLICT(user_id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = datetime('now')
            `).run(req.user.id, json);

            const saved = db.prepare(
                'SELECT settings_json, updated_at FROM user_settings WHERE user_id = ?'
            ).get(req.user.id);

            res.json({
                settings: parseSettingsJson(saved?.settings_json),
                updated_at: saved?.updated_at || null,
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    return router;
}
