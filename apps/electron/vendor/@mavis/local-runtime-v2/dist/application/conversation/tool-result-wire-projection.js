/**
 * Wire-only slimming of persisted tool results for history pages and Session
 * SSE frames. Storage and in-process subscribers keep the original values.
 *
 * The read tool stores the same file text twice: `content[0].text` for the
 * model/UI and `details.textFile.content` for execution-time projections in
 * agent-tools. No wire consumer reads `details.textFile.content`, so it is
 * dropped while every other textFile field (path, startLine, numLines, ...)
 * stays intact.
 *
 * A client may also opt in to inline truncation by passing an inline byte
 * budget L (`tool_result_inline_bytes`). After the slimming above, a result of
 * a text-output tool whose serialized size exceeds L bytes has every plain
 * `content[].text` cut so that all plain text items together keep at most
 * P = floor(L / 2) characters, spent in content order. `details`, embedded-JSON
 * text (text that parses as an object or array) and non-text items are never
 * touched. A truncated result carries `original_bytes`: the UTF-8 size of the
 * stored value, which GetSessionToolCallResult returns in full.
 */
/**
 * rawJson below this size is passed through without a JSON.parse. Tool-result
 * slimming has no size threshold: history pages and stream frames must project
 * the same result identically, because the renderer keys message identity on
 * the result, and structured results reach the two paths in different shapes.
 */
const WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH = 4 * 1024;
/** Cheap pre-check before parsing a serialized result or stream response. */
const TEXT_FILE_MARKER = 'textFile';
const TOOL_CALL_LIST_KEYS = ['tool_calls', 'toolCalls'];
/** Same precedence the history tool call view reads its result with. */
const TOOL_RESULT_KEYS = [
    'toolCallResultDataJson',
    'tool_call_result_data_json',
    'toolCallResultData',
    'tool_call_result_data',
    'result',
];
const TOOL_NAME_KEYS = ['toolName', 'tool_name', 'name'];
const RAW_JSON_KEYS = ['raw_json', 'rawJson'];
/** Stream wire twin of `SessionToolCallView.tool_call_result_original_bytes`. */
const WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY = 'tool_call_result_original_bytes';
/**
 * Tools whose result text is plain command or file output. agent-tools names
 * them read/bash/grep/glob (Desktop and Cloud); there is no find or ls tool. A
 * PTC (run_code) child call keeps the name of the tool it ran, so the same
 * names cover child calls.
 */
const INLINE_TRUNCATABLE_TOOL_NAMES = new Set([
    'read',
    'bash',
    'grep',
    'glob',
]);
/**
 * Drops `details.textFile.content` from one serialized or structured tool
 * result. Non-JSON or differently shaped results are returned as-is.
 *
 * @internal Wire projections apply it internally; exported for its unit tests.
 */
export function slimToolResultForWire(value) {
    if (typeof value === 'string')
        return slimSerializedToolResult(value);
    if (!isRecord(value))
        return value;
    return (withoutTextFileContent(value) ?? value);
}
/** Positive integer inline byte budget from a request, or undefined when truncation is off. */
export function toolResultInlineBytes(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return undefined;
    const bytes = Math.floor(value);
    return bytes > 0 ? bytes : undefined;
}
/**
 * Wire projection of one stored tool result: textFile slimming, then inline
 * truncation when `inlineBytes` is set. Serialized and structured forms of the
 * same result project to the same JSON.
 */
export function projectToolResultForWire(value, toolName, inlineBytes) {
    const slimmed = slimToolResultForWire(value);
    if (inlineBytes === undefined)
        return { value: slimmed };
    if (typeof toolName !== 'string' || !INLINE_TRUNCATABLE_TOOL_NAMES.has(toolName)) {
        return { value: slimmed };
    }
    const truncated = truncateToolResult(slimmed, inlineBytes);
    if (truncated === undefined)
        return { value: slimmed };
    const originalBytes = slimmed === value && truncated.slimmedBytes !== undefined
        ? truncated.slimmedBytes
        : serializedBytes(value);
    return { value: truncated.value, originalBytes };
}
/**
 * Applies {@link projectToolResultForWire} to every result field of a
 * message's tool calls. With an inline budget, rawJson copies of the tool
 * results are dropped as well.
 */
