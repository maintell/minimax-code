import { ipcMain, BrowserWindow } from "electron";
import { BROWSER_HISTORY_MAX_URL_LENGTH, BROWSER_HISTORY_MAX_FAVICON_URL_LENGTH, BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH, BROWSER_HISTORY_MAX_VISIT_QUERY_LIMIT, isBrowserHistoryTimestamp, BROWSER_HISTORY_MAX_URL_QUERY_LIMIT, BROWSER_HISTORY_MAX_RESTORE_VISITS } from "@mavis/shared/browser-history";
import { IPC_CHANNELS } from "../config/constants";
import { getBrowserHistoryStore, subscribeBrowserHistoryChanges, disposeBrowserHistoryStore } from "../modules/browser-history";
import { isBrowserHistoryRetentionDays } from "../modules/browser-history/browser-history-store";
import { getEmbeddedBrowserManager } from "../modules/browser/embedded-browser-manager";
import { trustedPreviewHost } from "./preview-host-guard";
const CHANGE_BROADCAST_DELAY_MS = 250;
/** Bounds the payload only; the store cuts titles to what it keeps. */
const MAX_TITLE_LENGTH = 65536;
const MAX_DELETE_VISIT_IDS = 10000;
const MAX_DELETE_URLS = 1000;
const MAX_TRANSITION = 4294967295;
const HANDLED_CHANNELS = [
    IPC_CHANNELS.BROWSER_HISTORY_QUERY_VISITS,
    IPC_CHANNELS.BROWSER_HISTORY_QUERY_URLS,
    IPC_CHANNELS.BROWSER_HISTORY_DELETE_VISITS,
    IPC_CHANNELS.BROWSER_HISTORY_RESTORE_VISITS,
    IPC_CHANNELS.BROWSER_HISTORY_CLEAR,
    IPC_CHANNELS.BROWSER_HISTORY_GET_RETENTION,
    IPC_CHANNELS.BROWSER_HISTORY_PREVIEW_RETENTION,
    IPC_CHANNELS.BROWSER_HISTORY_SET_RETENTION,
    IPC_CHANNELS.BROWSER_BOOKMARKS_LIST,
    IPC_CHANNELS.BROWSER_BOOKMARKS_ADD,
    IPC_CHANNELS.BROWSER_BOOKMARKS_REMOVE,
];
const INVALID = Symbol('invalid');
function failure(errorCode) {
    return { success: false, errorCode };
}
function availableStore() {
    try {
        const store = getBrowserHistoryStore();
        return store?.isAvailable() ? store : null;
    }
    catch {
        return null;
    }
}
/** Sender check, then arguments, then the store; every store error reads as unavailable. */
function register(channel, parse, run) {
    ipcMain.handle(channel, (event, raw) => {
        if (!trustedPreviewHost(event))
            return failure('untrusted_sender');
        const params = parse(raw);
        if (!params)
            return failure('invalid_request');
        const store = availableStore();
        if (!store)
            return failure('unavailable');
        try {
            const result = run(store, params);
            return result ? { success: true, ...result } : failure('invalid_request');
        }
        catch {
            return failure('unavailable');
        }
    });
}
function asRecord(raw) {
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : null;
}
function optionalRecord(raw) {
    return raw === undefined || raw === null ? {} : asRecord(raw);
}
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function isUrlText(value) {
    return (typeof value === 'string' && value.length > 0 && value.length <= BROWSER_HISTORY_MAX_URL_LENGTH);
}
function optionalString(value, maxLength) {
    if (value === undefined)
        return undefined;
    return typeof value === 'string' && value.length <= maxLength ? value : INVALID;
}
function optionalFaviconUrl(value) {
    if (value === undefined || value === null)
        return value;
    return typeof value === 'string' && value.length <= BROWSER_HISTORY_MAX_FAVICON_URL_LENGTH
        ? value
        : INVALID;
}
function optionalLimit(value, max) {
    if (value === undefined)
        return undefined;
    return isPositiveInteger(value) ? Math.min(value, max) : INVALID;
}
export function parseQueryVisitsParams(raw) {
    const input = optionalRecord(raw);
    if (!input)
        return null;
    const text = optionalString(input.text, BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH);
    const limit = optionalLimit(input.limit, BROWSER_HISTORY_MAX_VISIT_QUERY_LIMIT);
    if (text === INVALID || limit === INVALID)
        return null;
    let before;
    if (input.before !== undefined && input.before !== null) {
        const cursor = asRecord(input.before);
        if (!cursor ||
            !isBrowserHistoryTimestamp(cursor.visitTime) ||
            !isPositiveInteger(cursor.visitId)) {
            return null;
        }
        before = { visitTime: cursor.visitTime, visitId: cursor.visitId };
    }
    return {
        ...(text ? { text } : {}),
        ...(before ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
    };
}
export function parseQueryUrlsParams(raw) {
    const input = optionalRecord(raw);
    if (!input)
        return null;
    const text = optionalString(input.text, BROWSER_HISTORY_MAX_SEARCH_TEXT_LENGTH);
    const limit = optionalLimit(input.limit, BROWSER_HISTORY_MAX_URL_QUERY_LIMIT);
    if (text === INVALID || limit === INVALID)
        return null;
    return { ...(text ? { text } : {}), ...(limit !== undefined ? { limit } : {}) };
}
export function parseDeleteParams(raw) {
    const input = asRecord(raw);
    if (!input)
        return null;
    const visitIds = input.visitIds ?? [];
    const urls = input.urls ?? [];
    if (!Array.isArray(visitIds) ||
        visitIds.length > MAX_DELETE_VISIT_IDS ||
        !visitIds.every(isPositiveInteger)) {
        return null;
    }
    if (!Array.isArray(urls) || urls.length > MAX_DELETE_URLS || !urls.every(isUrlText))
        return null;
    if (visitIds.length === 0 && urls.length === 0)
        return null;
    return { visitIds: [...visitIds], urls: [...urls] };
}
export function parseRestoreVisits(raw) {
    if (!Array.isArray(raw) || raw.length > BROWSER_HISTORY_MAX_RESTORE_VISITS)
        return null;
    const visits = [];
    for (const item of raw) {
        const visit = asRecord(item);
        if (!visit || !isUrlText(visit.url) || !isBrowserHistoryTimestamp(visit.visitTime))
            return null;
        const title = optionalString(visit.title, MAX_TITLE_LENGTH);
        const faviconUrl = optionalFaviconUrl(visit.faviconUrl);
        const transition = visit.transition;
        if (title === INVALID || title === undefined || faviconUrl === INVALID)
            return null;
        if (typeof transition !== 'number' ||
            !Number.isInteger(transition) ||
            transition < 0 ||
            transition > MAX_TRANSITION) {
            return null;
        }
        if (visit.visitId !== undefined && !isPositiveInteger(visit.visitId))
            return null;
        visits.push({
            ...(visit.visitId !== undefined ? { visitId: visit.visitId } : {}),
            url: visit.url,
            title,
            faviconUrl: faviconUrl ?? null,
            visitTime: visit.visitTime,
            transition,
        });
    }
    return visits;
}
export function parseClearParams(raw) {
    const input = optionalRecord(raw);
    if (!input)
        return null;
    if (input.since === undefined || input.since === null)
        return {};
    return isBrowserHistoryTimestamp(input.since) ? { since: input.since } : null;
}
export function parseRetentionParams(raw) {
    const input = asRecord(raw);
    return input && isBrowserHistoryRetentionDays(input.days) ? { days: input.days } : null;
}
export function parseBookmarkAddParams(raw) {
    const input = asRecord(raw);
    if (!input || !isUrlText(input.url))
        return null;
    const title = optionalString(input.title, MAX_TITLE_LENGTH);
    const faviconUrl = optionalFaviconUrl(input.faviconUrl);
    if (title === INVALID || faviconUrl === INVALID)
        return null;
    return {
        url: input.url,
        ...(title !== undefined ? { title } : {}),
        ...(faviconUrl !== undefined ? { faviconUrl } : {}),
    };
}
export function parseBookmarkRemoveParams(raw) {
    const input = asRecord(raw);
    return input && isUrlText(input.url) ? { url: input.url } : null;
}
function clearTabNavigationHistory() {
    try {
        getEmbeddedBrowserManager().clearAllNavigationHistory();
    }
    catch {
        // The history store is already cleared; tab back/forward entries are best effort.
    }
}
/** Coalesces store changes and tells every window which list to re-read; carries no URLs. */
function startChangeBroadcast() {
    const pendingKinds = new Set();
    let timer = null;
    const flush = () => {
        timer = null;
        const kinds = [...pendingKinds];
        pendingKinds.clear();
        for (const window of BrowserWindow.getAllWindows()) {
            if (window.isDestroyed() || window.webContents.isDestroyed())
                continue;
            for (const kind of kinds) {
                window.webContents.send(IPC_CHANNELS.BROWSER_HISTORY_CHANGED, { kind });
            }
        }
    };
    const unsubscribe = subscribeBrowserHistoryChanges((kind) => {
        pendingKinds.add(kind);
        if (timer)
            return;
        timer = setTimeout(flush, CHANGE_BROADCAST_DELAY_MS);
        timer.unref?.();
    });
    return () => {
        unsubscribe();
        if (timer)
            clearTimeout(timer);
        timer = null;
        pendingKinds.clear();
    };
}
export function setupBrowserHistoryIPC() {
    register(IPC_CHANNELS.BROWSER_HISTORY_QUERY_VISITS, parseQueryVisitsParams, (store, params) => store.queryVisits(params));
    register(IPC_CHANNELS.BROWSER_HISTORY_QUERY_URLS, parseQueryUrlsParams, (store, params) => ({
        entries: store.queryUrls(params),
    }));
    register(IPC_CHANNELS.BROWSER_HISTORY_DELETE_VISITS, parseDeleteParams, (store, params) => store.deleteVisits(params));
    register(IPC_CHANNELS.BROWSER_HISTORY_RESTORE_VISITS, parseRestoreVisits, (store, visits) => ({
        restoredCount: store.restoreVisits(visits),
    }));
    register(IPC_CHANNELS.BROWSER_HISTORY_CLEAR, parseClearParams, (store, params) => {
        const deletedCount = store.clear(params);
        // "All time" also takes away the way back: open tabs keep only their current page.
        if (params.since === undefined)
            clearTabNavigationHistory();
        return { deletedCount };
    });
    register(IPC_CHANNELS.BROWSER_HISTORY_GET_RETENTION, () => ({}), (store) => ({ days: store.getRetentionDays() }));
    register(IPC_CHANNELS.BROWSER_HISTORY_PREVIEW_RETENTION, parseRetentionParams, (store, params) => ({
        expiringCount: store.countExpiring(params.days),
    }));
    register(IPC_CHANNELS.BROWSER_HISTORY_SET_RETENTION, parseRetentionParams, (store, params) => store.setRetentionDays(params.days));
    register(IPC_CHANNELS.BROWSER_BOOKMARKS_LIST, () => ({}), (store) => ({ bookmarks: store.listBookmarks() }));
    register(IPC_CHANNELS.BROWSER_BOOKMARKS_ADD, parseBookmarkAddParams, (store, params) => store.addBookmark(params));
    register(IPC_CHANNELS.BROWSER_BOOKMARKS_REMOVE, parseBookmarkRemoveParams, (store, params) => ({
        removed: store.removeBookmark(params.url),
    }));
    const stopBroadcast = startChangeBroadcast();
    return () => {
        for (const channel of HANDLED_CHANNELS)
            ipcMain.removeHandler(channel);
        stopBroadcast();
        disposeBrowserHistoryStore();
    };
}
