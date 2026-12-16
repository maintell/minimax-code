import { ipcMain } from "electron";
import { WEBVIEW_HOST_CHANNELS, browserGuestRegistry } from "./browser-guest-registry.js";
/**
 * Answers the webview host page's `ready` / `applied` handshake for trusted hosts.
 * setupBrowserWebviewIPC and the Electron smokes share this one implementation, so a
 * protocol change cannot leave a smoke answering an outdated handshake.
 * `onReady` runs after the registry accepts a host. Returns the uninstall function.
 */
export function installWebviewHostHandshake(onReady) {
    ipcMain.handle(WEBVIEW_HOST_CHANNELS.ready, (event) => {
        if (!browserGuestRegistry.isTrusted(event))
            throw new Error('BROWSER_WEBVIEW_UNTRUSTED_HOST');
        const snapshot = browserGuestRegistry.ready(event.sender);
        onReady?.(event.sender);
        return snapshot;
    });
    const applied = (event, id, revision) => {
        if (browserGuestRegistry.isTrusted(event))
            browserGuestRegistry.applied(event.sender, id, revision);
    };
    ipcMain.on(WEBVIEW_HOST_CHANNELS.applied, applied);
    return () => {
        ipcMain.removeHandler(WEBVIEW_HOST_CHANNELS.ready);
        ipcMain.removeListener(WEBVIEW_HOST_CHANNELS.applied, applied);
    };
}
