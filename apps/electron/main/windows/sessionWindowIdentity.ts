/**
 * Identity of independent Session windows, kept free of Electron and window
 * module imports so IPC handlers can route by caller without loading the
 * whole window stack.
 *
 * A window is marked as soon as its BrowserWindow exists, before its page has
 * loaded, so window controls from a still-loading Session window never fall
 * through to the main window.
 */
const sessionWindowIds = new Set();
const sessionWebContentsIds = new Set();
export function markSessionWindow(window) {
    const { id } = window;
    const contentsId = window.webContents.id;
    sessionWindowIds.add(id);
    sessionWebContentsIds.add(contentsId);
    window.once('closed', () => {
        sessionWindowIds.delete(id);
        sessionWebContentsIds.delete(contentsId);
    });
}
export function isSessionWindow(window) {
    return Boolean(window && !window.isDestroyed() && sessionWindowIds.has(window.id));
}
/**
 * True when an IPC sender belongs to a Session window. Handlers of app-wide
 * effects (notifications, runtime policy pushes) use it to keep a single
 * producer: the main window.
 */
export function isSessionWindowSender(sender) {
    return Boolean(sender && sessionWebContentsIds.has(sender.id));
}
