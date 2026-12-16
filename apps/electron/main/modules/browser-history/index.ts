import path from "node:path";
import { session, app } from "electron";
import { getCategoryLogger } from "../../utils/logger";
import { EMBEDDED_BROWSER_PARTITION } from "../browser/partitions";
import { BROWSER_HISTORY_FILE_NAME, BrowserHistoryStore } from "./browser-history-store";
const logger = getCategoryLogger('archon');
const changeListeners = new Set();
let store = null;
let disposed = false;
/** Next to the Browser partition's own Chromium data (`Partitions/mavis-browser`). */
export function resolveBrowserHistoryFilePath() {
    let directory = null;
    try {
        directory = session.fromPartition(EMBEDDED_BROWSER_PARTITION).storagePath;
    }
    catch {
        directory = null;
    }
    return path.join(directory || path.join(app.getPath('userData'), 'Partitions', 'mavis-browser'), BROWSER_HISTORY_FILE_NAME);
}
/** The one history store of this app run, created on first use; null after shutdown. */
export function getBrowserHistoryStore() {
    if (disposed)
        return null;
    if (store)
        return store;
    const created = new BrowserHistoryStore({
        filePath: resolveBrowserHistoryFilePath(),
        logger: {
            info: (payload) => logger.info(payload),
            warn: (payload) => logger.warn(payload),
        },
    });
    created.onChange((kind) => {
        for (const listener of changeListeners) {
            try {
                listener(kind);
            }
            catch {
                // One subscriber must not stop the others.
            }
        }
    });
    store = created;
    return store;
}
export function subscribeBrowserHistoryChanges(listener) {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
}
/** Closes the database when the app shuts down; history is not recorded after that. */
export function disposeBrowserHistoryStore() {
    disposed = true;
    const current = store;
    store = null;
    current?.close();
}
