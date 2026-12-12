import { useState, useEffect, useCallback, useRef } from 'react';
import { fontFaceCss, READER_FONTS } from '../utils/fonts';
import { DEFAULT_RSVP_MULTIPLIERS, sanitizeRsvpMultipliers } from '../utils/rsvpTiming';
import {
    currentUser,
    getLastUser,
    getServerStatus,
    getUserSettings,
    isServerConnected,
    saveUserSettings,
} from '../services/syncService';

const STORAGE_KEY = 'rsvp-reader-settings';
const SAVE_DEBOUNCE_MS = 400;

const defaultSettings = {
    // EPUB/Reading Settings
    viewMode: 'paginated', // 'scrollable' | 'paginated'
    colorTheme: 'oled', // 'oled' | 'night' | 'sepia' | 'light'
    fontType: 'system', // 'system' | 'georgia' | 'inter' | 'literata' | 'comfortaa' | 'opendyslexic'
    fontSize: 100, // 50-200 (percentage)
    fontWeight: 400, // 300-700
    lineSpacing: 150, // 80-200 (percentage)
    textAlignment: 'original', // 'original' | 'left' | 'justify'
    twoPageLayout: false,
    pageMargins: true,
    // One sentence per line, in books whose sentences are marked (docs/reading-markers.md):
    // 'auto' (when lines are short: a phone, a big font) | 'on' | 'off'
    sentenceLines: 'auto',

    // RSVP Settings
    rsvpSpeed: 300, // WPM 100-1000
    rsvpTone: 'bright', // 'bright' | 'soft' | 'dim' -- word + red letter brightness
    rsvpMultipliers: { ...DEFAULT_RSVP_MULTIPLIERS },
    trainingMode: false,
};

function storageKeyForUser(username) {
    return username ? `${STORAGE_KEY}:${username.toLowerCase()}` : STORAGE_KEY;
}

function readStoredSettings(username) {
    try {
        const userKey = storageKeyForUser(username);
        let raw = localStorage.getItem(userKey);
        if (!raw && username) {
            raw = localStorage.getItem(STORAGE_KEY);
        }
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                ...defaultSettings,
                ...parsed,
                rsvpMultipliers: sanitizeRsvpMultipliers(parsed?.rsvpMultipliers),
            };
        }
    } catch (e) {
        console.warn('Failed to load settings from localStorage:', e);
    }
    return {
        ...defaultSettings,
        rsvpMultipliers: { ...DEFAULT_RSVP_MULTIPLIERS },
    };
}

function writeStoredSettings(username, settings) {
    try {
        localStorage.setItem(storageKeyForUser(username), JSON.stringify(settings));
    } catch (e) {
        console.warn('Failed to save settings to localStorage:', e);
    }
}

function hasCustomMultipliers(multipliers) {
    return Object.keys(DEFAULT_RSVP_MULTIPLIERS).some(
        (k) => multipliers?.[k] !== DEFAULT_RSVP_MULTIPLIERS[k]
    );
}

const themes = {
    oled: {
        background: '#000000',
        text: '#ffffff',
        link: '#ff6b6b',
    },
    night: {
        background: '#121212',
        text: '#e0e0e0',
        link: '#64b5f6',
    },
    sepia: {
        background: '#f4ecd8',
        text: '#5b4636',
        link: '#8b6914',
    },
    light: {
        background: '#ffffff',
        text: '#1a1a1a',
        link: '#0066cc',
    },
};

const fontFamilies = {
    system: 'system-ui, -apple-system, sans-serif',
    georgia: 'Georgia, serif',
    inter: "'Inter', system-ui, sans-serif",
    literata: "'Literata', Georgia, serif",
    comfortaa: "'Comfortaa', system-ui, sans-serif",
    opendyslexic: "'OpenDyslexic', system-ui, sans-serif",
};

// A sentence the book has marked, and the class the reader puts on <body>
// when each one should start on its own line.
export const SENTENCE_CLASS = 'pr-s';
export const SENTENCE_LINES_CLASS = 'pr-sentence-lines';

