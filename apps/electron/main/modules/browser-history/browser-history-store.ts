import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { BROWSER_HISTORY_MAX_FAVICON_URL_LENGTH, BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH, normalizeBrowserHistoryUrl, BROWSER_HISTORY_MAX_VISIT_QUERY_LIMIT, isBrowserHistoryTimestamp, BROWSER_HISTORY_MAX_URL_QUERY_LIMIT, BROWSER_HISTORY_MAX_RESTORE_VISITS } from "@mavis/shared/browser-history";
export let BROWSER_HISTORY_FILE_NAME = 'mcode-browser-history.sqlite';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Default retention; older visits are removed on open, every few hours and when it is shortened. */
export let BROWSER_HISTORY_DEFAULT_RETENTION_DAYS = 90;
export let BROWSER_HISTORY_RETENTION_MS = BROWSER_HISTORY_DEFAULT_RETENTION_DAYS * DAY_MS;
const RETENTION_META_KEY = 'retention_days';
const RETENTION_FOREVER = 'forever';
const DEFAULT_EXPIRE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 2 adds the `meta` table (retention). Builds that only know 1 still read the other tables. */
const SCHEMA_VERSION = 2;
const MAX_TITLE_LENGTH = 1024;
const DEFAULT_VISIT_LIMIT = 100;
const DEFAULT_URL_LIMIT = 10;
/** Suffix of a corrupt file that could not be deleted at once; removed on the next open. */
const CORRUPT_COPY_MARKER = '.corrupt-';
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
/** Chromium ui::PageTransition values used by the recorder. */
export let BrowserPageTransition = {
    LINK: 0,
    TYPED: 1,
    AUTO_BOOKMARK: 2,
    RELOAD: 8,
    CORE_MASK: 0xff,
    FORWARD_BACK: 0x01000000,
};
const requireForMain = createRequire(__filename);
export class BrowserHistoryUnavailableError extends Error {
    constructor() {
        super('Browser history is unavailable');
        this.name = 'BrowserHistoryUnavailableError';
    }
}

function normalizeTitle(raw) {
    if (typeof raw !== 'string')
        return '';
    // eslint-disable-next-line no-control-regex
    return raw
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, MAX_TITLE_LENGTH);
}
function normalizeFaviconUrl(raw) {
    if (typeof raw !== 'string' ||
        raw.length === 0 ||
        raw.length > BROWSER_HISTORY_MAX_FAVICON_URL_LENGTH) {
        return null;
    }
    if (/^data:image\//i.test(raw))
        return raw;
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return null;
        url.username = '';
        url.password = '';
        return url.href;
    }
    catch {
        return null;
    }
}
function normalizeTransition(raw) {
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 0xffffffff
        ? raw
        : BrowserPageTransition.LINK;
}
/** SQLite lower() folds ASCII only; fold the query the same way so both sides agree. */
function asciiLower(value) {
    return value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}
