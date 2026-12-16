/**
 * Work share short code: Crockford Base32, exactly 10 characters.
 * Input is case-insensitive and accepts the Crockford aliases `O→0` and `I/L→1`.
 * Dependency-free so Next server metadata, Electron Main and the runtime share one rule.
 */
export const WORK_SHARE_CODE_LENGTH = 10;
/** Canonical (already normalized) share code. */
export const WORK_SHARE_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{10}$/u;
const DEFAULT_PATH_PREFIXES = ['/s/'];
/** Returns the canonical upper-case code, or `undefined` for anything that is not a valid code. */
export function normalizeWorkShareCode(value) {
    if (typeof value !== 'string')
        return undefined;
    const code = value.trim().toUpperCase().replace(/O/gu, '0').replace(/[IL]/gu, '1');
    return WORK_SHARE_CODE_PATTERN.test(code) ? code : undefined;
}
/**
 * Finds the first share link in free text (e.g. a pasted message). The host may
 * not continue a longer hostname (`evilshare.mcode.cn`) and the code may not
 * continue into more alphanumerics. Returns `undefined` when the first
 * link-shaped match does not carry a valid code.
 */
export function matchWorkShareUrl(text, options) {
    const originsByHost = new Map();
    for (const origin of options.origins) {
        const host = new URL(origin).host.toLowerCase();
        if (!originsByHost.has(host))
            originsByHost.set(host, origin);
    }
    const prefixes = options.pathPrefixes ?? DEFAULT_PATH_PREFIXES;
    if (originsByHost.size === 0 || prefixes.length === 0)
        return undefined;
    const pattern = new RegExp(`(?:^|[^\\w.-])(?:https?://)?(${[...originsByHost.keys()].map(escapeRegExp).join('|')})` +
        `(?:${prefixes.map(escapeRegExp).join('|')})` +
        `([0-9a-z]{${WORK_SHARE_CODE_LENGTH}})(?![0-9a-z])`, 'iu');
    const match = pattern.exec(text);
    if (!match)
        return undefined;
    const code = normalizeWorkShareCode(match[2]);
    const origin = originsByHost.get((match[1] ?? '').toLowerCase());
    return code && origin ? { code, origin } : undefined;
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
}
//# sourceMappingURL=share-code.js.map