/**
 * Independent Session windows.
 *
 * A Session window renders exactly one local session as a plain chat surface
 * (no sidebar, no side panels). It is a peer renderer of the main window:
 * - each window owns its own runtime MessagePort (requested by the renderer
 *   itself), so streams are isolated per window by the runtime;
 * - it is never registered in WindowManager, so `getMainWindow()` keeps
 *   pointing at the primary product window;
 * - it does NOT install the main window's `abortAllStreams` navigation hook,
 *   because that hook would tear down every other window's protocol streams.
 */
import * as path from "path";
import { BrowserWindow, shell } from "electron";
import { PAGE_URLS, isDev, IPC_CHANNELS } from "../config";
import { waitForServer } from "../utils";
import logger from "../utils/logger";
import { createDesktopRendererWindow } from "./desktopRendererWindow";
import { getTitleBarStyle, ARCHON_MACOS_TRAFFIC_LIGHT_POSITION, getBackgroundColor, DEFAULT_SECURE_WEB_PREFERENCES, shouldDenyWindowOpen } from "./utils";
import { getMainWindow } from "./mainWindow";
import { markSessionWindow } from "./sessionWindowIdentity";
import { SessionWindowRegistry } from "./sessionWindowRegistry";
import { installWindowsTitlebar } from "./windows-titlebar";
export { parseSessionWindowTarget } from "./sessionWindowRegistry";

