import { findMarkdownProtectedRanges, isIndexInMarkdownProtectedRange, replaceMarkdownOutsideProtected, } from './asset-markup/markdown-protected.js';
const FIELDS = ['title', 'reason', 'accepted', 'rules', 'inputs', 'outputs'];
// Comparison operators can appear in quoted rule values. Only a delimiter outside
// quotes ends the tag.
const SUGGESTION_TAG = /<genui-miniapp-suggestion(?=[\s/])((?:[^<>"]|"[^"]*")*?)\/>/gu;
/** Keeps the general GenUI parser's tag boundaries intact for quoted comparison rules. */
export function normalizeMiniAppSuggestionTags(text) {
    if (!text.includes('<genui-miniapp-suggestion'))
        return text;
    return replaceMarkdownOutsideProtected(text, SUGGESTION_TAG, (tag, body) => typeof body === 'string'
        ? `<genui-miniapp-suggestion${body.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}/>`
        : tag);
}
/** Removes generated card metadata from assistant prose while keeping code examples. */
export function stripMiniAppSuggestionTags(text) {
    if (!text.includes('<genui-miniapp-suggestion'))
        return text;
    return replaceMarkdownOutsideProtected(text, SUGGESTION_TAG, '');
}
export function readMiniAppSuggestion(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const fields = value;
    if (Object.keys(fields).length !== FIELDS.length)
        return undefined;
    const brief = {};
    let length = 0;
    for (const key of FIELDS) {
        const text = fields[key];
        if (typeof text !== 'string')
            return undefined;
        length += text.length;
        if (length > 6000 ||
            !text.trim() ||
            /^(?:[.\s…]+|tbd|todo|n\/a|待补充|待确认)$/iu.test(text.trim()))
            return undefined;
        brief[key] = text.trim();
    }
    return brief;
}
export function readMiniAppSuggestionResult(raw) {
    let value = raw;
    if (typeof raw === 'string') {
        try {
            value = JSON.parse(raw);
        }
        catch {
            return undefined;
        }
    }
    const result = value;
    if (result?.isError || result?.details?.kind !== 'miniapp_suggestion')
        return undefined;
    return readMiniAppSuggestion(result.details.miniapp_suggestion);
}
export function readMiniAppSuggestionBrief(attributes) {
    const brief = readMiniAppSuggestion(attributes);
    if (brief)
        for (const key of FIELDS)
            brief[key] = decode(brief[key]);
    return brief;
}
/** Only one complete tag outside Markdown code can be reviewed. */
export function miniAppSuggestionFromText(text) {
    if (!text.includes('<genui-miniapp-suggestion'))
        return undefined;
    const protectedRanges = findMarkdownProtectedRanges(text);
    const outsideCode = ({ index }) => index !== undefined && !isIndexInMarkdownProtectedRange(index, protectedRanges);
    const tags = [...text.matchAll(SUGGESTION_TAG)].filter(outsideCode);
    const starts = [...text.matchAll(/<genui-miniapp-suggestion\b/gu)].filter(outsideCode);
    if (tags.length !== 1 || starts.length !== 1)
        return undefined;
    const body = tags[0]?.[1];
    if (body === undefined)
        return undefined;
    const attributes = {};
    let offset = 0;
    const pattern = /\s+([a-z]+)\s*=\s*"([^"]*)"/gy;
    while (offset < body.length) {
        if (!body.slice(offset).trim())
            break;
        pattern.lastIndex = offset;
        const match = pattern.exec(body);
        if (!match ||
            match[1] === undefined ||
            match[2] === undefined ||
            Object.hasOwn(attributes, match[1]))
            return undefined;
        attributes[match[1]] = match[2];
        offset = pattern.lastIndex;
    }
    return readMiniAppSuggestionBrief(attributes);
}
function decode(value) {
    return value
        .replace(/&(?:quot|apos|lt|gt|amp);/gu, (entity) => ({
        '&quot;': '"',
        '&apos;': "'",
        '&lt;': '<',
        '&gt;': '>',
        '&amp;': '&',
    })[entity] ?? entity)
        .trim();
}
//# sourceMappingURL=miniapp-suggestion.js.map