import { stripDiagnosticUrlSecrets } from "@mavis/browser-core";
import { BROWSER_HISTORY_MAX_URL_LENGTH } from "@mavis/shared/browser-history";
export let AGENT_HISTORY_DEFAULT_LIMIT = 10;
export let AGENT_HISTORY_MAX_LIMIT = 20;
const AGENT_HISTORY_TEXT_LIMIT = 256;
const AGENT_HISTORY_TITLE_LIMIT = 256;
/** Visits read per store query, and how many queries one call may make. */
const AGENT_HISTORY_PAGE_SIZE = 100;
const AGENT_HISTORY_MAX_PAGES = 5;
const ISO_SINCE = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u;
const INVALID_SINCE = 'since must be an ISO date (2026-11-20, local midnight) or date-time (2026-11-20T09:30 local, or 2026-11-20T09:30:00Z).';
/**
 * Reads the user's global built-in Browser history for the Agent: newest
 * first, one entry per page, URLs without credentials, query or fragment (the
 * rule Network diagnostics use). Read-only; titles are untrusted page text.
 */
export function readAgentBrowserHistory(reader, rawArgs) {
    const since = parseSince(rawArgs.since);
    if (since === null)
        return { success: false, code: 'INVALID_INPUT', error: INVALID_SINCE };
    const text = typeof rawArgs.text === 'string' ? rawArgs.text.trim().slice(0, AGENT_HISTORY_TEXT_LIMIT) : '';
    const needle = text.toLowerCase();
    const limit = clampLimit(rawArgs.limit);
    if (!reader)
        return historyUnavailable();
    const entries = [];
    const seen = new Set();
    let before;
    let hasMore = false;
    try {
        for (let page = 0; page < AGENT_HISTORY_MAX_PAGES; page += 1) {
            const { visits, nextCursor } = reader.queryVisits({
                ...(text ? { text, matchSanitizedUrl: true } : {}),
                limit: AGENT_HISTORY_PAGE_SIZE,
                ...(before ? { before } : {}),
            });
            let done = nextCursor === null;
            for (const visit of visits) {
                if (since !== undefined && visit.visitTime < since) {
                    done = true;
                    break;
                }
                const url = sanitizeAgentHistoryUrl(visit.url);
                if (!url)
                    continue;
                const fullTitle = visit.title.trim();
                // Mirrors BrowserHistoryStore.queryVisits({ matchSanitizedUrl: true }) on the full
                // stored title (up to 1024 chars) and secret-stripped URL so custom/in-memory readers
                // enforce the exact same boundary against query and fragment text.
                if (needle &&
                    !url.toLowerCase().includes(needle) &&
                    !fullTitle.toLowerCase().includes(needle)) {
                    continue;
                }
                if (seen.has(url))
                    continue;
                if (entries.length >= limit) {
                    hasMore = true;
                    done = true;
                    break;
                }
                seen.add(url);
                entries.push({
                    title: fullTitle.slice(0, AGENT_HISTORY_TITLE_LIMIT),
                    url,
                    visitedAt: formatLocalTimestamp(visit.visitTime),
                });
            }
            if (done)
                break;
            before = nextCursor ?? undefined;
            // Older visits remain unread once the query budget is spent.
            if (page === AGENT_HISTORY_MAX_PAGES - 1)
                hasMore = true;
        }
    }
    catch {
        return historyUnavailable();
    }
    return { success: true, entries, hasMore };
}
/** Strips credentials, query and fragment via Browser Core while preserving up to 8192 chars. */
function sanitizeAgentHistoryUrl(value) {
    if (typeof value !== 'string')
        return '';
    const trimmed = value.trim();
    if (!trimmed)
        return '';
    return stripDiagnosticUrlSecrets(trimmed).slice(0, BROWSER_HISTORY_MAX_URL_LENGTH);
}
function historyUnavailable() {
    return {
        success: false,
        code: 'BROWSER_HISTORY_UNAVAILABLE',
        error: 'Browser history is not available right now.',
    };
}
function clampLimit(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return AGENT_HISTORY_DEFAULT_LIMIT;
    return Math.min(AGENT_HISTORY_MAX_LIMIT, Math.max(1, Math.floor(value)));
}
/** undefined: no lower bound; null: not an ISO date or date-time. */
function parseSince(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    const match = ISO_SINCE.exec(trimmed);
    if (!match)
        return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const midnight = new Date(year, month - 1, day);
    if (midnight.getFullYear() !== year ||
        midnight.getMonth() !== month - 1 ||
        midnight.getDate() !== day) {
        return null;
    }
    if (!match[4])
        return midnight.getTime();
    // A date-time without an offset is local time, as in Date.parse.
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}
function formatLocalTimestamp(time) {
    const date = new Date(time);
    const pad = (value) => String(value).padStart(2, '0');
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const absolute = Math.abs(offset);
    return (`${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
        `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`);
}
