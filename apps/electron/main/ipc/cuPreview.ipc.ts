import { BrowserWindow, ipcMain } from "electron";
import { isDev } from "../config";
import { DEV_SERVER_URL, DISPLAY_NAME } from "../config/constants";
import { inspectCuaPreview, readCuaShadowFrame, readCuaShadowCard, onCuaShadowCardChange, setCuaShadowTakeover, holdCuaShadow, readCuaShadowFallbackReason, rearmCuaShadow } from "../modules/local-runtime/computer-use/cua-preview";
import { readShadowDesktopSupport, readShadowDesktopAccount, saveShadowDesktopCredentials, clearShadowDesktopCredentials, enableShadowDesktop, signOutForShadowDesktop, readUseHostDesktopPreference, writeUseHostDesktopPreference, readHostDesktopChoicePreference, allowHostDesktopForSessionPreference } from "../modules/local-runtime/computer-use/shadow-desktop-setup";
import { openScreenCaptureSettings, closeScreenCaptureGuide } from "../modules/screenshot/capture-permission";
import { getScreenPermissionStatus } from "../modules/screenshot/permission";
function trustedHostRenderer(event) {
    if (event.sender.isDestroyed() ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame)
        return false;
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed() || owner.webContents.id !== event.sender.id)
        return false;
    try {
        const url = new URL(event.sender.getURL());
        if (url.pathname !== '/archon' && url.pathname !== '/archon/')
            return false;
        return isDev
            ? url.origin === new URL(DEV_SERVER_URL).origin
            : url.protocol === 'app:' && url.hostname === '.';
    }
    catch {
        return false;
    }
}
export function setupCuPreviewIPC() {
    let stopped = false;
    ipcMain.handle('cu:preview:inspect', async (event, sessionId, capture) => {
        if (!trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            sessionId.length > 256 ||
            typeof capture !== 'boolean')
            return null;
        return inspectCuaPreview(sessionId, capture);
    });
    // Windows shadow desktop: frames and the user's takeover, scoped to the published target.
    ipcMain.handle('cu:preview:frame', async (event, sessionId, highRes) => {
        if (!trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            sessionId.length > 256 ||
            (highRes !== undefined && typeof highRes !== 'boolean'))
            return null;
        return readCuaShadowFrame(sessionId, highRes === true).catch(() => null);
    });
    // The shadow desktop card outlives the turn: last frame, idle logoff and how it ended.
    ipcMain.handle('cu:preview:shadow', async (event, sessionId, refresh, highRes) => {
        if (!trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            sessionId.length > 256 ||
            typeof refresh !== 'boolean' ||
            (highRes !== undefined && typeof highRes !== 'boolean'))
            return null;
        return readCuaShadowCard(sessionId, refresh, highRes === true).catch(() => null);
    });
    // Phase changes only, never frames: the renderer decides whether a notice is useful.
    const stopShadowEvents = onCuaShadowCardChange((sessionId, phase) => {
        for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed())
                window.webContents.send('cu:preview:shadow-phase', sessionId, phase);
        }
    });
    ipcMain.handle('cu:preview:takeover', async (event, sessionId, takeover) => {
        if (stopped ||
            !trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            sessionId.length > 256 ||
            typeof takeover !== 'boolean')
            return false;
        return setCuaShadowTakeover(sessionId, takeover).catch(() => false);
    });
    // A takeover prompt in the conversation is waiting: postpone the idle logoff.
    ipcMain.handle('cu:preview:hold', async (event, sessionId) => {
        if (stopped ||
            !trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            sessionId.length > 256)
            return false;
        return holdCuaShadow(sessionId).catch(() => false);
    });
    // Windows background desktop setup: read-only support check, and the user's explicit
    // "turn on" (one UAC prompt by the verified host; never started without this click).
    ipcMain.handle('cu:preview:shadowSupport', async (event) => trustedHostRenderer(event) ? readShadowDesktopSupport() : null);
    ipcMain.handle('cu:preview:shadowFallbackReason', async (event) => trustedHostRenderer(event) ? readCuaShadowFallbackReason() : null);
    ipcMain.handle('cu:preview:shadowAccount', async (event) => trustedHostRenderer(event) ? readShadowDesktopAccount() : null);
    ipcMain.handle('cu:preview:saveShadowCredentials', async (event, input) => {
        if (stopped || !trustedHostRenderer(event) || !input || typeof input !== 'object')
            return null;
        const { username, password } = input;
        if (typeof password !== 'string' ||
            !password ||
            password.length > 512 ||
            (username !== undefined && (typeof username !== 'string' || username.length > 512)))
            return 'failed';
        return saveShadowDesktopCredentials({ username, password }, rearmCuaShadow);
    });
    ipcMain.handle('cu:preview:clearShadowCredentials', async (event) => {
        if (stopped || !trustedHostRenderer(event))
            return false;
        return clearShadowDesktopCredentials();
    });
    ipcMain.handle('cu:preview:enableShadowDesktop', async (event) => {
        if (stopped || !trustedHostRenderer(event))
            return null;
        return enableShadowDesktop(rearmCuaShadow);
    });
    // "Sign out now" on the setup card while a new sign-in is pending: only the user's click, and
    // main checks the pending sign-in again before Windows signs out (never forced).
    ipcMain.handle('cu:preview:signOutForShadowDesktop', async (event) => {
        if (stopped || !trustedHostRenderer(event))
            return null;
        return signOutForShadowDesktop().catch(() => 'failed');
    });
    // "Use my desktop when the background desktop is unavailable": on by default; turned off,
    // Computer Use refuses to run on the user's own desktop. Only the user's switch writes it.
    ipcMain.handle('cu:preview:useHostDesktop', async (event) => trustedHostRenderer(event) ? readUseHostDesktopPreference().catch(() => null) : null);
    ipcMain.handle('cu:preview:setUseHostDesktop', async (event, value) => {
        if (stopped || !trustedHostRenderer(event) || typeof value !== 'boolean')
            return null;
        return writeUseHostDesktopPreference(value).catch(() => null);
    });
    // Never chosen: the setup card asks once. "Use my desktop this time" covers one conversation.
    ipcMain.handle('cu:preview:hostDesktopChoice', async (event) => trustedHostRenderer(event) ? readHostDesktopChoicePreference().catch(() => null) : null);
    ipcMain.handle('cu:preview:useHostDesktopForSession', async (event, sessionId) => {
        if (stopped ||
            !trustedHostRenderer(event) ||
            typeof sessionId !== 'string' ||
            !sessionId ||
            sessionId.length > 256)
            return null;
        return allowHostDesktopForSessionPreference(sessionId).catch(() => null);
    });
    // Preview capture uses this Desktop app's own Screen Recording grant, separate from the
    // Computer Use component. Advisory only: it never gates Computer Use activation.
    ipcMain.handle('cu:preview:desktopPermission', (event) => trustedHostRenderer(event)
        ? { status: getScreenPermissionStatus(), appName: DISPLAY_NAME }
        : null);
    ipcMain.handle('cu:preview:openDesktopPermissionSettings', async (event) => {
        if (stopped || !trustedHostRenderer(event))
            return;
        await openScreenCaptureSettings();
    });
    return () => {
        stopped = true;
        stopShadowEvents();
        closeScreenCaptureGuide();
    };
}
