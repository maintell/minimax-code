/**
 * The only Browser / Mini App renderer backend. Telemetry, crash evidence and
 * feedback metadata still carry this value so dashboards keep one dimension;
 * every producer and allowlist must read it from here.
 */
export const BROWSER_RENDERER_BACKEND = 'webview';
/**
 * Backend values a reader may still meet in data written by an earlier build:
 * crash session markers and queued outbox records. `web-contents-view` is the
 * retired native host; history keeps its real host instead of becoming `other`.
 * New events only ever write BROWSER_RENDERER_BACKEND.
 */
export const BROWSER_RECORDED_RENDERER_BACKENDS = new Set([
    BROWSER_RENDERER_BACKEND,
    'web-contents-view',
]);
//# sourceMappingURL=browser-telemetry.js.map