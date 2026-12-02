import { randomUUID } from "node:crypto";
import path from "node:path";
import { createStorageCleanupState } from "./storage-cleanup-state";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const PASS_EXPIRY_MS = 10 * 60 * 1000;
/** Resolve effective roots in Main; never accept a renderer-supplied directory or partition. */
export function createDesktopStorageCleanup(options) {
    const state = createStorageCleanupState(options.userDataDir);
    const passes = new Map();
    const now = options.nowMs ?? Date.now;
    const currentRoot = () => path.resolve(options.resolveDataDir());
    let pending = Promise.resolve();
    const host = {
        async begin(mode) {
            const startedAtMs = now();
            for (const [id, pass] of passes)
                if (startedAtMs - pass.startedAtMs > PASS_EXPIRY_MS)
                    passes.delete(id);
            const id = randomUUID();
            const dataDir = currentRoot();
            passes.set(id, {
                mode,
                dataDir,
                startedAtMs,
            });
            return id;
        },
        complete(id, cancelled = false) {
            const operation = pending.then(async () => {
                const pass = passes.get(id);
                passes.delete(id);
                if (!pass ||
                    now() - pass.startedAtMs > PASS_EXPIRY_MS ||
                    !samePath(pass.dataDir, currentRoot()))
                    throw new Error('storage_cleanup_expired');
                const lastCacheAtMs = await state.loadBrowserCacheCleanedAt();
                const cacheDue = pass.mode === 'manual' || !lastCacheAtMs || now() - lastCacheAtMs >= WEEK_MS;
                const browser = !cancelled && cacheDue
                    ? await clearBrowserCaches(options.browserSessions(), now)
                    : undefined;
                const hostReports = browser ? [browser] : [];
                if (!cancelled && options.cleanInstalledUpdates) {
                    try {
                        hostReports.push(await options.cleanInstalledUpdates());
                    }
                    catch {
                        hostReports.push({
                            policy: 'installer_cache',
                            outcome: 'partial',
                            deletedEntries: 0,
                            deletedBytes: 0,
                            durationMs: 0,
                        });
                    }
                }
                if (browser?.outcome === 'ok') {
                    try {
                        await state.saveBrowserCacheCleanedAt(now());
                    }
                    catch (error) {
                        options.onStateError?.(error);
                    }
                }
                return hostReports;
            });
            pending = operation.then(() => undefined, () => undefined);
            return operation;
        },
    };
    return {
        host,
        abandon: (id) => {
            passes.delete(id);
        },
    };
}
function samePath(left, right) {
    return process.platform === 'win32'
        ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
        : path.resolve(left) === path.resolve(right);
}
/** Chromium APIs clear HTTP and compiled scripts; cookies and site storage are untouched. */
async function clearBrowserCaches(sessions, now) {
    const started = now();
    let deletedBytes = 0;
    let failed = false;
    for (const browser of new Set(sessions)) {
        let before;
        try {
            before = await browser.getCacheSize();
        }
        catch {
            /* The clear itself can still succeed. */
        }
        try {
            await browser.clearCache();
            await browser.clearCodeCaches({});
        }
        catch {
            failed = true;
        }
        try {
            if (before !== undefined)
                deletedBytes += Math.max(0, before - (await browser.getCacheSize()));
        }
        catch {
            /* Disk observations still capture released space. */
        }
    }
    return {
        policy: 'browser_cache',
        outcome: failed ? 'partial' : 'ok',
        deletedEntries: 0,
        deletedBytes,
        durationMs: now() - started,
    };
}
