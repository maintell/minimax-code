/**
 * Pure helpers for detecting local dev server origins in terminal and Agent session output.
 * Shared between Electron main and renderer so extraction and validation follow one contract.
 */
export const MAX_LOCAL_SERVER_HINTS = 20;
// CSI sequences (colors, cursor moves) and OSC sequences (titles, hyperlinks).
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export function stripAnsi(text) {
    return text.replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '');
}
// Forbid hostname/port continuation chars (`localhost.evil`, `localhost-dev`, `localhost:123456`)
// while allowing paths, queries, whitespace, quotes, Markdown pipes/brackets, and CJK punctuation.
const LOCAL_URL_RE = /(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{1,5}))?(?![a-z0-9._:-])/gi;
/**
 * Extract normalized local server origins (e.g. `http://localhost:5173`).
 * Hosts are normalized to `localhost` because `0.0.0.0` and `[::1]` are bind addresses.
 */
export function extractLocalServerOrigins(text) {
    const clean = stripAnsi(text);
    const origins = new Set();
    for (const match of clean.matchAll(LOCAL_URL_RE)) {
        const rawScheme = match[1];
        if (!rawScheme)
            continue;
        const scheme = rawScheme.toLowerCase();
        const rawPort = match[3];
        if (rawPort !== undefined) {
            const portNum = Number(rawPort);
            if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)
                continue;
        }
        const defaultPort = scheme === 'http' ? '80' : '443';
        const port = rawPort && rawPort !== defaultPort ? `:${rawPort}` : '';
        origins.add(`${scheme}://localhost${port}`);
    }
    return Array.from(origins);
}
//# sourceMappingURL=local-server-origins.js.map