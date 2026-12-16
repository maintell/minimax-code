/**
 * Work Share secret scan rules (client side).
 *
 * The server-side Go scanner (archon_server internal/domain/work_share/scan)
 * implements the same rules; both repositories keep `secret-scan-vectors.json`
 * byte-identical. Rule semantics:
 * - a file is text iff its bytes are valid UTF-8 (`isWorkShareText`); NUL bytes
 *   are allowed and removed before matching, other files are skipped;
 * - content is split on `\n` (a trailing `\r` stays on the line), line numbers
 *   are 1-based;
 * - hits are ordered by line, then rule order below, then match position;
 * - every non-overlapping match of every rule is reported unless the rule's
 *   exemption accepts the value;
 * - the masked value keeps the first 4 characters of the secret followed by `****`.
 *
 * Engine parity with Go RE2: patterns avoid the `u` and `i` flags, lookaround
 * and `\s`. Whitespace is spelled `[ \t]`, `\b` is ASCII-only in both engines,
 * and GENERIC_SECRET matches an ASCII-lowercased copy of the line (A-Z → a-z
 * only, so offsets are unchanged) instead of relying on engine case folding.
 * Token rules without a lookbehind consume one leading boundary character; the
 * secret value is always the last capture group and ends the match.
 */
const PLACEHOLDER_PATTERN = /(?:example|placeholder|dummy|replace|your[_-]|xxxx|test[_-]?only)/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const DOTTED_EXPRESSION_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
const ASCII_DIGIT_PATTERN = /[0-9]/g;
function asciiLower(value) {
    return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}
function isPlaceholder(value) {
    return PLACEHOLDER_PATTERN.test(asciiLower(value));
}
/** `sk-` keys are random; dictionary-like slugs (CSS classes etc.) carry < 2 digits. */
function isSkKeyExempt(value) {
    return isPlaceholder(value) || (value.match(ASCII_DIGIT_PATTERN)?.length ?? 0) < 2;
}
/**
 * Credential-named assignment values that are placeholders, `$VAR` / `${VAR}`
 * environment references, bare environment variable names, or dotted code
 * expressions such as `process.env.OPENAI_API_KEY` (JWTs excluded).
 */
function isGenericSecretExempt(value) {
    return (value.startsWith('$') ||
        isPlaceholder(value) ||
        ENVIRONMENT_NAME_PATTERN.test(value) ||
        (DOTTED_EXPRESSION_PATTERN.test(value) && !value.startsWith('eyJ')));
}
const SECRET_SCAN_RULES = [
    {
        id: 'PRIVATE_KEY',
        pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
        valueGroup: 0,
    },
    { id: 'AWS_ACCESS_KEY', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, valueGroup: 0 },
    { id: 'ALIYUN_ACCESS_KEY', pattern: /\bLTAI[0-9A-Za-z]{12,30}\b/g, valueGroup: 0 },
    {
        id: 'GITHUB_TOKEN',
        pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g,
        valueGroup: 0,
    },
    { id: 'SLACK_TOKEN', pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, valueGroup: 0 },
    {
        id: 'SK_ANT_API_KEY',
        pattern: /(?:^|[^A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{32,})/g,
        valueGroup: 1,
        exempt: isSkKeyExempt,
    },
    {
        id: 'OPENAI_API_KEY',
        pattern: /(?:^|[^A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{32,})/g,
        valueGroup: 1,
        exempt: (value) => value.startsWith('sk-ant-') || isSkKeyExempt(value),
    },
    {
        id: 'GITLAB_TOKEN',
        pattern: /(?:^|[^A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{20,})/g,
        valueGroup: 1,
        exempt: isPlaceholder,
    },
    {
        // A key that ends in a credential word (`api_key`, `OPENAI_API_KEY`,
        // `"DB_PASSWORD"`, `_authToken`, ...), an optional closing quote, then
        // `:`, `=` or `:=` and a value of 16+ token characters.
        id: 'GENERIC_SECRET',
        pattern: /(?:api[_.-]?key|access[_.-]?token|auth[_.-]?token|refresh[_.-]?token|client[_.-]?secret|secret[_.-]?(?:access[_.-]?)?key|passwd|password|cookie)["']?[ \t]*(?::=|[:=])[ \t]*["'`]?([a-z0-9+/_.=-]{16,})/g,
        valueGroup: 1,
        asciiCaseInsensitive: true,
        exempt: isGenericSecretExempt,
    },
];
export const SECRET_SCAN_RULE_IDS = SECRET_SCAN_RULES.map((rule) => rule.id);
export function maskSecretValue(value) {
    return `${value.slice(0, 4)}****`;
}
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decodeWorkShareText(content) {
    try {
        return UTF8_DECODER.decode(content);
    }
    catch {
        return undefined;
    }
}
/**
 * Work Share text definition shared with the server (Go `scan.IsText`): the
 * bytes are valid UTF-8. NUL bytes do not make a file binary.
 */
export function isWorkShareText(content) {
    return decodeWorkShareText(content) !== undefined;
}
export function scanTextForSecrets(path, text) {
    const hits = [];
    const lines = text.replaceAll('\u0000', '').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        const lowered = asciiLower(line);
        for (const rule of SECRET_SCAN_RULES) {
            const subject = rule.asciiCaseInsensitive ? lowered : line;
            for (const match of subject.matchAll(rule.pattern)) {
                const matched = match[rule.valueGroup];
                if (matched === undefined)
                    continue;
                // The value group always ends the match; read it from the original line.
                const end = (match.index ?? 0) + match[0].length;
                const value = line.slice(end - matched.length, end);
                if (rule.exempt?.(value))
                    continue;
                hits.push({ path, line: index + 1, ruleId: rule.id, maskedValue: maskSecretValue(value) });
            }
        }
    }
    return hits;
}
/** Scans one file; non-text (invalid UTF-8) files are skipped. */
export function scanFileForSecrets(path, content) {
    const text = decodeWorkShareText(content);
    return text === undefined ? [] : scanTextForSecrets(path, text);
}
//# sourceMappingURL=secret-scan.js.map