export function slimMessageToolResultsForWire(message, inlineBytes) {
    const projected = mapToolCallLists(message, (toolCall) => projectToolCallResults(toolCall, inlineBytes)) ??
        message;
    return inlineBytes === undefined ? projected : stripMessageRawJson(projected);
}
/**
 * Removes result payloads from tool calls embedded in a message rawJson. The
 * results already travel in the tool call view; consumers only read call
 * identity (tool_call_id, parent_tool_call_id) from rawJson.
 */
export function stripRawJsonToolResultsForWire(rawJson) {
    if (!rawJson || rawJson.length < WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH)
        return rawJson;
    const parsed = parseJson(rawJson);
    if (!isRecord(parsed))
        return rawJson;
    const stripped = mapToolCallLists(parsed, withoutToolCallResults);
    return stripped ? JSON.stringify(stripped) : rawJson;
}
/**
 * Slims a serialized stream response (`agent_message` / `agent_message_chunk`)
 * carried by a runtime-event frame. Other payloads are returned unchanged.
 */
export function slimStreamResponseForWire(raw, inlineBytes) {
    if (!mayProjectStreamResponse(raw, inlineBytes))
        return raw;
    const response = parseJson(raw);
    if (!isRecord(response))
        return raw;
    let changed = false;
    const projected = { ...response };
    for (const field of ['agent_message', 'agent_message_chunk']) {
        const message = response[field];
        if (!isRecord(message))
            continue;
        const slimmed = slimMessageToolResultsForWire(message, inlineBytes);
        if (slimmed === message)
            continue;
        projected[field] = slimmed;
        changed = true;
    }
    return changed ? JSON.stringify(projected) : raw;
}
/** Cheap pre-check: only a response that could change is parsed. */
function mayProjectStreamResponse(raw, inlineBytes) {
    if (raw.includes(TEXT_FILE_MARKER))
        return true;
    if (inlineBytes === undefined)
        return false;
    // rawJson below the threshold is kept; a result over L bytes needs at least
    // L / 3 UTF-16 units (3 is the most UTF-8 bytes one unit encodes to).
    return raw.length >= WIRE_TOOL_RESULT_PROJECTION_MIN_LENGTH || raw.length * 3 > inlineBytes;
}
function slimSerializedToolResult(value) {
    if (!value.includes(TEXT_FILE_MARKER))
        return value;
    const parsed = parseJson(value);
    if (!isRecord(parsed))
        return value;
    const slimmed = withoutTextFileContent(parsed);
    return slimmed ? JSON.stringify(slimmed) : value;
}
function withoutTextFileContent(result) {
    const details = result.details;
    if (!isRecord(details))
        return undefined;
    const textFile = details.textFile;
    if (!isRecord(textFile) || typeof textFile.content !== 'string')
        return undefined;
    const metadata = { ...textFile };
    delete metadata.content;
    return { ...result, details: { ...details, textFile: metadata } };
}
function projectToolCallResults(toolCall, inlineBytes) {
    const toolName = TOOL_NAME_KEYS.map((key) => toolCall[key]).find((value) => value !== undefined && value !== null);
    let projected;
    for (const key of TOOL_RESULT_KEYS) {
        if (!(key in toolCall))
            continue;
        const result = projectToolResultForWire(toolCall[key], toolName, inlineBytes);
        if (result.value === toolCall[key])
            continue;
        projected ??= { ...toolCall };
        projected[key] = result.value;
        if (result.originalBytes !== undefined &&
            projected[WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY] === undefined) {
            projected[WIRE_TOOL_RESULT_ORIGINAL_BYTES_KEY] = result.originalBytes;
        }
    }
    return projected;
}
function stripMessageRawJson(message) {
    let projected;
    for (const key of RAW_JSON_KEYS) {
        const rawJson = message[key];
        if (typeof rawJson !== 'string')
            continue;
        const stripped = stripRawJsonToolResultsForWire(rawJson);
        if (stripped === rawJson)
            continue;
        projected ??= { ...message };
        projected[key] = stripped;
    }
    return projected ?? message;
}
/** Truncated copy of a slimmed result over `inlineBytes`, or undefined when kept. */
function truncateToolResult(value, inlineBytes) {
    const keep = Math.floor(inlineBytes / 2);
    if (typeof value === 'string') {
        const slimmedBytes = Buffer.byteLength(value, 'utf8');
        if (slimmedBytes <= inlineBytes)
            return undefined;
        const truncated = truncateSerializedResult(value, keep);
        return truncated === undefined ? undefined : { value: truncated, slimmedBytes };
    }
    if (!isRecord(value))
        return undefined;
    const slimmedBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (slimmedBytes <= inlineBytes)
        return undefined;
    const truncated = truncateContentText(value, keep);
    return truncated === undefined ? undefined : { value: truncated, slimmedBytes };
}
function truncateSerializedResult(value, keep) {
    const parsed = parseJson(value);
    // A result that is not valid JSON is plain text, whatever its first character.
    if (parsed === undefined)
        return value.length > keep ? truncateChars(value, keep) : undefined;
    if (!isRecord(parsed))
        return undefined;
    const truncated = truncateContentText(parsed, keep);
    return truncated ? JSON.stringify(truncated) : undefined;
}
/**
 * All plain text items of one result share one budget of `keep` characters,
 * spent in content order. An item past the budget keeps its type and an empty
 * text, so the total stays bounded however many items the result has.
 */
