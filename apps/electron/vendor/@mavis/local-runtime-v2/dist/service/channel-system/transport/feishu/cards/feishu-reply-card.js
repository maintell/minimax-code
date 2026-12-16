/**
 * Migration copy (MR1) of v1 `channels/adapters/feishu/feishu-reply-card.ts`.
 */
import { isChannelEnglishLocale } from '../../../delivery/receipt-locale.js';
import { DEFAULT_BOT_NAME, makeHeader } from './feishu-card-header.js';
/**
 * Reply + transient thinking cards for Feishu / Lark, matching the historical
 * `feat/im-genui-full-mr` (`im-slice-all`) shape:
 *
 *   - {@link buildReplyCard} — the final green "回复" card the outbound client
 *     sends (or PATCHes the grey thinking card into).
 *   - {@link buildThinkingCard} — the transient grey "🤔 思考中…" card the
 *     Feishu WS dispatcher renders immediately on inbound so the user sees
 *     "受到消息" feedback before the agent finishes its turn.
 *   - {@link parseReplyTextToElements} — port of the historical
 *     `parseTextToElements`, which splits markdown `![](img_vN_xxx)` images
 *     into their own `img` element and strips outbound markdown image URLs
 *     (Feishu cards cannot render URL images inline).
 *
 * Kept in its own file so `feishu-card.ts` stays under the 500-line layout
 * budget. No SDK / `axios` import here — pure data builders.
 */
/** Match an `img_v2_xxx` / `img_v3_xxx` Feishu image key (allowed inside `![]()`). */
const FEISHU_IMAGE_KEY_RE = /^img_v\d+_[A-Za-z0-9_-]+$/u;
/**
 * Parse a reply text body into a Feishu Card 2.0 element list. `![alt](url)`
 * markdown images are turned into stand-alone `img` elements when the URL is
 * a Feishu `image_key` and dropped entirely when it is an outbound URL
 * (Feishu cards cannot render outbound URLs inline). Everything else
 * collapses into a single `markdown` element.
 *
 * Returns at least one element — an empty body would render as an awkward
 * blank card.
 */
export function parseReplyTextToElements(text) {
    const elements = [];
    const markdownImageRe = /!\[([^\]]*)\]\(([^)]+)\)/gu;
    let cursor = 0;
    let match;
    const cleaned = text.replace(markdownImageRe, (raw, _alt, url) => {
        if (typeof url === 'string' && FEISHU_IMAGE_KEY_RE.test(url))
            return raw;
        return '';
    });
    markdownImageRe.lastIndex = 0;
    while ((match = markdownImageRe.exec(cleaned)) !== null) {
        const url = match[2] ?? '';
        if (!FEISHU_IMAGE_KEY_RE.test(url))
            continue;
        const before = cleaned.slice(cursor, match.index).trim();
        if (before)
            elements.push({ tag: 'markdown', content: before });
        elements.push({
            tag: 'img',
            img_key: url,
            alt: { tag: 'plain_text', content: match[1] ?? '' },
        });
        cursor = match.index + match[0].length;
    }
    const tail = cleaned.slice(cursor).trim();
    if (tail)
        elements.push({ tag: 'markdown', content: tail });
    if (elements.length === 0) {
        elements.push({ tag: 'markdown', content: text.trim() || ' ' });
    }
    return elements;
}
/**
 * Build the transient grey "🤔 思考中…" card the WS layer renders on inbound.
 * `update_multi: true` is required so the outbound client can PATCH this
 * card into the final green reply — Feishu silently no-ops PATCH calls on
 * cards that don't declare update_multi.
 *
 * Deliberately omits `header.icon`: every `standard_icon` token must exist in
 * Feishu's official icon library
 * (https://open.feishu.cn/document/feishu-cards/enumerations-for-icons), or the
 * client renders a broken placeholder glyph next to the bot avatar.
 * `thinking_outlined` is not in that library, so this card ships no icon; the
 * other cards use tokens that are (`chat_outlined`, `succeed_filled`).
 */
export function buildThinkingCard(botName = DEFAULT_BOT_NAME, locale) {
    const en = isChannelEnglishLocale(locale);
    return {
        schema: '2.0',
        config: { wide_screen_mode: true, update_multi: true },
        header: makeHeader({
            title: botName,
            template: 'grey',
            tagText: en ? 'Thinking' : '处理中',
            tagColor: 'grey',
        }),
        body: {
            direction: 'vertical',
            elements: [{ tag: 'markdown', content: en ? '🤔 Thinking…' : '🤔 思考中…' }],
        },
    };
}
/**
 * Build the final green "回复" reply card — header `template: 'green'`,
 * `icon: 'chat_outlined'`, `text_tag_list: [{ text: '回复', color: 'green' }]`,
 * `title: <botName>`, body from {@link parseReplyTextToElements}.
 *
 * `update_multi: true` is set so the card can be further patched if needed
 * (consistent with the thinking-card morph contract).
 */
export function buildReplyCard(text, options = {}) {
    const botName = options.botName ?? DEFAULT_BOT_NAME;
    const en = isChannelEnglishLocale(options.locale);
    return {
        schema: '2.0',
        config: { wide_screen_mode: true, update_multi: true },
        header: makeHeader({
            title: options.title ?? botName,
            template: options.template ?? 'green',
            icon: 'chat_outlined',
            tagText: options.tagText ?? (en ? 'Reply' : '回复'),
            tagColor: options.tagColor ?? 'green',
        }),
        body: {
            direction: 'vertical',
            elements: parseReplyTextToElements(text),
        },
    };
}
//# sourceMappingURL=feishu-reply-card.js.map