function normalizeSearchText(raw) {
    return typeof raw === 'string'
        ? asciiLower(raw.trim()).slice(0, BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH)
        : '';
}
function clampLimit(raw, fallback, max) {
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0
        ? Math.min(raw, max)
        : fallback;
}
function isPositiveId(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
export function isBrowserHistoryRetentionDays(value) {
    return value === null || value === 7 || value === 30 || value === 90 || value === 365;
}
function parseRetentionDays(raw) {
    if (raw === RETENTION_FOREVER)
        return null;
    const days = typeof raw === 'string' ? Number(raw) : NaN;
    return isBrowserHistoryRetentionDays(days) ? days : BROWSER_HISTORY_DEFAULT_RETENTION_DAYS;
}
function retentionCutoffAt(now, days) {
    return days === null ? 0 : now - days * DAY_MS;
}
function sqliteErrorCode(error) {
    const code = error?.errcode;
    return typeof code === 'number' ? code & 0xff : null;
}
function isCorruptionError(error) {
    const code = sqliteErrorCode(error);
    return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}
function toVisit(row) {
    return {
        visitId: Number(row.visit_id),
        urlId: Number(row.url_id),
        url: String(row.url),
        title: String(row.title ?? ''),
        faviconUrl: typeof row.favicon_url === 'string' ? row.favicon_url : null,
        visitTime: Number(row.visit_time),
        transition: Number(row.transition),
    };
}
function toUrlEntry(row) {
    return {
        urlId: Number(row.id),
        url: String(row.url),
        title: String(row.title ?? ''),
        faviconUrl: typeof row.favicon_url === 'string' ? row.favicon_url : null,
        visitCount: Number(row.visit_count),
        typedCount: Number(row.typed_count),
        lastVisitTime: Number(row.last_visit_time),
    };
}
function toBookmark(row) {
    return {
        id: Number(row.id),
        url: String(row.url),
        title: String(row.title ?? ''),
        faviconUrl: typeof row.favicon_url === 'string' ? row.favicon_url : null,
        createdAt: Number(row.created_at),
    };
}
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS urls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url LONGVARCHAR NOT NULL,
  title LONGVARCHAR NOT NULL DEFAULT '',
  favicon_url LONGVARCHAR,
  visit_count INTEGER NOT NULL DEFAULT 0,
  typed_count INTEGER NOT NULL DEFAULT 0,
  last_visit_time INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS urls_url_index ON urls (url);
CREATE INDEX IF NOT EXISTS urls_last_visit_time_index ON urls (last_visit_time);
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url INTEGER NOT NULL,
  visit_time INTEGER NOT NULL,
  transition INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS visits_time_index ON visits (visit_time);
CREATE INDEX IF NOT EXISTS visits_url_index ON visits (url);
CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url LONGVARCHAR NOT NULL UNIQUE,
  title LONGVARCHAR NOT NULL DEFAULT '',
  favicon_url LONGVARCHAR,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bookmarks_created_at_index ON bookmarks (created_at);
CREATE TABLE IF NOT EXISTS meta (
  key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY,
  value LONGVARCHAR
);
`;
/** Recomputes the aggregates of URLs listed in history_affected_urls from their remaining visits. */
const RECOMPUTE_AFFECTED_URLS_SQL = `
UPDATE urls SET
  visit_count = (SELECT COUNT(*) FROM visits WHERE visits.url = urls.id),
  typed_count = (
    SELECT COUNT(*) FROM visits WHERE visits.url = urls.id AND (visits.transition & 255) = 1
  ),
  last_visit_time = COALESCE(
    (SELECT MAX(visit_time) FROM visits WHERE visits.url = urls.id),
    last_visit_time
  )
WHERE id IN (SELECT id FROM history_affected_urls)
`;
export class BrowserHistoryStore {
    constructor(options) {
        this.listeners = new Set();
        this.db = null;
        this.state = 'closed';
        this.expireTimer = null;
        /** Retention read from the open file; undefined until read, reset when the file closes. */
        this.retentionDays = undefined;
        this.filePath = options.filePath;
        this.now = options.now ?? Date.now;
        this.logger = options.logger;
        this.expireIntervalMs = options.expireIntervalMs ?? DEFAULT_EXPIRE_INTERVAL_MS;
    }
    onChange(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    /** Opens the database on first use; false when it cannot be opened this run. */
    isAvailable() {
        return this.database() !== null;
    }
    /** Records one main-document visit. Returns its visit id, or null for URLs that are not kept. */
    recordVisit(input) {
        const url = normalizeBrowserHistoryUrl(input.url);
        if (!url)
            return null;
        const title = normalizeTitle(input.title);
        const faviconUrl = normalizeFaviconUrl(input.faviconUrl);
        const transition = normalizeTransition(input.transition);
        const typed = (transition & BrowserPageTransition.CORE_MASK) === BrowserPageTransition.TYPED ? 1 : 0;
        const time = this.now();
        const visitId = this.write((db) => {
            const row = db
                .prepare(`INSERT INTO urls (url, title, favicon_url, visit_count, typed_count, last_visit_time)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT (url) DO UPDATE SET
             visit_count = urls.visit_count + 1,
             typed_count = urls.typed_count + excluded.typed_count,
             last_visit_time = MAX(urls.last_visit_time, excluded.last_visit_time),
             title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE urls.title END,
             favicon_url = COALESCE(excluded.favicon_url, urls.favicon_url)
           RETURNING id`)
                .get(url, title, faviconUrl, typed, time);
            const urlId = Number(row?.id);
            const visit = db
                .prepare('INSERT INTO visits (url, visit_time, transition) VALUES (?, ?, ?)')
                .run(urlId, time, transition);
            return Number(visit.lastInsertRowid);
        });
        this.emit('history');
        return visitId;
    }
    /** A reload of the page a visit recorded: moves that visit to now instead of adding one. */
    touchVisit(visitId) {
        if (!isPositiveId(visitId))
            return false;
        const time = this.now();
        const touched = this.write((db) => {
            const changes = Number(db.prepare('UPDATE visits SET visit_time = ? WHERE id = ?').run(time, visitId).changes);
            if (changes === 0)
                return false;
            db.prepare(`UPDATE urls SET last_visit_time = MAX(last_visit_time, ?)
         WHERE id = (SELECT url FROM visits WHERE id = ?)`).run(time, visitId);
            return true;
        });
        if (touched)
            this.emit('history');
        return touched;
    }
    /**
     * A reload of a page the tab did not record (it was restored): moves the URL's newest kept
     * visit to now. Returns that visit id, or null when the URL has no kept visit.
     */
    touchLatestVisit(rawUrl) {
        const url = normalizeBrowserHistoryUrl(rawUrl);
        if (!url)
            return null;
        const time = this.now();
        const cutoff = this.retentionCutoff();
        const visitId = this.write((db) => {
            const row = db
                .prepare(`SELECT visits.id AS id FROM visits JOIN urls ON urls.id = visits.url
           WHERE urls.url = ? AND visits.visit_time >= ?
           ORDER BY visits.visit_time DESC, visits.id DESC LIMIT 1`)
                .get(url, cutoff);
            const id = Number(row?.id);
            if (!isPositiveId(id))
                return null;
            db.prepare('UPDATE visits SET visit_time = ? WHERE id = ?').run(time, id);
            db.prepare('UPDATE urls SET last_visit_time = MAX(last_visit_time, ?) WHERE url = ?').run(time, url);
            return id;
        });
        if (visitId !== null)
            this.emit('history');
        return visitId;
    }
    updateTitle(rawUrl, rawTitle) {
        const url = normalizeBrowserHistoryUrl(rawUrl);
        const title = normalizeTitle(rawTitle);
        if (!url || !title)
            return;
        const changes = this.write((db) => Number(db.prepare('UPDATE urls SET title = ? WHERE url = ? AND title <> ?').run(title, url, title)
            .changes));
        if (changes > 0)
            this.emit('history');
    }
    updateFavicon(rawUrl, rawFaviconUrl) {
        const url = normalizeBrowserHistoryUrl(rawUrl);
        const faviconUrl = normalizeFaviconUrl(rawFaviconUrl);
        if (!url || !faviconUrl)
            return;
        const changes = this.write((db) => Number(db
            .prepare('UPDATE urls SET favicon_url = ? WHERE url = ? AND favicon_url IS NOT ?')
            .run(faviconUrl, url, faviconUrl).changes));
        if (changes > 0)
            this.emit('history');
    }
    queryVisits(params = {}) {
        const limit = clampLimit(params.limit, DEFAULT_VISIT_LIMIT, BROWSER_HISTORY_MAX_VISIT_QUERY_LIMIT);
        const text = normalizeSearchText(params.text);
        const conditions = ['v.visit_time >= ?'];
        const values = [this.retentionCutoff()];
        const before = params.before;
        if (before && isBrowserHistoryTimestamp(before.visitTime) && isPositiveId(before.visitId)) {
            conditions.push('(v.visit_time < ? OR (v.visit_time = ? AND v.id < ?))');
            values.push(before.visitTime, before.visitTime, before.visitId);
        }
        if (text) {
            const urlExpr = params.matchSanitizedUrl
                ? `CASE
             WHEN instr(u.url, '?') > 0 AND (instr(u.url, '#') = 0 OR instr(u.url, '?') < instr(u.url, '#'))
               THEN substr(u.url, 1, instr(u.url, '?') - 1)
             WHEN instr(u.url, '#') > 0
               THEN substr(u.url, 1, instr(u.url, '#') - 1)
             ELSE u.url
           END`
                : 'u.url';
            conditions.push(`(instr(lower(${urlExpr}), ?) > 0 OR instr(lower(u.title), ?) > 0)`);
            values.push(text, text);
        }
        const rows = this.read((db) => db
            .prepare(`SELECT v.id AS visit_id, v.url AS url_id, v.visit_time, v.transition,
                  u.url, u.title, u.favicon_url
           FROM visits v JOIN urls u ON u.id = v.url
           WHERE ${conditions.join(' AND ')}
           ORDER BY v.visit_time DESC, v.id DESC
           LIMIT ?`)
            .all(...values, limit + 1));
        const visits = rows.slice(0, limit).map(toVisit);
        const last = visits[visits.length - 1];
        return {
            visits,
            nextCursor: rows.length > limit && last ? { visitTime: last.visitTime, visitId: last.visitId } : null,
        };
    }
    queryUrls(params = {}) {
        const limit = clampLimit(params.limit, DEFAULT_URL_LIMIT, BROWSER_HISTORY_MAX_URL_QUERY_LIMIT);
        const text = normalizeSearchText(params.text);
        const cutoff = this.retentionCutoff();
        if (!text) {
            return this.read((db) => db
                .prepare(`SELECT * FROM urls WHERE last_visit_time >= ? AND visit_count > 0
             ORDER BY last_visit_time DESC, id DESC LIMIT ?`)
                .all(cutoff, limit)).map(toUrlEntry);
        }
        // Stored URLs always start with http://, https:// or file://; strip scheme and optional www.
        // on both sides so inputs like `www.docs` or `https://docs` still get the URL-prefix tier.
        const prefixText = text.replace(/^(?:https?|file):\/\//u, '').replace(/^www\./u, '');
        const strippedUrlSql = `CASE
      WHEN substr(lower(url), instr(lower(url), '://') + 3, 4) = 'www.'
        THEN substr(lower(url), instr(lower(url), '://') + 7)
      ELSE substr(lower(url), instr(lower(url), '://') + 3)
    END`;
        return this.read((db) => db
            .prepare(`SELECT * FROM urls
           WHERE last_visit_time >= ? AND visit_count > 0
             AND (instr(lower(url), ?) > 0 OR instr(lower(title), ?) > 0)
           ORDER BY
             ${prefixText ? `CASE WHEN substr(${strippedUrlSql}, 1, length(?)) = ? THEN 1 ELSE 0 END DESC,` : ''}
             visit_count DESC,
             last_visit_time DESC,
             id DESC
           LIMIT ?`)
            .all(cutoff, text, text, ...(prefixText ? [prefixText, prefixText] : []), limit)).map(toUrlEntry);
    }
    /** Deletes visits by id and/or every visit of the given URLs; the snapshot undoes it. */
    deleteVisits(params) {
        const visitIds = (params.visitIds ?? []).filter(isPositiveId);
        const urls = (params.urls ?? [])
            .map((url) => normalizeBrowserHistoryUrl(url))
            .filter((url) => url !== null);
        if (visitIds.length === 0 && urls.length === 0)
            return { deletedCount: 0, snapshot: [] };
        const result = this.write((db) => {
            db.exec('CREATE TEMP TABLE IF NOT EXISTS history_target_visits (id INTEGER PRIMARY KEY)');
            db.exec('DELETE FROM history_target_visits');
            const byId = db.prepare('INSERT OR IGNORE INTO history_target_visits (id) SELECT id FROM visits WHERE id = ?');
            for (const id of visitIds)
                byId.run(id);
            const byUrl = db.prepare(`INSERT OR IGNORE INTO history_target_visits (id)
         SELECT v.id FROM visits v JOIN urls u ON u.id = v.url WHERE u.url = ?`);
            for (const url of urls)
                byUrl.run(url);
            const count = Number(db.prepare('SELECT COUNT(*) AS count FROM history_target_visits').get()?.count ?? 0);
            const snapshot = count <= BROWSER_HISTORY_MAX_RESTORE_VISITS
                ? db
                    .prepare(`SELECT v.id AS visit_id, u.url, u.title, u.favicon_url, v.visit_time, v.transition
                 FROM visits v JOIN urls u ON u.id = v.url
                 WHERE v.id IN (SELECT id FROM history_target_visits)
                 ORDER BY v.visit_time DESC, v.id DESC`)
                    .all()
                    .map((row) => ({
                    visitId: Number(row.visit_id),
                    url: String(row.url),
                    title: String(row.title ?? ''),
                    faviconUrl: typeof row.favicon_url === 'string' ? row.favicon_url : null,
                    visitTime: Number(row.visit_time),
                    transition: Number(row.transition),
                }))
                : null;
            const deletedCount = this.deleteVisitsWhere(db, 'id IN (SELECT id FROM history_target_visits)', []);
            db.exec('DELETE FROM history_target_visits');
            return { deletedCount, snapshot };
        });
        if (result.deletedCount > 0)
            this.emit('history');
        return result;
    }
    /** Puts back visits returned by deleteVisits. Visits already present or past retention are skipped. */
    restoreVisits(items) {
        const cutoff = this.retentionCutoff();
        const latest = this.now();
        const valid = items.slice(0, BROWSER_HISTORY_MAX_RESTORE_VISITS).flatMap((item) => {
            const url = normalizeBrowserHistoryUrl(item?.url);
            if (!url || !isBrowserHistoryTimestamp(item.visitTime))
                return [];
            if (item.visitTime < cutoff || item.visitTime > latest)
                return [];
            return [
                {
                    ...(isPositiveId(item.visitId) ? { visitId: item.visitId } : {}),
                    url,
                    title: normalizeTitle(item.title),
                    faviconUrl: normalizeFaviconUrl(item.faviconUrl),
                    visitTime: item.visitTime,
                    transition: normalizeTransition(item.transition),
                },
            ];
        });
        if (valid.length === 0)
            return 0;
        const restored = this.write((db) => {
            this.resetAffectedUrls(db);
            const upsertUrl = db.prepare(`INSERT INTO urls (url, title, favicon_url, visit_count, typed_count, last_visit_time)
         VALUES (?, ?, ?, 0, 0, ?)
         ON CONFLICT (url) DO UPDATE SET
           title = CASE WHEN urls.title = '' THEN excluded.title ELSE urls.title END,
           favicon_url = COALESCE(urls.favicon_url, excluded.favicon_url)
         RETURNING id`);
            const insertWithId = db.prepare('INSERT OR IGNORE INTO visits (id, url, visit_time, transition) VALUES (?, ?, ?, ?)');
            const countMatching = db.prepare('SELECT COUNT(*) AS count FROM visits WHERE url = ? AND visit_time = ? AND transition = ?');
            const insertVisit = db.prepare('INSERT INTO visits (url, visit_time, transition) VALUES (?, ?, ?)');
            const markAffected = db.prepare('INSERT OR IGNORE INTO history_affected_urls (id) VALUES (?)');
            const seenWithoutId = new Map();
            let count = 0;
            for (const item of valid) {
                const urlId = Number(upsertUrl.get(item.url, item.title, item.faviconUrl, item.visitTime)?.id);
                markAffected.run(urlId);
                if (item.visitId !== undefined) {
                    const info = insertWithId.run(item.visitId, urlId, item.visitTime, item.transition);
                    if (Number(info.changes ?? 0) > 0)
                        count += 1;
                    continue;
                }
                const tupleKey = `${urlId}:${item.visitTime}:${item.transition}`;
                const desired = (seenWithoutId.get(tupleKey) ?? 0) + 1;
                seenWithoutId.set(tupleKey, desired);
                const existing = Number(countMatching.get(urlId, item.visitTime, item.transition)?.count ?? 0);
                if (existing >= desired)
                    continue;
                insertVisit.run(urlId, item.visitTime, item.transition);
                count += 1;
            }
            db.exec(RECOMPUTE_AFFECTED_URLS_SQL);
            // A URL row created only for a visit that already existed elsewhere keeps no orphan.
            db.exec(`DELETE FROM urls WHERE id IN (SELECT id FROM history_affected_urls)
         AND NOT EXISTS (SELECT 1 FROM visits WHERE visits.url = urls.id)`);
            this.resetAffectedUrls(db);
            return count;
        });
        if (restored > 0)
            this.emit('history');
        return restored;
    }
    /** Deletes visits since a time (or all history). Bookmarks are kept. */
    clear(params = {}) {
        const since = isBrowserHistoryTimestamp(params.since) ? params.since : null;
        const deleted = this.write((db) => {
            if (since === null) {
                const count = Number(db.prepare('DELETE FROM visits').run().changes);
                db.exec('DELETE FROM urls');
                return count;
            }
            return this.deleteVisitsWhere(db, 'visit_time >= ?', [since]);
        });
        // "All time" also removes what is left of a corrupt file.
        if (since === null)
            this.removeCorruptCopies();
        if (deleted > 0)
            this.emit('history');
        return deleted;
    }
    /** Removes visits older than the retention window. */
    expire() {
        if (this.getRetentionDays() === null)
            return 0;
        const cutoff = this.retentionCutoff();
        const deleted = this.write((db) => this.deleteVisitsWhere(db, 'visit_time < ?', [cutoff]));
        if (deleted > 0)
            this.emit('history');
        return deleted;
    }
    getRetentionDays() {
        if (this.retentionDays !== undefined)
            return this.retentionDays;
        const row = this.read((db) => db.prepare('SELECT value FROM meta WHERE key = ?').get(RETENTION_META_KEY));
        const days = parseRetentionDays(row?.value);
        this.retentionDays = days;
        return days;
    }
    /** Visits older than `days` that saving it would delete now; 0 for keep forever. */
    countExpiring(days) {
        if (!isBrowserHistoryRetentionDays(days) || days === null)
            return 0;
        const cutoff = retentionCutoffAt(this.now(), days);
        return this.read((db) => Number(db.prepare('SELECT COUNT(*) AS count FROM visits WHERE visit_time < ?').get(cutoff)
            ?.count ?? 0));
    }
    /** Saves the retention and deletes visits past it in the same transaction; null when invalid. */
    setRetentionDays(days) {
        if (!isBrowserHistoryRetentionDays(days))
            return null;
        const cutoff = retentionCutoffAt(this.now(), days);
        const deletedCount = this.write((db) => {
            db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(RETENTION_META_KEY, days === null ? RETENTION_FOREVER : String(days));
            return days === null ? 0 : this.deleteVisitsWhere(db, 'visit_time < ?', [cutoff]);
        });
        this.retentionDays = days;
        if (deletedCount > 0)
            this.emit('history');
        return { days, deletedCount };
    }
    listBookmarks() {
        return this.read((db) => db.prepare('SELECT * FROM bookmarks ORDER BY created_at DESC, id DESC').all()).map(toBookmark);
    }
    /** Null when the URL cannot be bookmarked. */
    addBookmark(params) {
        const url = normalizeBrowserHistoryUrl(params.url);
        if (!url)
            return null;
        const title = normalizeTitle(params.title);
        const faviconUrl = normalizeFaviconUrl(params.faviconUrl);
        const time = this.now();
        const result = this.write((db) => {
            const created = Number(db
                .prepare(`INSERT INTO bookmarks (url, title, favicon_url, created_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (url) DO NOTHING`)
                .run(url, title, faviconUrl, time).changes) > 0;
            const row = db.prepare('SELECT * FROM bookmarks WHERE url = ?').get(url);
            return row ? { bookmark: toBookmark(row), created } : null;
        });
        if (result?.created)
            this.emit('bookmarks');
        return result;
    }
    removeBookmark(rawUrl) {
        const url = normalizeBrowserHistoryUrl(rawUrl);
        if (!url)
            return false;
        const removed = this.write((db) => Number(db.prepare('DELETE FROM bookmarks WHERE url = ?').run(url).changes) > 0);
        if (removed)
            this.emit('bookmarks');
        return removed;
    }
    /** Closes the database for good; later calls report the store unavailable. */
    close() {
        this.closeDatabase();
        this.state = 'disposed';
        this.listeners.clear();
    }
    retentionCutoff() {
        return retentionCutoffAt(this.now(), this.getRetentionDays());
    }
    emit(kind) {
        for (const listener of this.listeners) {
            try {
                listener(kind);
            }
            catch {
                // A broken subscriber must not fail the write that already committed.
            }
        }
    }
    read(operation) {
        const db = this.requireDatabase();
        try {
            return operation(db);
        }
        catch (error) {
            this.handleOperationError('read', error);
            throw error;
        }
    }
    write(operation) {
        const db = this.requireDatabase();
        try {
            db.exec('BEGIN IMMEDIATE');
            try {
                const result = operation(db);
                db.exec('COMMIT');
                return result;
            }
            catch (error) {
                try {
                    db.exec('ROLLBACK');
                }
                catch {
                    // The failed statement may already have ended the transaction.
                }
                throw error;
            }
        }
        catch (error) {
            this.handleOperationError('write', error);
            throw error;
        }
    }
    resetAffectedUrls(db) {
        db.exec('CREATE TEMP TABLE IF NOT EXISTS history_affected_urls (id INTEGER PRIMARY KEY)');
        db.exec('DELETE FROM history_affected_urls');
    }
    /** Deletes matching visits, then drops URLs left without visits and recomputes the rest. */
    deleteVisitsWhere(db, where, values) {
        this.resetAffectedUrls(db);
        db.prepare(`INSERT OR IGNORE INTO history_affected_urls (id) SELECT url FROM visits WHERE ${where}`).run(...values);
        const deleted = Number(db.prepare(`DELETE FROM visits WHERE ${where}`).run(...values).changes);
        if (deleted > 0) {
            db.exec(`DELETE FROM urls WHERE id IN (SELECT id FROM history_affected_urls)
         AND NOT EXISTS (SELECT 1 FROM visits WHERE visits.url = urls.id)`);
            db.exec(RECOMPUTE_AFFECTED_URLS_SQL);
        }
        this.resetAffectedUrls(db);
        return deleted;
    }
    requireDatabase() {
        const db = this.database();
        if (!db)
            throw new BrowserHistoryUnavailableError();
        return db;
    }
    database() {
        if (this.state === 'open')
            return this.db;
        if (this.state !== 'closed')
            return null;
        try {
            this.db = this.openDatabase();
        }
        catch (error) {
            if (!isCorruptionError(error)) {
                this.state = 'failed';
                this.log('warn', 'open_failed', error);
                return null;
            }
            this.log('warn', 'open_corrupt', error);
            this.quarantine();
            try {
                this.db = this.openDatabase();
            }
            catch (retryError) {
                this.state = 'failed';
                this.log('warn', 'open_failed', retryError);
                return null;
            }
        }
        this.state = 'open';
        try {
            this.expire();
        }
        catch {
            // Logged by write(); the next pass retries.
        }
        if (!this.db && this.state === 'closed') {
            // The first expiry hit a corrupt page and quarantined the file; open a fresh DB now
            // so the triggering call succeeds without reporting a transient Unavailable.
            try {
                this.db = this.openDatabase();
                this.state = 'open';
            }
            catch (retryError) {
                this.state = 'failed';
                this.log('warn', 'open_failed', retryError);
                return null;
            }
        }
        if (this.state !== 'open' || !this.db)
            return null;
        if (this.expireTimer) {
            clearInterval(this.expireTimer);
            this.expireTimer = null;
        }
        if (this.expireIntervalMs > 0) {
            this.expireTimer = setInterval(() => {
                try {
                    this.expire();
                }
                catch {
                    // Logged by write(); the next pass retries.
                }
            }, this.expireIntervalMs);
            this.expireTimer.unref?.();
        }
        return this.db;
    }
    openDatabase() {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.removeCorruptCopies();
        const { DatabaseSync } = requireForMain('node:sqlite');
        const db = new DatabaseSync(this.filePath, { enableForeignKeyConstraints: false });
        try {
            db.exec('PRAGMA journal_mode = WAL');
            db.exec('PRAGMA synchronous = NORMAL');
            const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
            // A newer build may have added columns; this build only reads the ones it created.
            if (version < SCHEMA_VERSION) {
                db.exec('BEGIN IMMEDIATE');
                try {
                    db.exec(SCHEMA_SQL);
                    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
                    db.exec('COMMIT');
                }
                catch (error) {
                    db.exec('ROLLBACK');
                    throw error;
                }
            }
        }
        catch (error) {
            try {
                db.close();
            }
            catch {
                // Already unusable.
            }
            throw error;
        }
        if (process.platform !== 'win32') {
            try {
                fs.chmodSync(this.filePath, 0o600);
            }
            catch {
                // Best effort: the partition directory is already private to the user.
            }
        }
        this.log('info', 'opened');
        return db;
    }
    handleOperationError(operation, error) {
        this.log('warn', `${operation}_failed`, error);
        if (!isCorruptionError(error) || this.state !== 'open')
            return;
        // The next call opens a fresh file instead of failing on every navigation.
        this.quarantine();
        this.state = 'closed';
    }
    /**
     * Deletes a corrupt file so its pages do not outlive retention or Clear. A file that cannot
     * be deleted now (still locked on Windows) is moved aside and removed on the next open.
     */
    quarantine() {
        this.closeDatabase();
        const suffix = `${CORRUPT_COPY_MARKER}${this.now()}`;
        for (const file of [this.filePath, `${this.filePath}-wal`, `${this.filePath}-shm`]) {
            try {
                fs.rmSync(file, { force: true });
            }
            catch {
                try {
                    fs.renameSync(file, `${file}${suffix}`);
                }
                catch {
                    // Left in place; the next open fails on it again and retries.
                }
            }
        }
    }
    removeCorruptCopies() {
        const directory = path.dirname(this.filePath);
        const prefix = path.basename(this.filePath);
        let names;
        try {
            names = fs.readdirSync(directory);
        }
        catch {
            return;
        }
        for (const name of names) {
            if (!name.startsWith(prefix) || !name.includes(CORRUPT_COPY_MARKER))
                continue;
            try {
                fs.rmSync(path.join(directory, name), { force: true });
            }
            catch {
                // Still locked; the next open retries.
            }
        }
    }
    closeDatabase() {
        if (this.expireTimer)
            clearInterval(this.expireTimer);
        this.expireTimer = null;
        this.retentionDays = undefined;
        const db = this.db;
        this.db = null;
        if (!db)
            return;
        try {
            db.close();
        }
        catch (error) {
            this.log('warn', 'close_failed', error);
        }
    }
    log(level, event, error) {
        // URLs and titles never reach the log.
        this.logger?.[level]({
            msg: `[BrowserHistory] ${event}`,
            ...(error !== undefined
                ? {
                    errorCode: sqliteErrorCode(error),
                    errorName: error instanceof Error ? error.name : typeof error,
                }
                : {}),
        });
    }
}

