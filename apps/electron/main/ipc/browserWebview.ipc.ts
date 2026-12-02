import { ipcMain } from "electron";
import { browserGuestRegistry, WEBVIEW_HOST_CHANNELS } from "../modules/browser/browser-guest-registry.js";
import { getEmbeddedBrowserManager } from "../modules/browser/embedded-browser-manager.js";
import { installWebviewHostHandshake } from "../modules/browser/webview-host-handshake.js";
export function setupBrowserWebviewIPC() {
    const uninstallHandshake = installWebviewHostHandshake((host) => {
        const manager = getEmbeddedBrowserManager();
        void manager.recoverDetachedWebviews(host);
        void manager.recoverInlineWebviews(host);
    });
    const takeOver = (event, id) => {
        if (!browserGuestRegistry.isTrusted(event))
            return;
        const guest = browserGuestRegistry.guestForView(event.sender, id);
        if (guest)
            getEmbeddedBrowserManager().takeOverWebviewGuest(guest);
    };
    ipcMain.on(WEBVIEW_HOST_CHANNELS.takeOver, takeOver);
    return () => {
        ipcMain.removeListener(WEBVIEW_HOST_CHANNELS.takeOver, takeOver);
        uninstallHandshake();
    };
}