const DEFAULT_WIDTH = 920;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 520;
const MIN_HEIGHT = 480;
const CASCADE_OFFSET = 32;
const registry = new SessionWindowRegistry(createSessionBrowserWindow);
let sessionRendererIncidentHandler;
/** Register the lifecycle-owned crash/hang observer for every Session window renderer. */
export function setSessionRendererIncidentHandler(handler) {
    sessionRendererIncidentHandler = handler;
}
/** The URL carries only the target session; window identity comes from the preload kind argument. */
export function buildSessionWindowUrl(target) {
    const url = new URL(PAGE_URLS.ARCHON_CHAT);
    url.searchParams.set('source', target.source);
    url.searchParams.set('sessionId', target.sessionId);
    if (target.bunnyMain)
        url.searchParams.set('bunnyMain', '1');
    return url.toString();
}
function resolveInitialBounds() {
    const anchor = BrowserWindow.getFocusedWindow() ?? getMainWindow();
    if (!anchor || anchor.isDestroyed())
        return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
    const anchorBounds = anchor.getBounds();
    const offset = CASCADE_OFFSET * (registry.list().length + 1);
    return {
        width: Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, anchorBounds.width)),
        height: Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, anchorBounds.height)),
        x: anchorBounds.x + offset,
        y: anchorBounds.y + offset,
    };
}
async function createSessionBrowserWindow(target) {
    const isMac = process.platform === 'darwin';
    const isWindows = process.platform === 'win32';
    const url = buildSessionWindowUrl(target);
    if (isDev && !(await waitForServer(PAGE_URLS.ARCHON_CHAT))) {
        throw new Error('session_window_dev_server_unavailable');
    }
    const window = createDesktopRendererWindow('session', {
        ...resolveInitialBounds(),
        minWidth: MIN_WIDTH,
        minHeight: MIN_HEIGHT,
        resizable: true,
        title: 'MiniMax Code',
        autoHideMenuBar: !isMac,
        // Same integrated chrome as the main window: the renderer draws its own
        // in-flow title bar and window controls on Windows.
        titleBarStyle: isWindows ? 'hidden' : getTitleBarStyle(process.platform),
        trafficLightPosition: isMac ? ARCHON_MACOS_TRAFFIC_LIGHT_POSITION : undefined,
        backgroundColor: getBackgroundColor(),
        webPreferences: {
            ...DEFAULT_SECURE_WEB_PREFERENCES,
            scrollBounce: isMac,
            preload: path.join(__dirname, '..', 'preload.js'),
        },
        show: false,
    });
    markSessionWindow(window);
    installWindowsTitlebar(window);
    window.once('ready-to-show', () => {
        if (window.isDestroyed())
            return;
        window.show();
        window.focus();
    });
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
        logger.warn(`[SessionWindow] Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`);
        if (isDev && errorCode !== -3) {
            setTimeout(() => {
                if (!window.isDestroyed())
                    void window.loadURL(url);
            }, 2000);
        }
    });
    // Crash and hang recovery is owned by the lifecycle RendererIncidentController,
    // the same policy as the main window: one automatic reload, then a dialog.
    // It also releases this renderer's runtime streams; the reloaded renderer
    // requests a new MessagePort.
    sessionRendererIncidentHandler?.(window);
    window.webContents.on('before-input-event', (_event, input) => {
        // Mirrors the main window: macOS can drop the DOM keyup of Command
        // shortcuts, so forward the native release for push-to-talk.
        if (input.type === 'keyUp') {
            window.webContents.send(IPC_CHANNELS.ASR_PUSH_TO_TALK_KEY_UP, {
                key: input.key,
                code: input.code,
            });
        }
    });
    window.webContents.setWindowOpenHandler(({ url: linkUrl }) => {
        if (shouldDenyWindowOpen(linkUrl)) {
            void shell.openExternal(linkUrl);
            return { action: 'deny' };
        }
        return { action: 'allow' };
    });
    // Keep the OS-level title in sync with the session title set by the renderer.
    window.on('page-title-updated', (event, title) => {
        if (!title.trim())
            event.preventDefault();
    });
    for (const event of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore', 'closed']) {
        window.on(event, schedulePresenceBroadcast);
    }
    window.on('maximize', () => {
        if (!window.isDestroyed())
            window.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, true);
    });
    window.on('unmaximize', () => {
        if (!window.isDestroyed())
            window.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, false);
    });
    window.on('enter-full-screen', () => {
        if (!window.isDestroyed())
            window.webContents.send(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, true);
    });
    window.on('leave-full-screen', () => {
        if (!window.isDestroyed())
            window.webContents.send(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, false);
    });
    await window.loadURL(url).catch((error) => {
        // did-fail-load owns retry/logging; a rejected load must not leak the window.
        logger.warn(`[SessionWindow] loadURL rejected: ${String(error)}`);
    });
    return window;
}
export async function openSessionWindow(target,
/** `DesktopConfig.sessionWindowLimit`; normalized by the registry (default 5). */
limit) {
    try {
        await registry.open(target, limit);
        // The window joins the registry only after loadURL settles, which can be
        // after its first show/focus broadcast; publish once more so the main window
        // always learns about it without waiting for the next focus change.
        schedulePresenceBroadcast();
        return { success: true };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[SessionWindow] open failed for ${target.sessionId}: ${message}`);
        return { success: false, error: message };
    }
}
/** Closes every Session window. Called on logout/account switch and app quit. */
export function closeAllSessionWindows() {
    registry.closeAll();
    schedulePresenceBroadcast();
}
export { isSessionWindow } from "./sessionWindowIdentity";

/** True when the user is looking at this local session in a focused independent window. */
export function isSessionFocusedInSessionWindow(sessionId) {
    return registry.isSessionFocused({ source: 'local', sessionId });
}
/** Focuses the independent window for a local session when it exists. */
export function focusSessionWindow(sessionId) {
    return registry.focus({ source: 'local', sessionId });
}
/** Local session ids currently open in independent windows, with their visibility. */
export function listSessionWindowPresence() {
    return registry.list().map(({ target, window }) => ({
        sessionId: target.sessionId,
        visible: window.isVisible() && !window.isMinimized(),
        focused: window.isFocused(),
    }));
}
let presenceBroadcastScheduled = false;
/**
 * Tells every main renderer which sessions are being viewed in independent
 * windows, so unread marking and notification suppression treat them as seen.
 * Coalesced to one send per tick; runs after the registry processed `closed`.
 */
function schedulePresenceBroadcast() {
    if (presenceBroadcastScheduled)
        return;
    presenceBroadcastScheduled = true;
    setImmediate(() => {
        presenceBroadcastScheduled = false;
        const presence = listSessionWindowPresence();
        const main = getMainWindow();
        if (!main || main.isDestroyed() || main.webContents.isDestroyed())
            return;
        main.webContents.send(IPC_CHANNELS.SESSION_WINDOW_PRESENCE_CHANGED, presence);
    });
}
