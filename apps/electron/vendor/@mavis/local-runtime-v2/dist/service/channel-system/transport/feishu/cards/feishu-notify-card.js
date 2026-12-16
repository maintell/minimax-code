/**
 * Feishu Card 2.0 notification card.
 *
 * Deliberately not the reply card: a notification carries the caller's own
 * header colour, a "通知" tag and a grey source line under a divider, and it
 * may exceed one message — Feishu caps the request body of a card message at
 * 30 KB, so a long body is split across several cards, with the divider and the
 * source line only on the last one.
 */
import { translateRuntimeText } from '@mavis/shared/runtime-i18n';
import { closesFence, fenceCloser, parseOpenFence, } from '../../../notify/markdown-fence.js';
import { makeHeader } from './feishu-card-header.js';
import { parseReplyTextToElements } from './feishu-reply-card.js';
/**
 * Feishu rejects a card message whose serialized body exceeds this.
 *
 * @internal Exported only for focused tests.
 */
export const FEISHU_NOTIFY_CARD_MAX_BYTES = 30_000;
/**
 * Feishu refuses a card outright when a rich-text component carries more than
 * four tables ("card table number over limit", code 230099 / 11310). Counted
 * per card rather than per component, which is the conservative reading.
 *
 * @internal Exported only for focused tests.
 */
export const FEISHU_NOTIFY_CARD_MAX_TABLES = 4;
/**
 * Tag rendered next to the header title on every notification card.
 *
 * @internal Exported only for focused tests.
 */
export const FEISHU_NOTIFY_TAG_TEXT = translateRuntimeText('zh-Hans', 'imNotify.tag');
/**
 * The size Feishu actually caps: the whole request body, not the card alone.
 * The sender serializes the card into `content` and then serializes
 * `{ receive_id, msg_type, content }`, so every quote and newline inside the
 * card is escaped a second time and the body is larger than the card.
 * Feishu documents this as "卡片消息、富文本消息请求体最大不能超过 30 KB".
 */
function cardBytes(card) {
    return Buffer.byteLength(JSON.stringify({
        // A receive id is at most this long, so the budget is never optimistic.
        receive_id: 'x'.repeat(64),
        msg_type: 'interactive',
        content: JSON.stringify(card),
    }), 'utf8');
}
function footerElements(footer) {
    return [
        { tag: 'hr' },
        {
            tag: 'markdown',
            text_size: 'notation',
            content: `<font color='grey'>${footer}</font>`,
        },
    ];
}
/**
 * One notification card. No header icon: some tenants cannot resolve the less
 * common `standard_icon` tokens and render a broken glyph instead.
 *
 * @internal Exported only for focused tests.
 */
export function buildNotifyCard(input) {
    const elements = parseReplyTextToElements(input.markdown);
    return {
        schema: '2.0',
        config: { wide_screen_mode: true },
        header: makeHeader({
            title: input.title,
            template: input.color,
            tagText: input.tagText ?? FEISHU_NOTIFY_TAG_TEXT,
            tagColor: input.color,
        }),
        body: {
            direction: 'vertical',
            elements: input.footer ? [...elements, ...footerElements(input.footer)] : elements,
        },
    };
}
/**
 * A real fence opener. Inline code such as ```` ```x``` ```` opens no block, and
 * the Telegram splitter already agrees on that rule.
 */
function isFenceLine(line) {
    return parseOpenFence(line) !== undefined;
}
/**
 * A fenced code block is never cut, even when the closing fence is missing:
 * the block then runs to the end of the body. Only a line that really closes
 * this fence ends it, so a shorter run inside a longer fence stays content.
 */
function readFencedBlock(lines, start) {
    const marker = parseOpenFence(lines[start] ?? '');
    const block = [lines[start] ?? ''];
    let index = start + 1;
    while (index < lines.length) {
        const line = lines[index] ?? '';
        block.push(line);
        index += 1;
        if (marker !== undefined && closesFence(line, marker))
            break;
    }
    return { block: block.join('\n'), end: index - 1 };
}
/** Consecutive table rows stay together so a split never lands mid-table. */
function readTableBlock(lines, start) {
    const block = [lines[start] ?? ''];
    let index = start + 1;
    while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) {
        block.push(lines[index] ?? '');
        index += 1;
    }
    return { block: block.join('\n'), end: index - 1 };
}
/**
 * Split a markdown body into blocks that must not be cut apart: a fenced code
 * block, a table and a paragraph are each one block.
 *
 * @internal Exported only for focused tests.
 */
export function splitNotifyMarkdownBlocks(markdown) {
    const lines = markdown.split('\n');
    const blocks = [];
    let paragraph = [];
    const flushParagraph = () => {
        const text = paragraph.join('\n').trim();
        if (text)
            blocks.push(text);
        paragraph = [];
    };
    let index = 0;
    while (index < lines.length) {
        const line = lines[index] ?? '';
        if (isFenceLine(line)) {
            flushParagraph();
            const fenced = readFencedBlock(lines, index);
            blocks.push(fenced.block);
            index = fenced.end + 1;
            continue;
        }
        if (line.trim().startsWith('|')) {
            flushParagraph();
            const table = readTableBlock(lines, index);
            blocks.push(table.block);
            index = table.end + 1;
            continue;
        }
        if (!line.trim()) {
            flushParagraph();
            index += 1;
            continue;
        }
        paragraph.push(line);
        index += 1;
    }
    flushParagraph();
    return blocks.length > 0 ? blocks : [markdown.trim() || ' '];
}
/**
 * Whether one block from {@link splitNotifyMarkdownBlocks} is a table. Same
 * rule the splitter uses to keep table rows together, so the counter and the
 * splitter can never disagree; a fenced code block never matches.
 *
 * @internal Exported only for focused tests.
 */
