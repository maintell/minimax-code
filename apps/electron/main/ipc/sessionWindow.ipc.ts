/**
 * Independent Session window IPC.
 *
 * - SESSION_WINDOW_OPEN: main window asks to open a local session in its own window.
 * - SESSION_WINDOW_OPEN_IN_MAIN: a Session window hands a session (or a target it
 *   cannot show, such as a side panel) back to the main window.
 * - SESSION_WINDOW_OPEN_SETTINGS_IN_MAIN: a Session window has no Settings; it
 *   asks the main window to open the requested page instead.
 * - SESSION_WINDOW_GET_PRESENCE: main window reads which sessions are open elsewhere.
 */
import { BrowserWindow, ipcMain } from "electron";
import { IPC_CHANNELS } from "../config/constants";
import { beginBunnyShortcutWindow, finishBunnyOpenRequest } from "../modules/deeplink/bunny-open";
import { windowManager } from "../windows/manager";
import { getUserInfo, onUserInfoChanged, getDesktopConfig } from "./storage.ipc";
import { closeAllSessionWindows, parseSessionWindowTarget, openSessionWindow, isSessionWindow, listSessionWindowPresence } from "../windows/sessionWindows";
function senderWindow(event) {
    if (event.senderFrame !== event.sender.mainFrame)
        return null;
    const window = BrowserWindow.fromWebContents(event.sender);
    return window && !window.isDestroyed() ? window : null;
}
function isMainProductWindow(window) {
    return Boolean(window && window === windowManager.getWindowByType('archon'));
}
/**
 * Session windows belong to the account that opened them and read its identity
 * only once at startup. Logout and window-type switches already close them; an
 * in-place switch (for example shared OAuth from the TUI) re-initializes only
 * the main window, so close them and cancel pending opens when the real account
 * changes. A profile refresh of the same account keeps them open.
 */
function closeSessionWindowsOnAccountSwitch() {
    let accountId = getUserInfo().realUserID ?? '';
    onUserInfoChanged(() => {
        const next = getUserInfo().realUserID ?? '';
        if (next === accountId)
            return;
        accountId = next;
        closeAllSessionWindows();
    });
}
const SETTINGS_TOKEN_PATTERN = /^[a-z][a-z-]{0,39}$/;
const SETTINGS_TARGET_PATTERN = /^[\w:.-]{1,200}$/;
/**
 * Shape check for a Settings hand-off from a Session window. The main window
 * still validates the page and target against its own Settings model.
 */
export function parseSettingsOpenRequest(value) {
    if (!value || typeof value !== 'object')
        return null;
    const { page, connectionTab, targetId } = value;
    if (typeof page !== 'string' || !SETTINGS_TOKEN_PATTERN.test(page))
        return null;
    return {
        page,
        ...(typeof connectionTab === 'string' && SETTINGS_TOKEN_PATTERN.test(connectionTab)
            ? { connectionTab }
            : {}),
        ...(typeof targetId === 'string' && SETTINGS_TARGET_PATTERN.test(targetId) ? { targetId } : {}),
    };
}
export function setupSessionWindowIPC(options) {
    closeSessionWindowsOnAccountSwitch();
    const openLocalSession = async (value) => {
        // Protocol transport shares a stream across every window.
        if (options.runtimeTransportMode !== 'direct') {
            return { success: false, error: 'unsupported_runtime_transport' };
        }
        const target = parseSessionWindowTarget(value);
        if (!target)
            return { success: false, error: 'invalid_session_target' };
        return openSessionWindow(target, getDesktopConfig().sessionWindowLimit);
    };
    ipcMain.handle(IPC_CHANNELS.SESSION_WINDOW_OPEN, async (event, value) => {
        const sender = senderWindow(event);
        if (!isMainProductWindow(sender) && !isSessionWindow(sender)) {
            return { success: false, error: 'unauthorized_sender' };
        }
        return openLocalSession(value);
    });
    ipcMain.handle(IPC_CHANNELS.DEEPLINK_COMPLETE_BUNNY_OPEN, async (event, requestId, sessionId) => {
        if (!isMainProductWindow(senderWindow(event))) {
            return { success: false, error: 'unauthorized_sender' };
        }
        if (!beginBunnyShortcutWindow(requestId)) {
            return { success: false, error: 'expired_shortcut_request' };
        }
        let opened = false;
        try {
            // A missing ID lets the hidden main window recover and show the error.
            if (!sessionId)
                return { success: false, error: 'bunny_unavailable' };
            const result = await openLocalSession({ source: 'local', sessionId, bunnyMain: true });
            opened = result.success;
            return result;
        }
        finally {
            finishBunnyOpenRequest(requestId, opened);
        }
    });
    ipcMain.handle(IPC_CHANNELS.SESSION_WINDOW_OPEN_IN_MAIN, async (event, value) => {
        if (!isSessionWindow(senderWindow(event))) {
            return { success: false, error: 'unauthorized_sender' };
        }
        const target = parseSessionWindowTarget(value);
        if (!target)
            return { success: false, error: 'invalid_session_target' };
        const main = windowManager.getWindowByType('archon');
        if (!main || main.isDestroyed())
            return { success: false, error: 'main_window_unavailable' };
        windowManager.focusWindowByType('archon');
        main.webContents.send(IPC_CHANNELS.MAIN_WINDOW_SELECT_CHAT, {
            sessionId: target.sessionId,
            source: target.source,
        });
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.SESSION_WINDOW_OPEN_SETTINGS_IN_MAIN, async (event, value) => {
        if (!isSessionWindow(senderWindow(event))) {
            return { success: false, error: 'unauthorized_sender' };
        }
        const request = parseSettingsOpenRequest(value);
        if (!request)
            return { success: false, error: 'invalid_settings_request' };
        const main = windowManager.getWindowByType('archon');
        if (!main || main.isDestroyed())
            return { success: false, error: 'main_window_unavailable' };
        windowManager.focusWindowByType('archon');
        main.webContents.send(IPC_CHANNELS.MENU_OPEN_SETTINGS, request);
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.SESSION_WINDOW_GET_PRESENCE, (event) => {
        if (!isMainProductWindow(senderWindow(event)))
            return [];
        return listSessionWindowPresence();
    });
}
