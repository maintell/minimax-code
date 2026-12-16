/**
 * Markdown fenced-code-block recognition, shared by the Feishu card splitter and
 * the Telegram text splitter.
 *
 * Both have to answer the same two questions about a body they are about to cut:
 * does this line open a fenced code block, and does that line close the one that
 * is open. Keeping one implementation is what stops a four-backtick block that
 * contains a three-backtick line from being treated as two blocks on one
 * platform and one on the other.
 *
 * It lives beside `notify-format.ts` because that is where the IM surfaces keep
 * their shared markdown handling; the Telegram reply splitter is the one caller
 * outside this capability.
 */
/** Characters a Markdown fenced code block may be delimited with. */
const FENCE_CHARS = ['`', '~'];
/** Shortest run of {@link FENCE_CHARS} that delimits a fenced code block. */
const MIN_FENCE_LENGTH = 3;
/** Leading spaces a fence line may carry and still count as one. */
const MAX_FENCE_INDENT = 3;
/** Leading spaces of `line`, capped at {@link MAX_FENCE_INDENT}. */
function fenceIndent(line) {
    let indent = 0;
    while (indent < MAX_FENCE_INDENT && line[indent] === ' ')
        indent += 1;
    return indent;
}
/**
 * Read `line` as a fence opener, or `undefined` when it is not one. Up to
 * {@link MAX_FENCE_INDENT} leading spaces are allowed, and the marker must be
 * at least {@link MIN_FENCE_LENGTH} characters long.
 *
 * A marker that repeats later on the same line is inline code, not a fence:
 * ```` ```foo``` ```` is the command ```` ```` ```` opens no block.
 */
export function parseOpenFence(line) {
    const body = line.slice(fenceIndent(line));
    const char = body[0];
    if (char === undefined || !FENCE_CHARS.includes(char)) {
        return undefined;
    }
    let length = 0;
    while (body[length] === char)
        length += 1;
    if (length < MIN_FENCE_LENGTH)
        return undefined;
    if (body.slice(length).includes(char))
        return undefined;
    return { line, char, length };
}
/**
 * Whether `line` closes a block opened by `open`: the same marker character,
 * at least as long as the opener, and nothing after it but whitespace. A shorter
 * run inside a longer fence is content, so a four-backtick block survives a
 * three-backtick line.
 */
export function closesFence(line, open) {
    const body = line.slice(fenceIndent(line));
    let length = 0;
    while (body[length] === open.char)
        length += 1;
    if (length < open.length)
        return false;
    return body.slice(length).trim() === '';
}
/**
 * The bare closing delimiter for `marker`: the same character, the same length.
 * Callers that cut a block apart write this on the end of a piece so the piece
 * still reads as one complete block.
 */
export function fenceCloser(marker) {
    return marker.char.repeat(marker.length);
}
//# sourceMappingURL=markdown-fence.js.map