export function isNotifyTableBlock(block) {
    return block.trimStart().startsWith('|');
}
/**
 * Tables in a markdown body, counted exactly as the splitter sees them.
 *
 * @internal Exported only for focused tests.
 */
export function countNotifyMarkdownTables(markdown) {
    return splitNotifyMarkdownBlocks(markdown).filter(isNotifyTableBlock).length;
}
/**
 * Split one over-sized fenced code block into card-sized pieces that each read as
 * a complete block: every piece opens with the original opening line (language
 * marker included) and every piece but the last ends with a matching closing
 * fence, so neither card renders as prose and no stray ``` is left behind.
 *
 * `fits` is asked about the padded piece, so the two fence lines count against the
 * 30 KB ceiling. The last piece keeps the block's own closing line when the model
 * wrote one, and stays unclosed when it did not — nothing is invented either way.
 */
function splitFencedBlock(block, marker, fits) {
    const lines = block.split('\n');
    const openLine = lines[0] ?? marker.line;
    const closer = fenceCloser(marker);
    const lastLine = lines[lines.length - 1] ?? '';
    const closed = lines.length > 1 && closesFence(lastLine, marker);
    const content = lines.slice(1, closed ? -1 : undefined);
    // Every candidate is measured with both fence lines attached; the last piece
    // only ever carries fewer, so this stays conservative.
    const padded = (body) => [openLine, ...body, closer].join('\n');
    const pieces = [];
    let body = [];
    for (const line of content) {
        const candidate = [...body, line];
        // A single line that cannot fit even alone still goes out: the card is
        // oversized rather than the notification lost, unchanged from before.
        if (body.length > 0 && !fits(padded(candidate))) {
            pieces.push(padded(body));
            body = [line];
            continue;
        }
        body.push(line);
    }
    pieces.push([openLine, ...body, ...(closed ? [lastLine] : [])].join('\n'));
    return pieces;
}
/**
 * One indivisible block that is still over the limit, cut by lines so the
 * notification goes out instead of failing whole. A fenced block keeps its shape
 * on every piece; anything else — an oversized table, a single huge line — is cut
 * as plain lines, unchanged from before.
 */
function splitOversizedBlock(block, fits) {
    const fence = parseOpenFence(block.split('\n')[0] ?? '');
    if (fence)
        return splitFencedBlock(block, fence, fits);
    const chunks = [];
    let lineChunk = [];
    for (const line of block.split('\n')) {
        const candidateLines = [...lineChunk, line].join('\n');
        if (lineChunk.length > 0 && !fits(candidateLines)) {
            chunks.push(lineChunk.join('\n'));
            lineChunk = [line];
            continue;
        }
        lineChunk.push(line);
    }
    if (lineChunk.length > 0)
        chunks.push(lineChunk.join('\n'));
    return chunks;
}
/**
 * Build the card list for one notification: one card normally, several when the
 * serialized body would exceed the byte limit or the body carries more than
 * {@link FEISHU_NOTIFY_CARD_MAX_TABLES} tables. Continuation cards repeat the
 * title with the continuation label; the divider and the source line land on
 * the last card only.
 */
export function buildNotifyCards(input) {
    // Measure with the footer attached: the last card carries it, so every chunk
    // has to leave room for it.
    const tagText = input.tagText ?? FEISHU_NOTIFY_TAG_TEXT;
    const card = (markdown, title, footer) => buildNotifyCard({
        title,
        color: input.color,
        markdown,
        tagText,
        ...(footer ? { footer } : {}),
    });
    // Both ceilings apply to every candidate: the serialized body and the number
    // of tables, because Feishu refuses the whole card when either is exceeded.
    const fits = (markdown) => cardBytes(card(markdown, input.title, input.footer)) <= FEISHU_NOTIFY_CARD_MAX_BYTES &&
        countNotifyMarkdownTables(markdown) <= FEISHU_NOTIFY_CARD_MAX_TABLES;
    if (fits(input.markdown)) {
        return [card(input.markdown, input.title, input.footer)];
    }
    const chunks = [];
    let current = [];
    const pushCurrent = () => {
        if (current.length === 0)
            return;
        chunks.push(current.join('\n\n'));
        current = [];
    };
    const appendBlock = (block) => {
        const candidate = current.length === 0 ? block : `${current.join('\n\n')}\n\n${block}`;
        if (fits(candidate)) {
            current.push(block);
            return;
        }
        pushCurrent();
        if (fits(block)) {
            current.push(block);
            return;
        }
        // A single indivisible block is still over the limit; fall back to lines so
        // the notification goes out instead of failing whole.
        for (const piece of splitOversizedBlock(block, fits))
            chunks.push(piece);
    };
    for (const block of splitNotifyMarkdownBlocks(input.markdown))
        appendBlock(block);
    pushCurrent();
    const usable = chunks.filter((chunk) => chunk.trim().length > 0);
    const source = usable.length > 0 ? usable : [input.markdown.trim() || ' '];
    return source.map((markdown, index) => card(markdown, index === 0 ? input.title : `${input.title}${input.continuationLabel}`, index === source.length - 1 ? input.footer : undefined));
}
//# sourceMappingURL=feishu-notify-card.js.map