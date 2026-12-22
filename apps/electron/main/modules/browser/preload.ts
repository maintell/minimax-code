import { ipcRenderer, contextBridge } from "electron";
const EMBEDDED_BROWSER_COMMENT_BRIDGE_EVENT = 'embedded-browser:comment-bridge-event';
const EMBEDDED_BROWSER_AGENT_CURSOR_EVENT = 'embedded-browser:agent-cursor-event';
const EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY = 'embedded-browser:page-shortcut-key';
const EMBEDDED_COMMENT_WORLD_ID = 1004;
const EMBEDDED_AGENT_CURSOR_WORLD_ID = 1005;
// Must match EMBEDDED_COMMENT_BRIDGE_API_KEY in embedded-comment-bridge.ts;
// Main reads the transport through that key, and this preload stays import-free.
const EMBEDDED_COMMENT_BRIDGE_API_KEY = 'mavisEmbeddedBrowserBridge';
const EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY = 'mavisEmbeddedBrowserCursorBridge';
const MAX_PENDING_COMMENT_MESSAGES = 256;
const pendingMessages = [];
let inFlightMessage = null;
let drainPromise = null;
let retryTimer = null;
const drainWaiters = [];
function flushDrainWaiters() {
    if (pendingMessages.length > 0 || drainPromise || retryTimer)
        return;
    while (drainWaiters.length > 0) {
        drainWaiters.shift()?.();
    }
}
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
        flushDrainWaiters();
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
    /**
     * Resolves once every queued comment event has finished delivering to Main,
     * including one waiting out a retryable backpressure gap. Main awaits this
     * before turning comment mode off so a comment the user already saved is
     * never rejected for arriving after the mode changed.
     */
    whenCommentQueueIdle() {
        if (pendingMessages.length === 0 && !drainPromise && !retryTimer)
            return Promise.resolve();
        return new Promise((resolve) => {
            drainWaiters.push(() => resolve());
        });
    },
});
contextBridge.exposeInIsolatedWorld(EMBEDDED_AGENT_CURSOR_WORLD_ID, EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY, {
    emitCursorEvent(envelope) {
        return ipcRenderer.invoke(EMBEDDED_BROWSER_AGENT_CURSOR_EVENT, envelope);
    },
});
const STANDALONE_MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'Fn']);
/** The renderer global is the page window; the Node-only unit test harness has none. */
const pageWindow = globalThis;
function reportUnhandledShortcutKey(event) {
    if (!event.isTrusted || event.repeat || event.isComposing)
        return;
    const fnKey = event.getModifierState('Fn');
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !fnKey)
        return;
    if (STANDALONE_MODIFIER_KEYS.has(event.key))
        return;
    const report = {
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        altGraph: event.getModifierState('AltGraph'),
        ...(fnKey ? { fnKey: true } : {}),
    };
    setTimeout(() => {
        if (event.defaultPrevented)
            return;
        // Report at once, even while comment events are still queued or waiting out
        // a retryable backpressure gap: Main keeps the comment-toggle ordering (it
        // waits for the tab's in-flight comment tasks and drains this queue before
        // turning comment mode off), so an unrelated shortcut such as browsing
        // history is never held behind the comment transport.
        ipcRenderer.send(EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY, report);
    }, 0);
}
// Capture phase so inputs that stopPropagation without preventDefault (such as
// the comment composer textarea) still let unhandled host shortcuts through;
// setTimeout(0) still waits for the page to call preventDefault first.
pageWindow.addEventListener?.('keydown', reportUnhandledShortcutKey, true);
