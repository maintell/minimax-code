import { ipcRenderer, contextBridge } from "electron";
const EMBEDDED_BROWSER_COMMENT_BRIDGE_EVENT = 'embedded-browser:comment-bridge-event';
const EMBEDDED_BROWSER_AGENT_CURSOR_EVENT = 'embedded-browser:agent-cursor-event';
const EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY = 'embedded-browser:page-shortcut-key';
const EMBEDDED_COMMENT_WORLD_ID = 1004;
const EMBEDDED_AGENT_CURSOR_WORLD_ID = 1005;
const EMBEDDED_COMMENT_BRIDGE_API_KEY = 'mavisEmbeddedBrowserBridge';
const EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY = 'mavisEmbeddedBrowserCursorBridge';
const MAX_PENDING_COMMENT_MESSAGES = 256;
const pendingMessages = [];
let inFlightMessage = null;
let drainPromise = null;
let retryTimer = null;
function scheduleRetry() {
    if (retryTimer)
        return;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        void drainPendingMessages();
    }, 250);
}
function drainPendingMessages() {
    if (drainPromise)
        return drainPromise;
    drainPromise = (async () => {
        while (pendingMessages.length > 0) {
            const pending = pendingMessages[0];
            inFlightMessage = pending;
            try {
                const result = await ipcRenderer.invoke(EMBEDDED_BROWSER_COMMENT_BRIDGE_EVENT, pending.envelope);
                if (result &&
                    typeof result === 'object' &&
                    result.success === false &&
                    result.retryable === true) {
                    scheduleRetry();
                    return;
                }
                pendingMessages.shift();
                pending.resolve(result);
            }
            catch {
                scheduleRetry();
                return;
            }
            finally {
                inFlightMessage = null;
            }
        }
    })().finally(() => {
        drainPromise = null;
    });
    return drainPromise;
}
contextBridge.exposeInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, EMBEDDED_COMMENT_BRIDGE_API_KEY, {
    emitCommentEvent(envelope) {
        if (envelope.type === 'mode-exited') {
            // Reserve one extra slot for the latest exit, without overtaking saved comments.
            // A newer mode round makes an older queued exit stale; never replace an IPC in flight.
            const supersededIndex = pendingMessages.findIndex((pending) => pending !== inFlightMessage && pending.envelope.type === 'mode-exited');
            if (supersededIndex !== -1) {
                const [superseded] = pendingMessages.splice(supersededIndex, 1);
                superseded.resolve({ success: true, dropped: 'superseded-comment-mode' });
            }
        }
        else if (pendingMessages.length >= MAX_PENDING_COMMENT_MESSAGES) {
            return Promise.resolve({ success: false, error: 'Browser comment transport queue is full' });
        }
        return new Promise((resolve) => {
            pendingMessages.push({ envelope, resolve });
            void drainPendingMessages();
        });
    },
});
contextBridge.exposeInIsolatedWorld(EMBEDDED_AGENT_CURSOR_WORLD_ID, EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY, {
    emitCursorEvent(envelope) {
        return ipcRenderer.invoke(EMBEDDED_BROWSER_AGENT_CURSOR_EVENT, envelope);
    },
});
/** The renderer global is the page window; the Node-only unit test harness has none. */
const pageWindow = globalThis;
function reportUnhandledShortcutKey(event) {
    if (!event.isTrusted || event.repeat || event.isComposing)
        return;
    if (!event.ctrlKey && !event.metaKey)
        return;
    const report = {
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        altGraph: event.getModifierState('AltGraph'),
    };
    setTimeout(() => {
        if (event.defaultPrevented)
            return;
        ipcRenderer.send(EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY, report);
    }, 0);
}
pageWindow.addEventListener?.('keydown', reportUnhandledShortcutKey);
