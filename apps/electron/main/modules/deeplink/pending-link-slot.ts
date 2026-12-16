/**
 * One pending deep-link value that main keeps until the main layout claims it.
 * A link can arrive before any renderer listens (cold start, still loading), so
 * the latest accepted value waits here. Signed out, it is dropped: the login (or
 * onboarding) page does not hold it for later. Each value is handed out once.
 *
 * Callers validate the link first and pass only an accepted value to
 * `remember`; `setup` installs the claim IPC and the sign-out drop.
 */
import { app, ipcMain } from "electron";
import { logger } from "../../utils";
import { windowManager } from "../../windows";
/** Only the main (archon) window can act on a link; the others mean signed out. */
export function isSignedOutWindow(type) {
    return type === 'login' || type === 'onboarding';
}
export function createPendingDeepLinkSlot(options) {
    const { action, channel } = options;
    let pending = null;
    /** A cold start (or a logout) that lands on the login page drops the value. */
    const dropWhenSignedOutWindowShows = (window) => {
        window.once('show', () => {
            if (pending && isSignedOutWindow(windowManager.getTypeByWindowId(window.id))) {
                pending = null;
                logger.info(`[DeepLink] Dropped ${action}: signed out`);
            }
        });
    };
    return {
        remember(value) {
            if (isSignedOutWindow(windowManager.getWindowType())) {
                logger.info(`[DeepLink] Dropped ${action}: signed out`);
                return;
            }
            pending = value;
            logger.info(`[DeepLink] Queued ${action} request`);
        },
        setup() {
            app.on('browser-window-created', (_event, window) => dropWhenSignedOutWindowShows(window));
            ipcMain.handle(channel, () => {
                const value = pending;
                pending = null;
                return value;
            });
        },
    };
}
