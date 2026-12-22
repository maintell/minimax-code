/**
 * Session Window registry.
 *
 * Owns the identity of independent Session windows: one window per
 * `source:sessionId`, de-duplicated across concurrent open requests. It holds
 * no Electron imports so the ownership rules stay unit-testable; the Electron
 * wiring lives in `sessionWindows.ts`.
 */
import { isSessionWindowSessionId } from "@mavis/shared/desktop-runtime";
export function sessionWindowKey(target) {
    return `${target.source}:${target.sessionId}`;
}
/** Validates an untrusted IPC payload. Returns null for anything but a local session id. */
export function parseSessionWindowTarget(value) {
    if (!value || typeof value !== 'object')
        return null;
    const candidate = value;
    if (candidate.source !== 'local')
        return null;
    if (!isSessionWindowSessionId(candidate.sessionId)) {
        return null;
    }
    return {
        source: 'local',
        sessionId: candidate.sessionId,
        ...(candidate.bunnyMain === true ? { bunnyMain: true } : {}),
    };
}
/** Default number of Session windows open at the same time (`DesktopConfig.sessionWindowLimit`). */
export let DEFAULT_SESSION_WINDOW_LIMIT = 5;
const MAX_SESSION_WINDOW_LIMIT = 20;
/** Error returned when opening one more window would exceed the configured limit. */
export let SESSION_WINDOW_LIMIT_REACHED = 'session_window_limit_reached';
/** Reads a configured limit; anything but an integer in 1..20 falls back to the default. */
export function normalizeSessionWindowLimit(value) {
    return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= MAX_SESSION_WINDOW_LIMIT
        ? value
        : DEFAULT_SESSION_WINDOW_LIMIT;
}
export class SessionWindowRegistry {
    constructor(createWindow) {
        this.createWindow = createWindow;
        this.windows = new Map();
        this.pending = new Map();
        /** Bumped by closeAll so a creation that started before logout/quit is discarded. */
        this.generation = 0;
    }
    /**
     * Focuses the existing window for the target, or creates exactly one.
     * A new window beyond `limit` is refused; already open sessions are still focused.
     */
    async open(target, limit = DEFAULT_SESSION_WINDOW_LIMIT) {
        const key = sessionWindowKey(target);
        const existing = this.get(target);
        if (existing) {
            focusWindow(existing);
            return existing;
        }
        const inFlight = this.pending.get(key);
        if (inFlight)
            return inFlight;
        if (this.list().length + this.pending.size >= normalizeSessionWindowLimit(limit)) {
            throw new Error(SESSION_WINDOW_LIMIT_REACHED);
        }
        const generation = this.generation;
        const creation = this.createWindow(target)
            .then((window) => {
            if (generation !== this.generation) {
                // closeAll ran while this window was being created (logout / quit).
                if (!window.isDestroyed())
                    window.destroy();
                throw new Error('session_window_cancelled');
            }
            this.windows.set(key, window);
            window.once('closed', () => {
                if (this.windows.get(key) === window)
                    this.windows.delete(key);
            });
            return window;
        })
            .finally(() => {
            if (this.pending.get(key) === creation)
                this.pending.delete(key);
        });
        this.pending.set(key, creation);
        return creation;
    }
    get(target) {
        const key = sessionWindowKey(target);
        const window = this.windows.get(key);
        if (!window)
            return null;
        if (window.isDestroyed()) {
            this.windows.delete(key);
            return null;
        }
        return window;
    }
    list() {
        const result = [];
        for (const [key, window] of this.windows) {
            if (window.isDestroyed()) {
                this.windows.delete(key);
                continue;
            }
            const separator = key.indexOf(':');
            result.push({
                target: {
                    source: key.slice(0, separator),
                    sessionId: key.slice(separator + 1),
                },
                window,
            });
        }
        return result;
    }
    /** Whether the user is currently looking at this session in an independent window. */
    isSessionFocused(target) {
        const window = this.get(target);
        return Boolean(window && window.isVisible() && window.isFocused());
    }
    /** Focuses the session's independent window when one exists. */
    focus(target) {
        const window = this.get(target);
        if (!window)
            return false;
        focusWindow(window);
        return true;
    }
    /**
     * Closes every Session window and discards ones still being created.
     * Uses close() (not destroy) so each renderer unloads normally (runtime
     * connections released); Session windows never veto their own close.
     */
    closeAll() {
        this.generation += 1;
        for (const { window } of this.list()) {
            if (!window.isDestroyed())
                window.close();
        }
        this.windows.clear();
    }
}

function focusWindow(window) {
    if (window.isMinimized())
        window.restore();
    window.show();
    window.focus();
}
