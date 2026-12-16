/**
 * Browser history and bookmarks of the built-in Browser (Electron Desktop only).
 *
 * One local, global history per profile: entries carry no task or session id.
 * Times are Unix ms. The limits and URL rule below are shared by main's store and IPC and by
 * the renderer, so every side keeps and matches the same pages.
 */
/** Longest URL history and bookmarks keep; longer pages are not recorded. */
export const BROWSER_HISTORY_MAX_URL_LENGTH = 8192;
/** Longest favicon URL kept with a page; longer ones are dropped. */
export const BROWSER_HISTORY_MAX_FAVICON_URL_LENGTH = 32 * 1024;
/** Longest search text; queries match on this much of what the user typed. */
export const BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH = 256;
/** Most visits one queryVisits page returns. */
export const BROWSER_HISTORY_MAX_VISIT_QUERY_LIMIT = 500;
/** Most URLs one queryUrls call returns. */
export const BROWSER_HISTORY_MAX_URL_QUERY_LIMIT = 100;
/** Larger deletions are not undoable; their snapshot is null. */
export const BROWSER_HISTORY_MAX_RESTORE_VISITS = 10_000;
/** Canonical history key: http(s) or file URL without credentials, or null when not recorded. */
export function normalizeBrowserHistoryUrl(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > BROWSER_HISTORY_MAX_URL_LENGTH) {
        return null;
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'file:') {
        return null;
    }
    url.username = '';
    url.password = '';
    return url.href.length <= BROWSER_HISTORY_MAX_URL_LENGTH ? url.href : null;
}
/** A visit or clear time: positive Unix ms. */
export function isBrowserHistoryTimestamp(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
//# sourceMappingURL=browser-history.js.map