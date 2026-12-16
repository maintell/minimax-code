import { splitMarkdownProtectedSegments } from './asset-markup/markdown-protected.js';
export const BUNNY_LINK_KINDS = ['task', 'space', 'cron'];
export const BUNNY_LINK_ID_SOURCE = '[A-Za-z0-9_-]+';
const targetSource = `#bunny/(${BUNNY_LINK_KINDS.join('|')})/(${BUNNY_LINK_ID_SOURCE})`;
const targetPattern = new RegExp(`^${targetSource}$`, 'u');
export const BUNNY_MARKDOWN_LINK_SOURCE = String.raw `\[((?:\\.|[^\]\\\n])*)\]\((${targetSource})\)`;
const markdownPattern = new RegExp(BUNNY_MARKDOWN_LINK_SOURCE, 'gu');
export function formatBunnyLink(target) {
    return `#bunny/${target.kind}/${target.id}`;
}
export function parseBunnyLink(href) {
    const match = targetPattern.exec(href ?? '');
    if (!match?.[1] || !match[2])
        return;
    return { kind: match[1], id: match[2] };
}
/** Markdown outside code blocks and inline code: the only place a Bunny link is a link. */
function linkableSegments(text) {
    return splitMarkdownProtectedSegments(text).flatMap((segment) => segment.type === 'protected' ? [] : [segment.content]);
}
/**
 * The text with each Bunny link reduced to its label. A `#bunny/...` target only navigates
 * inside this device's Bunny panel, so text leaving it (copy, IM, TUI, search) keeps the words,
 * not the target. Code keeps its literal text.
 */
export function stripBunnyLinks(text) {
    if (!text.includes('](#bunny/'))
        return text;
    return splitMarkdownProtectedSegments(text)
        .map((segment) => segment.type === 'protected'
        ? segment.content
        : segment.content.replace(markdownPattern, (_match, label) => label.replace(/\\([\\[\]])/gu, '$1')))
        .join('');
}
export function bunnyLinksInText(text) {
    if (!text.includes('](#bunny/'))
        return [];
    return linkableSegments(text).flatMap((segment) => [...segment.matchAll(markdownPattern)].flatMap((match) => {
        const target = parseBunnyLink(match[2]);
        return target ? [target] : [];
    }));
}
//# sourceMappingURL=bunny-links.js.map