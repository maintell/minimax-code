/** Per-plugin, per-minute quotas (two.md §3 调用入口检查). */
export const EXTENSION_QUOTAS = {
    httpFetch: 60,
    mcpCall: 60,
    toast: 6,
};
/** Bounds of one `ctx.http.fetch`; `responseMaxBytes` counts decoded bytes, as they are read. */
export const HTTP_FETCH_LIMITS = {
    timeoutMs: 30_000,
    responseMaxBytes: 4 * 1024 * 1024,
    bodyMaxLength: 4_194_304,
};
/**
 * `ctx.command.register` budgets. A session's snapshot is one renderer frame: past `perSession`
 * commands it could no longer fit the stream and the session's palette would reconnect-loop, so
 * the excess registration is refused. `registerCallsPerActivation` bounds the calls that change a
 * command, each of which costs a snapshot; a plugin registers its commands once, in `session.start`.
 */
export const COMMAND_REGISTRATION = {
    perSession: 32,
    registerCallsPerActivation: 64,
};
const WINDOW_MS = 60_000;
/** Sliding one-minute window keyed by plugin id, on an injected clock. */
export class PerPluginRateLimiter {
    limit;
    now;
    hits = new Map();
    dropping = new Set();
    constructor(limit, now = Date.now) {
        this.limit = limit;
        this.now = now;
    }
    tryTake(pluginId) {
        return this.take(pluginId) === 'allowed';
    }
    take(pluginId) {
        const now = this.now();
        const recent = (this.hits.get(pluginId) ?? []).filter((at) => now - at < WINDOW_MS);
        this.hits.set(pluginId, recent);
        if (recent.length < this.limit) {
            recent.push(now);
            this.dropping.delete(pluginId);
            return 'allowed';
        }
        if (this.dropping.has(pluginId))
            return 'dropped';
        this.dropping.add(pluginId);
        return 'first-drop';
    }
}
//# sourceMappingURL=quota.js.map