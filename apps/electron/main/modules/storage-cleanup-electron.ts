import { app, session } from "electron";
import { createDesktopStorageCleanup } from "./storage-cleanup";
import { resolveLocalRuntimeDataDir } from "./local-runtime/data-dir";
import { EMBEDDED_BROWSER_PARTITION, MINIAPP_BROWSER_PARTITION } from "./browser/partitions";
import logger from "../utils/logger";
import { getInstalledUpdateCache } from "./updater/installed-cache-electron";
let cleanup;
function initializeCleanup() {
    return (cleanup ?? (cleanup = createDesktopStorageCleanup({
        resolveDataDir: resolveLocalRuntimeDataDir,
        userDataDir: app.getPath('userData'),
        browserSessions: () => [
            session.fromPartition(EMBEDDED_BROWSER_PARTITION),
            session.fromPartition(MINIAPP_BROWSER_PARTITION),
        ],
        cleanInstalledUpdates: () => getInstalledUpdateCache().clean(),
        onStateError: (error) => logger.warn(`[Storage] Browser cache timestamp save failed: ${String(error)}`),
    })));
}
// Native storage capabilities are resolved after the Runtime starts, never while forking it.
const lazyCleanup = {
    host: {
        begin: (mode) => initializeCleanup().host.begin(mode),
        complete: (id, cancelled) => initializeCleanup().host.complete(id, cancelled),
    },
    abandon: (id) => cleanup?.abandon(id),
};
export function getDesktopStorageCleanup() {
    return lazyCleanup;
}
