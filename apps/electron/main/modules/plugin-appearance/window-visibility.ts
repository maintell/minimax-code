/**
 * Tells the main window's renderer when the window is minimized or hidden (closed to the tray)
 * and when it comes back. Page visibility does not follow every one of these cases, so the
 * plugin video wallpaper pauses on this signal too (spec 2.14).
 *
 * The native `hide`/`show` events are not enough: on macOS they follow occlusion, so hiding a
 * window that other windows already cover (close to the tray from behind) or showing it again
 * without bringing it to the front emits neither. The window's own `hide`, `show` and
 * `showInactive` are therefore wrapped to report the state right after every call, wherever it
 * comes from (close button, tray, Dock, notifications, deep links).
 */

const WRAPPED_METHODS = ['hide', 'show', 'showInactive'];
/**
 * Forwards visibility changes of `window` while `isMainRenderer` accepts its contents (checked at
 * every change, since a window registers as the main renderer after it is created). The same
 * state is not sent twice in a row.
 */
export function forwardWindowVisibility(window, channel, isMainRenderer) {
    let lastSent = null;
    const send = () => {
        if (window.isDestroyed() || window.webContents.isDestroyed())
            return;
        if (!isMainRenderer(window.webContents))
            return;
        const hidden = window.isMinimized() || !window.isVisible();
        if (hidden === lastSent)
            return;
        lastSent = hidden;
        window.webContents.send(channel, hidden);
    };
    const events = ['minimize', 'restore', 'hide', 'show'];
    for (const event of events)
        window.on(event, send);
    // A new preload has no previous state, including when reloaded while minimized.
    const onDocumentReady = () => {
        lastSent = null;
        send();
    };
    window.webContents.on('dom-ready', onDocumentReady);
    const originals = new Map();
    for (const name of WRAPPED_METHODS) {
        const original = window[name];
        if (typeof original !== 'function')
            continue;
        originals.set(name, { original, own: Object.prototype.hasOwnProperty.call(window, name) });
        window[name] = function reportAfterVisibilityCall() {
            original.call(window);
            send();
        };
    }
    return () => {
        if (window.isDestroyed())
            return;
        if (!window.webContents.isDestroyed()) {
            window.webContents.removeListener('dom-ready', onDocumentReady);
        }
        for (const event of events)
            window.removeListener(event, send);
        for (const [name, { original, own }] of originals) {
            if (own)
                window[name] = original;
            else
                delete window[name];
        }
    };
}
