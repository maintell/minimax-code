/** A session's `state` is released after this long without a program. */
const BROWSER_PROGRAM_STATE_IDLE_MS = 10 * 60_000;
/** The `state` one program leaves for the next, as JSON. */
export const BROWSER_PROGRAM_STATE_MAX_BYTES = 256 * 1024;
/**
 * `state` of Browser programs, per Browser session (the chat session the
 * provider keys its pages by), in memory. Pages and locators in it are plain
 * data, so no QuickJS runtime has to stay alive between programs.
 */
export class BrowserProgramStateStore {
    idleMs;
    entries = new Map();
    constructor(idleMs = BROWSER_PROGRAM_STATE_IDLE_MS) {
        this.idleMs = idleMs;
    }
    /** Reading counts as use: the idle clock starts again. */
    read(sessionId) {
        const entry = this.entries.get(sessionId);
        if (!entry)
            return {};
        this.set(sessionId, entry.state);
        return entry.state;
    }
    write(sessionId, json) {
        this.set(sessionId, { json });
    }
    /**
     * A program's state could not be saved: the next program starts with an empty state (never the
     * earlier one, which the program meant to replace) and is told why.
     */
    drop(sessionId, notSaved) {
        this.set(sessionId, { notSaved });
    }
    clearSession(sessionId) {
        const entry = this.entries.get(sessionId);
        if (entry)
            clearTimeout(entry.timer);
        this.entries.delete(sessionId);
    }
    clear() {
        for (const entry of this.entries.values())
            clearTimeout(entry.timer);
        this.entries.clear();
    }
    set(sessionId, state) {
        const previous = this.entries.get(sessionId);
        if (previous)
            clearTimeout(previous.timer);
        const timer = setTimeout(() => this.entries.delete(sessionId), this.idleMs);
        timer.unref?.();
        this.entries.set(sessionId, { state, timer });
    }
}
//# sourceMappingURL=state-store.js.map