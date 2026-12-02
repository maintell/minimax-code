/**
 * The system-reminder tag rule every reminder owner and the request tail share, with no other
 * dependency, so any module can use it without an import cycle.
 */
/**
 * Any opening or closing system-reminder tag, however spaced, also one that ends the text: wrapped
 * in a block, a line break follows it. A complete block holds none inside.
 */
function tagPattern(names) {
    const alternatives = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
    return String.raw `<(\s*\/?\s*(?:${alternatives}))(?=[\s/>]|$)`;
}
const SYSTEM_REMINDER_TAG = tagPattern(['system-reminder']);
/**
 * Text quoted inside a block of the caller's own, with every opening or closing tag of these names
 * made inert the same way as a system-reminder tag; `system-reminder` belongs in the list of any
 * text that reaches the model.
 */
export function escapeQuotedTags(text, names) {
    return text.replace(new RegExp(tagPattern(names), 'giu'), '<\\$1');
}
/** Text carried inside a reminder block, with every system-reminder tag in it made inert. */
export function escapeSystemReminderTags(text) {
    return escapeQuotedTags(text, ['system-reminder']);
}
/** One `<system-reminder>` block with text and no other system-reminder tag inside. */
export function isCompleteSystemReminderBlock(content) {
    const opening = '<system-reminder>';
    const closing = '</system-reminder>';
    if (!content.startsWith(opening) || !content.endsWith(closing))
        return false;
    const body = content.slice(opening.length, -closing.length);
    return Boolean(body.trim()) && !new RegExp(SYSTEM_REMINDER_TAG, 'iu').test(body);
}
//# sourceMappingURL=system-reminder-tags.js.map