function truncateContentText(result, keep) {
    const content = result.content;
    if (!Array.isArray(content))
        return undefined;
    let remaining = keep;
    let changed = false;
    const next = content.map((item) => {
        if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string')
            return item;
        if (isEmbeddedJson(item.text))
            return item;
        if (item.text.length <= remaining) {
            remaining -= item.text.length;
            return item;
        }
        const text = truncateChars(item.text, remaining);
        remaining = 0;
        changed = true;
        return { ...item, text };
    });
    return changed ? { ...result, content: next } : undefined;
}
/**
 * Text that parses as a JSON object or array. Only text starting (after
 * leading whitespace) with `{` or `[` is parsed; log lines such as `[INFO] ...`
 * fail within their first characters and count as plain text.
 */
function isEmbeddedJson(value) {
    const first = /\S/u.exec(value)?.[0];
    if (first !== '{' && first !== '[')
        return false;
    const parsed = parseJson(value);
    return typeof parsed === 'object' && parsed !== null;
}
/** First `keep` UTF-16 units without splitting a surrogate pair. */
function truncateChars(value, keep) {
    if (keep <= 0)
        return '';
    const end = isHighSurrogate(value.charCodeAt(keep - 1)) ? keep - 1 : keep;
    return value.slice(0, end);
}
function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
}
function serializedBytes(value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    return Buffer.byteLength(serialized ?? '', 'utf8');
}
function withoutToolCallResults(toolCall) {
    if (!TOOL_RESULT_KEYS.some((key) => key in toolCall))
        return undefined;
    const projected = { ...toolCall };
    for (const key of TOOL_RESULT_KEYS)
        delete projected[key];
    return projected;
}
/** Returns a copy with projected tool calls, or undefined when nothing changed. */
function mapToolCallLists(message, project) {
    let projected;
    for (const listKey of TOOL_CALL_LIST_KEYS) {
        const toolCalls = message[listKey];
        if (!Array.isArray(toolCalls))
            continue;
        let changed = false;
        const next = toolCalls.map((toolCall) => {
            if (!isRecord(toolCall))
                return toolCall;
            const result = project(toolCall);
            if (!result)
                return toolCall;
            changed = true;
            return result;
        });
        if (!changed)
            continue;
        projected ??= { ...message };
        projected[listKey] = next;
    }
    return projected;
}
function parseJson(value) {
    try {
        return JSON.parse(value);
    }
    catch {
        return undefined;
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=tool-result-wire-projection.js.map