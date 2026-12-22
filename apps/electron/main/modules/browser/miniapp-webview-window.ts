import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";
import { registerTransparentWindow } from "../../windows/utils";
import { browserGuestRegistry } from "./browser-guest-registry.js";
function defaultWebviewHostAssets() {
    return {
        preload: path.join(__dirname, 'webview-host-preload.js'),
        html: path.join(__dirname, '../../../webview-host/index.html'),
    };
}
export function createMiniAppWebviewWindow(options, callbacks) {
    return createWebviewHostWindow(options, defaultWebviewHostAssets(), callbacks);
}
/**
 * The window that hosts Browser and Mini App `<webview>` guests. The app uses
 * the built assets next to this module; the Electron smokes, which run from a
 * bundle in a temporary directory, pass the assets they built.
 */
export function createWebviewHostWindow(options, assets, callbacks) {
    const window = new BrowserWindow({
        ...options,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            webviewTag: true,
            preload: assets.preload,
        },
    });
    // getBackgroundColor() drops alpha, so theme sync would paint a declared
    // transparent pop-out with the Host theme color unless it is registered.
    if (options.transparent === true)
        registerTransparentWindow(window);
    const file = assets.html;
    const url = pathToFileURL(file).href;
    browserGuestRegistry.install(window, (candidate) => candidate === url, 'miniapp_window');
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace)
            callbacks?.onHostRecovering?.(window.webContents);
    });
    const load = () => {
        void window.loadFile(file).catch(() => {
            if (!window.isDestroyed())
                window.destroy();
        });
    };
    let recoveredHost = false;
    window.webContents.on('render-process-gone', () => {
        if (window.isDestroyed())
            return;
        // One automatic host recovery, never an unbounded crash/reload loop. A
        // second crash returns the logical Mini App to the FilePanel retry path.
        if (recoveredHost)
            window.destroy();
        else {
            recoveredHost = true;
            callbacks?.onHostRecovering?.(window.webContents);
            load();
        }
    });
    load();
    return window;
}
