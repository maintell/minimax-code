/** Default tunables. config.ts spreads this so each resolve starts from a fresh object. */
export const AGENT_STOP_DETECTOR_DEFAULTS = {
    debounceMs: 500,
    maxActiveSpanMs: 30 * 60 * 1000, // 30 min
};
// ── AgentStop detector config parsing ───────────────────────────
export function parseAgentStopDetectorConfig(raw) {
    const defaults = AGENT_STOP_DETECTOR_DEFAULTS;
    const obj = raw.agentStop;
    if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) {
        return { ...defaults };
    }
    const o = obj;
    const rawDebounce = o.debounceMs;
    const rawSpan = o.maxActiveSpanMs;
    // `0` is a meaningful operator opt-out for both knobs (no debounce, no
    // active-span backstop). Reject negatives / non-finite values back to
    // defaults so a malformed config can't silently disable the detector.
    return {
        debounceMs: typeof rawDebounce === 'number' && Number.isFinite(rawDebounce) && rawDebounce >= 0
            ? rawDebounce
            : defaults.debounceMs,
        maxActiveSpanMs: typeof rawSpan === 'number' && Number.isFinite(rawSpan) && rawSpan >= 0
            ? rawSpan
            : defaults.maxActiveSpanMs,
    };
}
//# sourceMappingURL=agent-stop-detector-config.js.map