/**
 * `summary_json` carried by a Work Share version. The packer in local-runtime-v2
 * produces it; the server only validates size/structure and stores it verbatim.
 * It is display-only: install consent is always recomputed from the verified package.
 */
export const WORK_SHARE_SUMMARY_SCHEMA = 'work-share-summary-v1';
/** Only remote HTTPS images; local files, inline documents and credential URLs are excluded. */
export function normalizeWorkShareImages(value) {
    if (!Array.isArray(value))
        return [];
    return value.slice(0, 8).flatMap((item) => {
        if (!item || typeof item !== 'object' || typeof item.url !== 'string' || item.url.length > 2048)
            return [];
        try {
            const url = new URL(item.url);
            if (url.protocol !== 'https:' || url.username || url.password)
                return [];
            return [
                { url: url.href, ...(typeof item.alt === 'string' ? { alt: item.alt.slice(0, 200) } : {}) },
            ];
        }
        catch {
            return [];
        }
    });
}
function normalizeEntries(value) {
    if (!Array.isArray(value))
        return [];
    return value.slice(0, 100).flatMap((item) => {
        if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim())
            return [];
        const icon = normalizeWorkShareImages([{ url: item.iconUrl }])[0]?.url;
        return [
            {
                name: item.name.slice(0, 200),
                ...(typeof item.description === 'string'
                    ? { description: item.description.slice(0, 1000) }
                    : {}),
                ...(icon ? { iconUrl: icon } : {}),
            },
        ];
    });
}
/** Example prompts an author confirms when sharing (archon-server enforces the same caps). */
export const WORK_SHARE_EXAMPLE_COUNT = 3;
export const WORK_SHARE_EXAMPLE_MAX_LENGTH = 200;
export const WORK_SHARE_AUTHOR_MAX_LENGTH = 100;
/** Length in Unicode code points, matching the server's rune count. */
function codePointLength(value) {
    return [...value].length;
}
function truncateCodePoints(value, max) {
    const points = [...value];
    return points.length > max ? points.slice(0, max).join('') : value;
}
/**
 * Lenient cleanup for display and prefill: trimmed, non-empty, truncated, unique, at most
 * {@link WORK_SHARE_EXAMPLE_COUNT}. Anything that is not a string array yields `[]`.
 */
export function normalizeWorkShareExamples(value) {
    if (!Array.isArray(value))
        return [];
    const examples = [];
    for (const item of value) {
        if (typeof item !== 'string')
            continue;
        const text = truncateCodePoints(item.trim(), WORK_SHARE_EXAMPLE_MAX_LENGTH);
        if (!text || examples.includes(text))
            continue;
        examples.push(text);
        if (examples.length === WORK_SHARE_EXAMPLE_COUNT)
            break;
    }
    return examples;
}
/**
 * Per-input issues of the author's examples after trimming; `undefined` marks a valid input.
 * A duplicate is reported on the later input only.
 */
export function workShareExampleIssues(values) {
    const seen = new Set();
    return values.map((value) => {
        const text = value.trim();
        if (!text)
            return 'required';
        if (codePointLength(text) > WORK_SHARE_EXAMPLE_MAX_LENGTH)
            return 'too_long';
        if (seen.has(text))
            return 'duplicate';
        seen.add(text);
        return undefined;
    });
}
/** Strict publish check: 1..3 trimmed, non-empty, bounded and unique examples. */
export function isValidWorkShareExamples(values) {
    return (values.length > 0 &&
        values.length <= WORK_SHARE_EXAMPLE_COUNT &&
        values.every((value) => value === value.trim()) &&
        workShareExampleIssues(values).every((issue) => issue === undefined));
}
/** Manifest author as stored in a summary: trimmed and truncated; empty yields `undefined`. */
export function normalizeWorkShareAuthor(value) {
    if (typeof value !== 'string')
        return undefined;
    const text = truncateCodePoints(value.trim(), WORK_SHARE_AUTHOR_MAX_LENGTH);
    return text || undefined;
}
/**
 * A Mini App share (`WorkShareKind.MINI_APP`): a local Plugin package with a Mini App entry
 * (`package.json` `mcode.miniApp`). Other capabilities it bundles do not change the kind;
 * archon-server and the installer apply the same rule. Package layout, download and install
 * are the same as a Plugin; only the resource kind differs.
 */
export function hasMiniAppCapability(capabilities) {
    return capabilities?.miniApp === true;
}
/** Parses `summary_json` defensively; returns undefined for absent or foreign payloads. */
export function parseWorkShareSummary(json) {
    if (!json)
        return undefined;
    let value;
    try {
        value = JSON.parse(json);
    }
    catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null)
        return undefined;
    const record = value;
    if (record.schema !== WORK_SHARE_SUMMARY_SCHEMA)
        return undefined;
    if (record.kind !== 'plugin' && record.kind !== 'skill')
        return undefined;
    if (typeof record.name !== 'string')
        return undefined;
    const { examples: rawExamples, author: rawAuthor, showcase, applications, skills, mcpServers, skillMarkdown, skillMarkdownTruncated, contentUpdatedAtMs, ...rest } = record;
    const examples = normalizeWorkShareExamples(rawExamples);
    const author = normalizeWorkShareAuthor(rawAuthor);
    return {
        ...rest,
        ...(Array.isArray(showcase) ? { showcase: normalizeWorkShareImages(showcase) } : {}),
        ...(Array.isArray(applications) ? { applications: normalizeEntries(applications) } : {}),
        ...(Array.isArray(skills) ? { skills: normalizeEntries(skills) } : {}),
        ...(Array.isArray(mcpServers) ? { mcpServers: normalizeEntries(mcpServers) } : {}),
        ...(typeof skillMarkdown === 'string'
            ? {
                skillMarkdown: skillMarkdown.slice(0, 65536),
                skillMarkdownTruncated: skillMarkdownTruncated === true || skillMarkdown.length > 65536,
            }
            : {}),
        ...(examples.length > 0 ? { examples } : {}),
        ...(author ? { author } : {}),
        ...(isUnixMs(contentUpdatedAtMs) ? { contentUpdatedAtMs } : {}),
    };
}
function isUnixMs(value) {
    return (typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= 0 &&
        Number.isFinite(new Date(value).getTime()));
}
//# sourceMappingURL=summary.js.map