// Fewer characters than this on a line and a paragraph turns into a dense
// block: a sentence wraps three or four times and the next one starts
// mid-line. That is when 'auto' gives each sentence a line of its own. Every
// phone held upright is under it at the normal font size (430px wide gives
// about 45), a tablet only with a large font.
const SHORT_LINE_CHARS = 50;

/**
 * Whether sentences get a line each, for these settings on a screen this wide.
 *
 * @param {object} settings reader settings
 * @param {number} viewportWidth CSS px
 * @returns {boolean}
 */
export function wantsSentenceLines(settings, viewportWidth) {
    if (settings.sentenceLines === 'on') return true;
    if (settings.sentenceLines !== 'auto') return false;
    // epub.js lays two pages side by side from 800px up.
    const columns = settings.twoPageLayout && viewportWidth >= 800 ? 2 : 1;
    const textWidth = viewportWidth / columns - (settings.pageMargins ? 40 : 0) - 32;
    // About half an em a character, at 16px for 100%.
    const charWidth = 16 * (settings.fontSize / 100) * 0.5;
    return textWidth / charWidth < SHORT_LINE_CHARS;
}

export const useReaderSettings = () => {
    const initialUsername = currentUser()?.username || getLastUser() || null;
    const activeUserRef = useRef(initialUsername);
    const [settings, setSettings] = useState(() => readStoredSettings(initialUsername));
    const settingsRef = useRef(settings);
    const localDirtyRef = useRef(false);
    const pendingPayloadRef = useRef(null);
    const saveTimerRef = useRef(null);

    useEffect(() => {
        settingsRef.current = settings;
        writeStoredSettings(activeUserRef.current, settings);
    }, [settings]);

    const flushServerSave = useCallback(({ keepalive = false } = {}) => {
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        const payload = pendingPayloadRef.current;
        if (!payload) return;
        pendingPayloadRef.current = null;
        if (isServerConnected()) {
            saveUserSettings(payload, { keepalive }).catch(() => {});
        }
    }, []);

    const queueServerSave = useCallback((nextSettings) => {
        pendingPayloadRef.current = {
            rsvpMultipliers: nextSettings.rsvpMultipliers,
            rsvpSpeed: nextSettings.rsvpSpeed,
            rsvpTone: nextSettings.rsvpTone,
        };
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
        }
        saveTimerRef.current = setTimeout(() => {
            flushServerSave();
        }, SAVE_DEBOUNCE_MS);
    }, [flushServerSave]);

    useEffect(() => {
        let cancelled = false;

        async function syncFromServer() {
            try {
                let user = isServerConnected() ? currentUser() : null;
                if (!user) {
                    const status = await getServerStatus();
                    user = status.authenticated ? status.user : null;
                }
                if (cancelled || !user?.username) return;

                activeUserRef.current = user.username;
                const localForUser = readStoredSettings(user.username);
                const remote = await getUserSettings();
                if (cancelled) return;

                const serverSettings = remote?.settings && typeof remote.settings === 'object'
                    ? remote.settings
                    : {};

                if (!localDirtyRef.current) {
                    const merged = {
                        ...localForUser,
                        rsvpMultipliers: serverSettings.rsvpMultipliers
                            ? sanitizeRsvpMultipliers(serverSettings.rsvpMultipliers, localForUser.rsvpMultipliers)
                            : localForUser.rsvpMultipliers,
                        ...(Number.isFinite(Number(serverSettings.rsvpSpeed))
                            ? { rsvpSpeed: Math.round(Math.min(1000, Math.max(50, Number(serverSettings.rsvpSpeed)))) }
                            : {}),
                        ...(serverSettings.rsvpTone ? { rsvpTone: serverSettings.rsvpTone } : {}),
                    };
                    writeStoredSettings(user.username, merged);
                    settingsRef.current = merged;
                    setSettings(merged);

                    if (!serverSettings.rsvpMultipliers && hasCustomMultipliers(localForUser.rsvpMultipliers)) {
                        saveUserSettings({
                            rsvpMultipliers: localForUser.rsvpMultipliers,
                            rsvpSpeed: localForUser.rsvpSpeed,
                            rsvpTone: localForUser.rsvpTone,
                        }).catch(() => {});
                    }
                }
            } catch {
                // Offline or unauthenticated; per-user localStorage still holds settings.
            }
        }

        syncFromServer();

        const onPageHide = () => flushServerSave({ keepalive: true });
        const onVisibility = () => {
            if (document.visibilityState === 'hidden') flushServerSave({ keepalive: true });
        };
        window.addEventListener('pagehide', onPageHide);
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            cancelled = true;
            window.removeEventListener('pagehide', onPageHide);
            document.removeEventListener('visibilitychange', onVisibility);
            flushServerSave({ keepalive: true });
        };
    }, [flushServerSave]);

    const updateSetting = useCallback((key, value) => {
        const nextValue = key === 'rsvpMultipliers' ? sanitizeRsvpMultipliers(value) : value;
        const next = { ...settingsRef.current, [key]: nextValue };
        settingsRef.current = next;
        setSettings(next);
        if (key === 'rsvpMultipliers' || key === 'rsvpSpeed' || key === 'rsvpTone') {
            localDirtyRef.current = true;
            queueServerSave(next);
        }
    }, [queueServerSave]);

    const resetSettings = useCallback(() => {
        const next = {
            ...defaultSettings,
            rsvpMultipliers: { ...DEFAULT_RSVP_MULTIPLIERS },
        };
        settingsRef.current = next;
        localDirtyRef.current = true;
        setSettings(next);
        queueServerSave(next);
    }, [queueServerSave]);

    // Get current theme colors
    const themeColors = themes[settings.colorTheme] || themes.night;

    // Get current font family
    const fontFamily = fontFamilies[settings.fontType] || fontFamilies.system;

    // Generate CSS to inject into epub iframe
    const getEpubStyles = useCallback(() => {
        const theme = themes[settings.colorTheme] || themes.night;
        const font = fontFamilies[settings.fontType] || fontFamilies.system;

        let alignment = '';
        if (settings.textAlignment === 'left') {
            alignment = 'text-align: left !important;';
        } else if (settings.textAlignment === 'justify') {
            alignment = 'text-align: justify !important;';
        }

        return `
      ${fontFaceCss(READER_FONTS, 'block')}

      html, body {
        background-color: ${theme.background} !important;
        color: ${theme.text} !important;
        font-family: ${font} !important;
        font-size: ${settings.fontSize}% !important;
        font-weight: ${settings.fontWeight} !important;
        line-height: ${settings.lineSpacing}% !important;
        ${alignment}
        -webkit-font-smoothing: antialiased !important;
        transition: background-color 0.3s ease, color 0.3s ease !important;
      }
      
      * {
        color: inherit !important;
        font-family: inherit !important;
      }
      
      p, div, span, li, td, th, h1, h2, h3, h4, h5, h6 {
        color: ${theme.text} !important;
        line-height: ${settings.lineSpacing}% !important;
        ${alignment}
      }
      
      a {
        color: ${theme.link} !important;
      }
      
      img {
        max-width: 100% !important;
        height: auto !important;
      }
      
      /* One sentence per line. Only in books that mark their sentences,
         and only while the reader has put the class on <body>. */
      body.${SENTENCE_LINES_CLASS} .${SENTENCE_CLASS} {
        display: block !important;
        text-indent: 0 !important;
        margin: 0 !important;
        /* Padding, not margin: a margin is dropped where a paragraph runs
           over to the next page, and the gap went missing at the top. */
        padding: 0 0 0.45em !important;
      }

      /* Selection styling */
      ::selection {
        background: rgba(100, 181, 246, 0.3) !important;
        color: ${theme.text} !important;
      }
    `;
    }, [settings]);

    return {
        settings,
        updateSetting,
        resetSettings,
        themeColors,
        fontFamily,
        getEpubStyles,
        themes,
        fontFamilies,
    };
};

export { defaultSettings, themes, fontFamilies };
