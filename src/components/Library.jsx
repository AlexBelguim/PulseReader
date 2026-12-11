import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import ePub from 'epubjs';
import {
    BookOpen,
    Plus,
    Trash2,
    AlertCircle,
    Server,
    ArrowLeft,
    Check,
    BookMarked,
    Edit3,
    ImagePlus,
    User,
    Headphones,
} from 'lucide-react';
import {
    getBooks,
    addBook,
    deleteBook,
    updateBook,
    toggleBookRead,
    requestPersistentStorage,
    getBookData,
} from '../services/db';
import {
    getServerStatus,
    isServerConnected,
    pushBookState,
    renameSeries,
    updateServerBook,
    uploadBook,
} from '../services/syncService';
import { onPositionsSynced, syncNow } from '../services/autoSync';
import SyncSettings from './SyncSettings';
import AudioLibrary from './AudioLibrary';
import { listAudiobooks } from '../services/audiobooks';

const VIEW_KEY = 'pulsereader-library-view';
const readView = () => {
    try { return localStorage.getItem(VIEW_KEY) === 'audio' ? 'audio' : 'books'; } catch { return 'books'; }
};

const Library = () => {
    const navigate = useNavigate();
    const fileInputRef = useRef(null);
    const seriesFileInputRef = useRef(null);
    const coverInputRef = useRef(null);
    const [books, setBooks] = useState([]);
    const [loading, setLoading] = useState(true);
    const [importing, setImporting] = useState(false);
    const [deleteConfirm, setDeleteConfirm] = useState(null);
    const [showSyncSettings, setShowSyncSettings] = useState(false);
    const [selectedSeries, setSelectedSeries] = useState(null);
    const [editingSeries, setEditingSeries] = useState(null);
    const [seriesInput, setSeriesInput] = useState('');
    const [coverUploadTarget, setCoverUploadTarget] = useState(null); // book id for cover upload
    const [renamingSeriesName, setRenamingSeriesName] = useState(null); // series name being renamed
    const [renameSeriesInput, setRenameSeriesInput] = useState('');
    const [editingAuthor, setEditingAuthor] = useState(null); // book id for author edit
    const [authorInput, setAuthorInput] = useState('');
    const [serverStatus, setServerStatus] = useState({ available: false, authenticated: false });
    const [actionError, setActionError] = useState(null);
    // Audiobooks stream from the server, so they're only here when signed in.
    const [audiobooks, setAudiobooks] = useState([]);
    const [view, setViewState] = useState(readView);
    const setView = (next) => {
        setViewState(next);
        try { localStorage.setItem(VIEW_KEY, next); } catch { /* ignore */ }
    };
    const showAudio = view === 'audio' && audiobooks.length > 0;

    // Find out whether this copy is served by a PulseReader server, and if so
    // whether we're signed in. The library works locally either way.
    useEffect(() => {
        getServerStatus().then(setServerStatus);
    }, []);

    const loadAudiobooks = () => {
        listAudiobooks().then(setAudiobooks).catch(() => setAudiobooks([]));
    };
    useEffect(() => {
        if (serverStatus.authenticated) loadAudiobooks();
        else setAudiobooks([]);
    }, [serverStatus.authenticated]);

    const setAudioProgress = (id, progress) => {
        setAudiobooks((prev) => prev.map((b) => (b.id === id ? { ...b, progress } : b)));
    };

    // Series and author live on the server, and only admins may change them
    // there. Offline, or with no server at all, the library is yours to edit.
    const canEditLibrary = !serverStatus.authenticated || serverStatus.user?.role === 'admin';

    const showActionError = (message) => {
        setActionError(message);
        setTimeout(() => setActionError(null), 5000);
    };

    // Load books from IndexedDB
    useEffect(() => {
        const loadBooks = async () => {
            try {
                const storedBooks = await getBooks();
                setBooks(storedBooks.reverse());
                // Libraries downloaded before the app asked for persistent
                // storage get protected too.
                if (storedBooks.length) requestPersistentStorage();
                // Extract covers for books that are missing them
                extractMissingCovers(storedBooks);
            } catch (err) {
                console.error('Failed to load books:', err);
            } finally {
                setLoading(false);
            }
        };
        loadBooks();
    }, []);

    // Positions that came in from another device: show them on the covers.
    useEffect(() => onPositionsSynced(() => {
        getBooks().then((stored) => setBooks(stored.reverse())).catch(() => {});
    }), []);

    // Signed in (now, or already when the app opened): exchange positions.
    useEffect(() => {
        if (serverStatus.authenticated) syncNow({ all: true });
    }, [serverStatus.authenticated]);

    // Extract covers and metadata from epub without console error spam
    const extractFromEpubZip = async (arrayBuffer) => {
        const result = { cover: null, author: null };

        // Temporarily suppress console.error to hide epubjs internal errors
        const originalError = console.error;
        const originalWarn = console.warn;
        console.error = () => {};
        console.warn = () => {};

        let book = null;
        try {
            book = ePub(arrayBuffer);
            await book.ready;

            // Get metadata
            try {
                const metadata = await book.loaded.metadata;
                if (metadata?.creator) result.author = metadata.creator;
            } catch { /* ignore */ }

            // Get cover
            try {
                const coverPath = await book.loaded.cover;
                if (coverPath && book.archive) {
                    const coverBlob = await book.archive.getBlob(coverPath);
                    if (coverBlob && coverBlob.size > 100) {
                        result.cover = coverBlob;
                    }
                }
            } catch { /* ignore */ }
        } catch {
            // book.ready failed - some epubs can't be parsed
        } finally {
            console.error = originalError;
            console.warn = originalWarn;
            if (book) {
                try { book.destroy(); } catch { /* ignore */ }
            }
        }

        return result;
    };

    // Extract covers from epub data for books that don't have covers
    const extractMissingCovers = async (bookList) => {
        // Each book is looked at once. Books whose epub has no cover image or
        // no author (every server-scanned book starts as "Unknown Author")
        // used to be re-opened and parsed on every visit to the library.
        const needsUpdate = bookList.filter(
            (b) => !b.metaChecked && (!b.cover || !b.author || b.author === 'Unknown Author')
        );
        if (needsUpdate.length === 0) return;

        console.log(`Extracting metadata for ${needsUpdate.length} books...`);
        let totalUpdated = 0;

        for (let i = 0; i < needsUpdate.length; i++) {
            const book = needsUpdate[i];
            try {
                const data = await getBookData(book.id);
                if (!data) continue;
                const extracted = await extractFromEpubZip(data);
                const updates = { metaChecked: true };

                if (!book.cover && extracted.cover) {
                    updates.cover = extracted.cover;
                }
                if ((!book.author || book.author === 'Unknown Author') && extracted.author) {
                    updates.author = extracted.author;
                }

                await updateBook(book.id, updates);
                if (updates.cover || updates.author) totalUpdated++;
            } catch (err) {
                // Silently skip - don't spam console
            }

            // Small delay between books
            await new Promise((r) => setTimeout(r, 50));

            // Refresh UI every 5 books
            if (totalUpdated > 0 && i > 0 && i % 5 === 0) {
                const refreshed = await getBooks();
                setBooks(refreshed.reverse());
            }
        }

        if (totalUpdated > 0) {
            console.log(`Updated metadata for ${totalUpdated} books`);
            const refreshed = await getBooks();
            setBooks(refreshed.reverse());
        }
    };

    // Group books by series
    const seriesGroups = useMemo(() => {
        const groups = new Map();
        for (const book of books) {
            const series = book.series || 'Uncategorized';
            if (!groups.has(series)) {
                groups.set(series, []);
            }
            groups.get(series).push(book);
        }
        // Sort books within each series by title
        for (const [, seriesBooks] of groups) {
            seriesBooks.sort((a, b) => a.title.localeCompare(b.title));
        }
        return groups;
    }, [books]);

    // Get all unique series names for the series editor dropdown
    const allSeriesNames = useMemo(() => {
        const names = new Set();
        for (const book of books) {
            if (book.series) names.add(book.series);
        }
        return Array.from(names).sort();
    }, [books]);

    // Get the cover for a series (first book with a cover)
    const getSeriesCover = (seriesBooks) => {
        const bookWithCover = seriesBooks.find((b) => b.cover);
        return bookWithCover?.cover || null;
    };

    const handleSyncComplete = async () => {
        const updatedBooks = await getBooks();
        setBooks(updatedBooks.reverse());
        // Extract covers/authors in background after sync
        extractMissingCovers(updatedBooks);
        // Full Sync rescans the server, audio folder included.
        if (serverStatus.authenticated) loadAudiobooks();
    };

    // Handle manual cover upload
    const handleCoverUpload = async (e) => {
        const file = e.target.files?.[0];
        if (!file || !coverUploadTarget) return;

        try {
            const cover = file; // File is already a Blob
            await updateBook(coverUploadTarget, { cover });
            setBooks((prev) =>
                prev.map((b) => (b.id === coverUploadTarget ? { ...b, cover } : b))
            );
        } catch (err) {
            console.error('Failed to set cover:', err);
        }
        setCoverUploadTarget(null);
        if (coverInputRef.current) coverInputRef.current.value = '';
    };

    const triggerCoverUpload = (e, bookId) => {
        e.stopPropagation();
        setCoverUploadTarget(bookId);
        coverInputRef.current?.click();
    };

    // Handle file import (with optional series context)
    const handleFileChange = async (e, targetSeries) => {
        const files = e.target.files;
        if (!files || files.length === 0) return;

        setImporting(true);

        for (const file of files) {
            try {
                const arrayBuffer = await file.arrayBuffer();
                const book = ePub(arrayBuffer);
                await book.ready;

                const metadata = await book.loaded.metadata;
                const title = metadata.title || file.name.replace('.epub', '');
                const author = metadata.creator || 'Unknown Author';

                let cover = null;
                try {
                    const coverUrl = await book.coverUrl();
                    if (coverUrl) {
                        const response = await fetch(coverUrl);
                        cover = await response.blob();
                    }
                } catch (err) {
                    console.warn('Could not extract cover:', err);
                }

                const series = targetSeries || selectedSeries || 'Uncategorized';
                const localId = await addBook({
                    title,
                    author,
                    cover,
                    data: arrayBuffer,
                    series,
                    progress: 0,
                    lastRead: null,
                });

                book.destroy();

                if (isServerConnected()) {
                    try {
                        const uploaded = await uploadBook(arrayBuffer, {
                            title,
                            author,
                            series,
                            filename: file.name || `${title}.epub`,
                            cover,
                        });
                        if (uploaded?.id) {
                            await updateBook(localId, {
                                syncId: uploaded.id,
                                fileHash: uploaded.file_hash || null,
                                ...(uploaded.series ? { series: uploaded.series } : {}),
                            });
                        }
                    } catch (uploadErr) {
                        console.error(`Failed to upload ${file.name}:`, uploadErr);
                        showActionError(`Added "${title}" locally, but couldn't upload to server: ${uploadErr.message}`);
                    }
                }
            } catch (err) {
                console.error(`Failed to import ${file.name}:`, err);
            }
        }

        const updatedBooks = await getBooks();
        setBooks(updatedBooks.reverse());
        setImporting(false);

        if (fileInputRef.current) fileInputRef.current.value = '';
        if (seriesFileInputRef.current) seriesFileInputRef.current.value = '';
    };

    const handleDelete = async (id) => {
        try {
            await deleteBook(id);
            setBooks((prev) => prev.filter((b) => b.id !== id));
            setDeleteConfirm(null);
        } catch (err) {
            console.error('Failed to delete book:', err);
        }
    };

    const handleToggleRead = async (e, id) => {
        e.stopPropagation();
        const newState = await toggleBookRead(id);
        setBooks((prev) =>
            prev.map((b) => (b.id === id ? { ...b, isRead: newState } : b))
        );

        // Write read-state through to the server right away; otherwise the
        // next Full Sync or Pull on another device never hears about it.
        const book = books.find((b) => b.id === id);
        try {
            await pushBookState({ ...book, isRead: newState });
        } catch (err) {
            showActionError(`Marked locally, but the server didn't save it: ${err.message}`);
        }
    };

    const handleSeriesChange = async (bookId, newSeries) => {
        // The server is the source of truth for series (it's the folder on
        // disk), so a change made only locally is reverted by the next Full
        // Sync. Move it on the server first and keep the name it settled on.
        const book = books.find((b) => b.id === bookId);
        if (book?.syncId && isServerConnected()) {
            try {
                const updated = await updateServerBook(book.syncId, { series: newSeries });
                newSeries = updated.series || newSeries;
            } catch (err) {
                showActionError(`Couldn't move the book on the server: ${err.message}`);
                return;
            }
        }
        await updateBook(bookId, { series: newSeries });
        setBooks((prev) =>
            prev.map((b) => (b.id === bookId ? { ...b, series: newSeries } : b))
        );
        setEditingSeries(null);
        setSeriesInput('');
    };

    const handleRenameSeries = async (oldName, newName) => {
        if (!oldName || !newName || oldName === newName) return;

        // Rename on the server first. If that fails, stop: renaming only
        // locally looks like it worked until the next Full Sync puts the old
        // name back, which is exactly how this used to break.
        const onServer = books.some((b) => b.series === oldName && b.syncId);
        if (onServer && isServerConnected()) {
            try {
                const result = await renameSeries(oldName, newName);
                newName = result.series || newName;
            } catch (err) {
                showActionError(`Couldn't rename the series on the server: ${err.message}`);
                return;
            }
        }

        // Update all local books in this series
        for (const book of books) {
            if (book.series === oldName) {
                await updateBook(book.id, { series: newName });
            }
        }
        setBooks((prev) =>
            prev.map((b) => (b.series === oldName ? { ...b, series: newName } : b))
        );

        // Update selectedSeries if we're viewing the renamed series
        if (selectedSeries === oldName) {
            setSelectedSeries(newName);
        }

        setRenamingSeriesName(null);
        setRenameSeriesInput('');
    };

    const handleAuthorChange = async (bookId, newAuthor) => {
        if (!newAuthor) return;

        // Update locally
        await updateBook(bookId, { author: newAuthor });
        setBooks((prev) =>
            prev.map((b) => (b.id === bookId ? { ...b, author: newAuthor } : b))
        );

        // Update on server if synced
        const book = books.find((b) => b.id === bookId);
        if (book?.syncId) {
            if (isServerConnected()) {
                try {
                    await updateServerBook(book.syncId, { author: newAuthor });
                } catch (err) {
                    showActionError(`Couldn't update the author on the server: ${err.message}`);
                }
            }
        }

        setEditingAuthor(null);
        setAuthorInput('');
    };

    const getCoverUrl = (cover) => {
        if (cover) {
            return URL.createObjectURL(cover);
        }
        return null;
    };

    // ===== RENDER: Series Detail View =====
    const renderSeriesView = () => {
        const seriesBooks = seriesGroups.get(selectedSeries) || [];
        const readCount = seriesBooks.filter((b) => b.isRead || b.progress >= 0.95).length;

        return (
            <>
                {/* Series Header */}
                <div className="series-header">
                    <button
                        className="btn btn-ghost series-back-btn"
                        onClick={() => setSelectedSeries(null)}
                    >
                        <ArrowLeft size={20} />
                        Back
                    </button>
                    <div className="series-header-info">
                        <h2>{selectedSeries}</h2>
                        <p className="series-count">
                            {seriesBooks.length} book{seriesBooks.length !== 1 ? 's' : ''}
                            {readCount > 0 && ` · ${readCount} read`}
                        </p>
                    </div>
                </div>

                {/* Books Grid */}
                <div className="library-grid">
                    <AnimatePresence>
                        {seriesBooks.map((book, index) => (
                            <motion.div
                                key={book.id}
                                className={`book-card ${book.isRead || book.progress >= 0.95 ? 'book-read' : ''}`}
                                initial={{ opacity: 0, y: 20 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, scale: 0.9 }}
                                transition={{ delay: index * 0.03 }}
                                onClick={() => navigate(`/read/${book.id}`)}
                            >
                                <div className="book-cover">
                                    {book.cover ? (
                                        <img
                                            src={getCoverUrl(book.cover)}
                                            alt={book.title}
                                            onLoad={(e) => URL.revokeObjectURL(e.target.src)}
                                        />
                                    ) : (
                                        <div className="book-cover-placeholder">
                                            <BookOpen size={40} strokeWidth={1} />
                                        </div>
                                    )}

                                    {/* Read badge */}
                                    {(book.isRead || book.progress >= 0.95) && (
                                        <div className="book-read-badge">
                                            <Check size={14} />
                                        </div>
                                    )}

                                    {/* Progress Bar */}
                                    {book.progress > 0 && book.progress < 0.95 && (
                                        <div className="book-progress">
                                            <div
                                                className="book-progress-bar"
                                                style={{ width: `${book.progress * 100}%` }}
                                            />
                                        </div>
                                    )}

                                    {/* Action buttons overlay */}
                                    <div className="book-actions-overlay">
                                        <button
                                            className="book-action-btn"
                                            onClick={(e) => handleToggleRead(e, book.id)}
                                            title={book.isRead ? 'Mark as unread' : 'Mark as read'}
                                        >
                                            <BookMarked size={14} />
                                        </button>
                                        <button
                                            className="book-action-btn"
                                            onClick={(e) => triggerCoverUpload(e, book.id)}
                                            title="Set cover image"
                                        >
                                            <ImagePlus size={14} />
                                        </button>
                                        {canEditLibrary && (
                                            <>
                                                <button
                                                    className="book-action-btn"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        setEditingAuthor(book.id);
                                                        setAuthorInput(book.author || '');
                                                    }}
                                                    title="Set author"
                                                >
                                                    <User size={14} />
                                                </button>
                                                <button
                                                    className="book-action-btn"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        setEditingSeries(book.id);
                                                        setSeriesInput(book.series || '');
                                                    }}
                                                    title="Change series"
                                                >
                                                    <Edit3 size={14} />
                                                </button>
                                            </>
                                        )}
                                        <button
                                            className="book-action-btn danger"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setDeleteConfirm(book.id);
                                            }}
                                            title="Delete"
                                        >
                                            <Trash2 size={14} />
                                        </button>
                                    </div>
                                </div>

                                <div className="book-info">
                                    <h3 className="book-title">{book.title}</h3>
                                    <p className="book-author">{book.author}</p>
                                </div>
                            </motion.div>
                        ))}

                        {/* Add Book Card */}
                        <motion.label
                            className={`book-card add-book-card ${importing ? 'disabled' : ''}`}
                            initial={{ opacity: 0, y: 20 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ delay: seriesBooks.length * 0.03 }}
                        >
                            <div className="book-cover add-book-cover">
                                <Plus size={40} strokeWidth={1.5} />
                                <span>{importing ? 'Importing...' : 'Add Book'}</span>
                            </div>
                            <input
                                ref={seriesFileInputRef}
                                type="file"
                                accept=".epub"
                                multiple
                                onChange={(e) => handleFileChange(e, selectedSeries)}
                                disabled={importing}
                                style={{ display: 'none' }}
                            />
                        </motion.label>
                    </AnimatePresence>
                </div>
            </>
        );
    };

    // ===== RENDER: Series Grid (Main View) =====
    const renderSeriesGrid = () => {
        const seriesEntries = Array.from(seriesGroups.entries());

        return (
            <div className="library-grid series-grid">
                <AnimatePresence>
                    {seriesEntries.map(([seriesName, seriesBooks], index) => {
                        const cover = getSeriesCover(seriesBooks);
                        const readCount = seriesBooks.filter((b) => b.isRead || b.progress >= 0.95).length;
                        const totalCount = seriesBooks.length;
                        // Get the most common author in the series
                        const authorCounts = {};
                        for (const b of seriesBooks) {
                            const a = b.author || 'Unknown Author';
                            authorCounts[a] = (authorCounts[a] || 0) + 1;
                        }
                        const seriesAuthor = Object.entries(authorCounts)
                            .sort((a, b) => b[1] - a[1])[0]?.[0] || '';

                        return (
                            <motion.div
                                key={seriesName}
                                className="book-card series-card"
                                initial={{ opacity: 0, y: 20 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, scale: 0.9 }}
                                transition={{ delay: index * 0.05 }}
                                onClick={() => setSelectedSeries(seriesName)}
                            >
                                <div className="book-cover">
                                    {cover ? (
                                        <img
                                            src={getCoverUrl(cover)}
                                            alt={seriesName}
                                            onLoad={(e) => URL.revokeObjectURL(e.target.src)}
                                        />
                                    ) : (
                                        <div className="book-cover-placeholder">
                                            <BookOpen size={40} strokeWidth={1} />
                                        </div>
                                    )}

                                    {/* Book count badge */}
                                    <div className="series-count-badge">
                                        {totalCount}
                                    </div>

                                    {/* All read indicator */}
                                    {readCount === totalCount && totalCount > 0 && (
                                        <div className="book-read-badge">
                                            <Check size={14} />
                                        </div>
                                    )}

                                    {/* Rename series button */}
                                    {canEditLibrary && <div className="book-actions-overlay">
                                        <button
                                            className="book-action-btn"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setRenamingSeriesName(seriesName);
                                                setRenameSeriesInput(seriesName);
                                            }}
                                            title="Rename series"
                                        >
                                            <Edit3 size={14} />
                                        </button>
                                    </div>}
                                </div>

                                <div className="book-info">
                                    <h3 className="book-title">{seriesName}</h3>
                                    <p className="book-author">{seriesAuthor}</p>
                                    <p className="book-author series-read-count">
                                        {readCount}/{totalCount} read
                                    </p>
                                </div>
                            </motion.div>
                        );
                    })}
                </AnimatePresence>
            </div>
        );
    };

    return (
        <div className="library-container">
            {/* Hidden cover upload input */}
            <input
                ref={coverInputRef}
                type="file"
                accept="image/*"
                onChange={handleCoverUpload}
                style={{ display: 'none' }}
            />

            <header className="library-header">
                <h1>
                    <BookOpen size={32} />
                    PulseReader
                </h1>
            </header>

            <div className="library-content">
                {/* Books / Audiobooks, once the server has audiobooks */}
                {audiobooks.length > 0 && (
                    <div className="library-tabs" role="tablist">
                        <button
                            role="tab"
                            aria-selected={!showAudio}
                            className={`library-tab ${!showAudio ? 'active' : ''}`}
                            onClick={() => setView('books')}
                        >
                            <BookOpen size={16} />
                            Books
                        </button>
                        <button
                            role="tab"
                            aria-selected={showAudio}
                            className={`library-tab ${showAudio ? 'active' : ''}`}
                            onClick={() => setView('audio')}
                        >
                            <Headphones size={16} />
                            Audiobooks
                        </button>
                    </div>
                )}

                {/* Action Buttons (only on main view) */}
                {(showAudio || !selectedSeries) && (
                    <div className="library-actions">
                        {!showAudio && <label className={`btn btn-primary ${importing ? 'disabled' : ''}`}>
                            <Plus size={20} />
                            {importing ? 'Importing...' : 'Add Book'}
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept=".epub"
                                multiple
                                onChange={(e) => handleFileChange(e)}
                                disabled={importing}
                            />
                        </label>}

                        {serverStatus.available && (
                            <button
                                className="btn btn-secondary sync-btn"
                                onClick={() => setShowSyncSettings(true)}
                                title={serverStatus.authenticated ? 'Sync with server' : 'Sign in to sync'}
                            >
                                <Server size={20} />
                                {serverStatus.authenticated ? 'Sync' : 'Sign in'}
                            </button>
                        )}
                    </div>
                )}

                {showAudio && (
                    <AudioLibrary
                        audiobooks={audiobooks}
                        onProgressChange={setAudioProgress}
                        onError={showActionError}
                    />
                )}

                {/* Loading State */}
                {!showAudio && loading && (
                    <div className="library-loading">
                        <motion.div
                            className="loading-spinner"
                            animate={{ rotate: 360 }}
                            transition={{ repeat: Infinity, duration: 1, ease: 'linear' }}
                        />
                        <p>Loading library...</p>
                    </div>
                )}

                {/* Empty State */}
                {!showAudio && !loading && books.length === 0 && (
                    <div className="library-empty">
                        <BookOpen size={64} strokeWidth={1} />
                        <h2>Your Library is Empty</h2>
                        <p>Add your first book to get started</p>
                    </div>
                )}

                {/* Main Content */}
                {!showAudio && !loading && books.length > 0 && (
                    selectedSeries ? renderSeriesView() : renderSeriesGrid()
                )}
            </div>

            {/* Delete Confirmation Modal */}
            <AnimatePresence>
                {deleteConfirm && (
                    <>
                        <motion.div
                            className="modal-backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => setDeleteConfirm(null)}
                        />
                        <motion.div
                            className="delete-modal"
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                        >
                            <AlertCircle size={40} className="modal-icon" />
                            <h3>Delete this book?</h3>
                            <p>This action cannot be undone.</p>
                            <div className="modal-actions">
                                <button
                                    className="btn btn-ghost"
                                    onClick={() => setDeleteConfirm(null)}
                                >
                                    Cancel
                                </button>
                                <button
                                    className="btn btn-danger"
                                    onClick={() => handleDelete(deleteConfirm)}
                                >
                                    Delete
                                </button>
                            </div>
                        </motion.div>
                    </>
                )}
            </AnimatePresence>

            {/* Series Edit Modal */}
            <AnimatePresence>
                {editingSeries && (
                    <>
                        <motion.div
                            className="modal-backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => { setEditingSeries(null); setSeriesInput(''); }}
                        />
                        <motion.div
                            className="series-edit-modal"
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                        >
                            <h3>Move to Series</h3>
                            <input
                                type="text"
                                value={seriesInput}
                                onChange={(e) => setSeriesInput(e.target.value)}
                                placeholder="Enter series name..."
                                autoFocus
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' && seriesInput.trim()) {
                                        handleSeriesChange(editingSeries, seriesInput.trim());
                                    }
                                }}
                            />
                            {/* Existing series suggestions */}
                            {allSeriesNames.length > 0 && (
                                <div className="series-suggestions">
                                    {allSeriesNames
                                        .filter((s) => s.toLowerCase().includes(seriesInput.toLowerCase()))
                                        .map((name) => (
                                            <button
                                                key={name}
                                                className="series-suggestion-btn"
                                                onClick={() => handleSeriesChange(editingSeries, name)}
                                            >
                                                {name}
                                            </button>
                                        ))}
                                </div>
                            )}
                            <div className="modal-actions">
                                <button
                                    className="btn btn-ghost"
                                    onClick={() => { setEditingSeries(null); setSeriesInput(''); }}
                                >
                                    Cancel
                                </button>
                                <button
                                    className="btn btn-primary"
                                    onClick={() => {
                                        if (seriesInput.trim()) {
                                            handleSeriesChange(editingSeries, seriesInput.trim());
                                        }
                                    }}
                                    disabled={!seriesInput.trim()}
                                >
                                    Move
                                </button>
                            </div>
                        </motion.div>
                    </>
                )}
            </AnimatePresence>

            {/* Rename Series Modal */}
            <AnimatePresence>
                {renamingSeriesName && (
                    <>
                        <motion.div
                            className="modal-backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => { setRenamingSeriesName(null); setRenameSeriesInput(''); }}
                        />
                        <motion.div
                            className="series-edit-modal"
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                        >
                            <h3>Rename Series</h3>
                            <p className="modal-subtitle">Renaming &ldquo;{renamingSeriesName}&rdquo;</p>
                            <input
                                type="text"
                                value={renameSeriesInput}
                                onChange={(e) => setRenameSeriesInput(e.target.value)}
                                placeholder="New series name..."
                                autoFocus
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' && renameSeriesInput.trim() && renameSeriesInput.trim() !== renamingSeriesName) {
                                        handleRenameSeries(renamingSeriesName, renameSeriesInput.trim());
                                    }
                                }}
                            />
                            <div className="modal-actions">
                                <button
                                    className="btn btn-ghost"
                                    onClick={() => { setRenamingSeriesName(null); setRenameSeriesInput(''); }}
                                >
                                    Cancel
                                </button>
                                <button
                                    className="btn btn-primary"
                                    onClick={() => {
                                        if (renameSeriesInput.trim() && renameSeriesInput.trim() !== renamingSeriesName) {
                                            handleRenameSeries(renamingSeriesName, renameSeriesInput.trim());
                                        }
                                    }}
                                    disabled={!renameSeriesInput.trim() || renameSeriesInput.trim() === renamingSeriesName}
                                >
                                    Rename
                                </button>
                            </div>
                        </motion.div>
                    </>
                )}
            </AnimatePresence>

            {/* Author Edit Modal */}
            <AnimatePresence>
                {editingAuthor && (
                    <>
                        <motion.div
                            className="modal-backdrop"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => { setEditingAuthor(null); setAuthorInput(''); }}
                        />
                        <motion.div
                            className="series-edit-modal"
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                        >
                            <h3>Set Author</h3>
                            <input
                                type="text"
                                value={authorInput}
                                onChange={(e) => setAuthorInput(e.target.value)}
                                placeholder="Author name..."
                                autoFocus
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' && authorInput.trim()) {
                                        handleAuthorChange(editingAuthor, authorInput.trim());
                                    }
                                }}
                            />
                            <div className="modal-actions">
                                <button
                                    className="btn btn-ghost"
                                    onClick={() => { setEditingAuthor(null); setAuthorInput(''); }}
                                >
                                    Cancel
                                </button>
                                <button
                                    className="btn btn-primary"
                                    onClick={() => {
                                        if (authorInput.trim()) {
                                            handleAuthorChange(editingAuthor, authorInput.trim());
                                        }
                                    }}
                                    disabled={!authorInput.trim()}
                                >
                                    Save
                                </button>
                            </div>
                        </motion.div>
                    </>
                )}
            </AnimatePresence>

            {/* Sync Settings Panel */}
            <AnimatePresence>
                {showSyncSettings && (
                    <SyncSettings
                        books={books}
                        serverStatus={serverStatus}
                        onStatusChange={setServerStatus}
                        onSyncComplete={handleSyncComplete}
                        onClose={() => setShowSyncSettings(false)}
                    />
                )}
            </AnimatePresence>

            <AnimatePresence>
                {actionError && (
                    <motion.div
                        className="library-toast sync-result error"
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0 }}
                        onClick={() => setActionError(null)}
                    >
                        <AlertCircle size={16} />
                        <span>{actionError}</span>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
};

export default Library;
