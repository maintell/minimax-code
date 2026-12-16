/**
 * Source annotation and body assembly for proactive IM notifications.
 *
 * One notification goes to exactly one bot, so the body is written per platform
 * here and the platform transport stays a dumb edge. The source line is
 * appended by the host — never by the model — so a notification always says
 * which desktop session produced it.
 */
import { parseMediaTags } from '@mavis/shared';
import { translateRuntimeText } from '@mavis/shared/runtime-i18n';
import { isChineseLocale, resolveLocalRuntimeLocale } from '../delivery/receipt-locale.js';
/** Session titles longer than this are truncated with an ellipsis. */
const NOTIFY_TITLE_MAX_CHARS = 30;
/**
 * Truncate on code points so a surrogate pair is never cut in half.
 *
 * @internal Exported only for focused tests.
 */
export function truncateNotifyTitle(title) {
    const points = [...title];
    if (points.length <= NOTIFY_TITLE_MAX_CHARS)
        return title;
    return `${points.slice(0, NOTIFY_TITLE_MAX_CHARS).join('')}…`;
}
/**
 * Feishu card markdown needs the inline markers escaped in plain text.
 *
 * @internal Exported only for focused tests.
 */
export function escapeFeishuMarkdown(value) {
    return value.replace(/[\\`*_~[\]<>]/gu, (match) => `\\${match}`);
}
/**
 * Telegram rich messages parse a small HTML subset, so escape the rest.
 *
 * @internal Exported only for focused tests.
 */
export function escapeTelegramHtml(value) {
    return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}
function escapeTitle(title, flavor) {
    if (flavor === 'feishu')
        return escapeFeishuMarkdown(title);
    if (flavor === 'telegram')
        return escapeTelegramHtml(title);
    return title;
}
/**
 * The single line every notification ends with. Bunny, an untitled session and
 * a group destination each change the wording; nothing else does.
 */
function runtimeLocaleKey(locale) {
    return isChineseLocale(locale ?? resolveLocalRuntimeLocale()) ? 'zh-Hans' : 'en';
}
export function buildNotifySourceLine(input) {
    const targetLocale = runtimeLocaleKey(input.locale);
    const title = input.sessionTitle?.trim();
    let line;
    if (input.coordinator === true) {
        line = translateRuntimeText(targetLocale, 'imNotify.source.fromBunny');
    }
    else if (title) {
        const short = escapeTitle(truncateNotifyTitle(title), input.flavor);
        line = translateRuntimeText(targetLocale, 'imNotify.source.fromNamedSession').replace('{title}', () => short);
    }
    else {
        line = translateRuntimeText(targetLocale, 'imNotify.source.fromUntitledSession');
    }
    if (!input.replyHint)
        return line;
    return `${line}${translateRuntimeText(targetLocale, 'imNotify.source.replyHintSuffix')}`;
}
/** Tag rendered next to the Feishu card header title. Human-facing IM text. */
export function notifyTagText(locale) {
    return translateRuntimeText(runtimeLocaleKey(locale), 'imNotify.tag');
}
/** Continuation label for a Feishu card split across several messages. */
export function notifyContinuationLabel(locale) {
    return translateRuntimeText(runtimeLocaleKey(locale), 'imNotify.continuation');
}
/**
 * A notification body never @-mentions anyone: the recipient is already fixed,
 * and an @ would reach people outside "notify the owner".
 */
export function sanitizeFeishuNotifyMarkdown(markdown) {
    return markdown.replace(/<\/?at\b[^>]*>/giu, '');
}
/**
 * Telegram notifications carry no inline media and no buttons: files travel in
 * `files`, and a button would have no handler on the other side.
 *
 * @internal Exported only for focused tests.
 */
export function sanitizeTelegramNotifyMarkdown(markdown) {
    const withoutMedia = parseMediaTags(markdown).text;
    return withoutMedia
        // Markdown images and <media> tags both belong in `files`, never inline.
        .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
        .replace(/<tg-button\b[^>]*>[\s\S]*?<\/tg-button>/giu, '')
        .replace(/\[([^\]]*)\]\(tg:\/\/user[^)]*\)/giu, '$1')
        .replace(/tg:\/\/user\?[^\s)]*/giu, '');
}
/** Telegram rich body: the model writes markdown, the source line is a footer block. */
export function assembleTelegramNotify(markdown, footer) {
    const body = sanitizeTelegramNotifyMarkdown(markdown).trim();
    return `${body}\n\n<footer>${footer}</footer>`;
}
/** WeChat has no rich text: the source line becomes a plain trailing line. */
export function assembleWeChatNotify(text, footer) {
    return `${text.trim()}\n\n—— ${footer}`;
}
/**
 * A rich chunk Telegram refused with 400 is re-sent as plain text, where the
 * `<footer>` tag would show up literally. Flatten it to its own line.
 */
export function flattenTelegramFooter(text) {
    return text.replace(/<footer>([\s\S]*?)<\/footer>/giu, (_match, inner) => `\n${unescapeTelegramHtml(String(inner).trim())}\n`);
}
/**
 * Undo {@link escapeTelegramHtml} on the footer line. Plain text is delivered
 * verbatim, so the entities it introduced would otherwise reach the user as
 * `&lt;` instead of `<`. `&amp;` is decoded last so an escaped ampersand inside
 * another entity is not decoded twice.
 */
function unescapeTelegramHtml(value) {
    return value.replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&amp;/gu, '&');
}
//# sourceMappingURL=notify-format.js.map