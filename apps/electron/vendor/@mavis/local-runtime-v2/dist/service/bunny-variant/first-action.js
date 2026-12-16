const ARGS_LIMIT = 300;
const TEXT_LIMIT = 500;
const SENTENCE_LIMIT = 200;
/** Arguments larger than this are left out rather than sent to the panel. */
const INPUT_LIMIT = 64_000;
function cut(text, limit) {
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
/**
 * The first sentence of `text`: up to the first sentence end or line break.
 * @internal Exported only for focused tests.
 */
export function firstSentence(text) {
    const trimmed = text.trim();
    if (!trimmed)
        return undefined;
    const end = trimmed.search(/[。！？!?\n]|\.(\s|$)/u);
    const sentence = end < 0 ? trimmed : trimmed.slice(0, end + 1).trim();
    return cut(sentence, SENTENCE_LIMIT);
}
function argsSummary(args) {
    if (typeof args === 'string')
        return cut(args, ARGS_LIMIT);
    try {
        return cut(JSON.stringify(args ?? {}), ARGS_LIMIT);
    }
    catch {
        return '';
    }
}
/** Tools whose arguments carry what the user reads; their text is lifted out of the JSON. */
const MESSAGE_TOOLS = new Set(['send_to_user']);
/** The arguments as an object, whether the provider sent them parsed or as JSON text. */
function argsObject(args) {
    let value = args;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        }
        catch {
            return undefined;
        }
    }
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
/**
 * The message a reply tool sends, read from the full arguments. send_to_user takes one string
 * or an array of messages; an array delivers only when every message has text, and its
 * messages read joined by a blank line, as the runtime delivers them.
 */
function messageBody(name, input) {
    if (!MESSAGE_TOOLS.has(name))
        return undefined;
    const content = input?.content;
    if (Array.isArray(content)) {
        const delivered = content.length > 0 && content.every((item) => typeof item === 'string' && item.trim());
        return delivered ? content.join('\n\n') : undefined;
    }
    return typeof content === 'string' && content.trim() ? content : undefined;
}
/** `text` cut to a readable length, plus the whole text when it had to be cut. */
function textFields(text) {
    return { text: cut(text, TEXT_LIMIT), ...(text.length > TEXT_LIMIT ? { fullText: text } : {}) };
}
function boundedInput(input) {
    if (!input)
        return undefined;
    try {
        return JSON.stringify(input).length <= INPUT_LIMIT ? input : undefined;
    }
    catch {
        return undefined;
    }
}
function actionOf(block) {
    if (block.type === 'text')
        return { type: 'text', ...textFields(block.text) };
    const parsed = argsObject(block.args);
    const body = messageBody(block.name, parsed);
    const input = boundedInput(parsed);
    return {
        type: 'tool',
        name: block.name,
        argsSummary: argsSummary(block.args),
        ...(body ? textFields(body) : {}),
        ...(input ? { input } : {}),
    };
}
/** The first action and first sentence of an ordered list of blocks. */
export function summarizeBlocks(blocks, stopAt = 'firstBlock') {
    const visible = blocks.filter((block) => block.type === 'tool' || block.text.trim());
    const firstTextBlock = visible.find((block) => block.type === 'text');
    const decisive = stopAt === 'firstTool'
        ? (visible.find((block) => block.type === 'tool') ?? firstTextBlock)
        : visible[0];
    const firstText = firstTextBlock ? firstSentence(firstTextBlock.text) : undefined;
    return {
        ...(decisive ? { firstAction: actionOf(decisive) } : {}),
        ...(firstText ? { firstText } : {}),
    };
}
function usageOf(usage) {
    if (!usage)
        return undefined;
    return {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
    };
}
/** Folds one event into `state`; true when the read is over. */
function takeEvent(state, event, stopAt) {
    if ('partial' in event)
        state.usage = event.partial.usage;
    switch (event.type) {
        case 'text_end':
            state.blocks.push({ type: 'text', text: event.content });
            return stopAt === 'firstBlock' && Boolean(event.content.trim());
        case 'toolcall_end':
            state.blocks.push({
                type: 'tool',
                name: event.toolCall.name,
                args: event.toolCall.arguments,
            });
            return true;
        case 'done':
            state.usage = event.message.usage;
            return true;
        case 'error':
            state.usage = event.error.usage;
            state.error = event.error.errorMessage ?? event.reason;
            return true;
        default:
            return false;
    }
}
/**
 * Reads `events` until the first action is known, then calls `stop` so nothing more is
 * generated. No tool is ever run: a tool call only ends the read.
 */
export async function readFirstAction(events, options) {
    const startedAtMs = options.nowMs();
    const state = { blocks: [] };
    let firstEventMs;
    for await (const event of events) {
        if (event.type !== 'start' && firstEventMs === undefined)
            firstEventMs = options.nowMs() - startedAtMs;
        if (!takeEvent(state, event, options.stopAt))
            continue;
        if (event.type === 'text_end' || event.type === 'toolcall_end')
            options.stop();
        break;
    }
    const summary = summarizeBlocks(state.blocks, options.stopAt);
    const runUsage = usageOf(state.usage);
    return {
        ...summary,
        ...(firstEventMs === undefined ? {} : { firstEventMs }),
        durationMs: options.nowMs() - startedAtMs,
        ...(runUsage ? { usage: runUsage } : {}),
        ...(state.error ? { error: state.error } : {}),
    };
}
const isObj = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
function parseArgs(value) {
    if (typeof value !== 'string')
        return value;
    try {
        return JSON.parse(value);
    }
    catch {
        return value;
    }
}
function messagesBlocks(response) {
    return list(response.content).flatMap((item) => {
        if (!isObj(item))
            return [];
        if (item.type === 'text' && typeof item.text === 'string')
            return [{ type: 'text', text: item.text }];
        if (item.type === 'tool_use')
            return [{ type: 'tool', name: String(item.name), args: item.input }];
        return [];
    });
}
function completionBlocks(response) {
    const choice = list(response.choices)[0];
    const message = isObj(choice) && isObj(choice.message) ? choice.message : {};
    const content = message.content;
    const text = typeof content === 'string'
        ? content
        : list(content)
            .map((part) => (isObj(part) && typeof part.text === 'string' ? part.text : ''))
            .join('');
    const tools = list(message.tool_calls).flatMap((call) => {
        const fn = isObj(call) && isObj(call.function) ? call.function : undefined;
        return fn ? [{ type: 'tool', name: String(fn.name), args: parseArgs(fn.arguments) }] : [];
    });
    return [...(text ? [{ type: 'text', text }] : []), ...tools];
}
function responsesBlocks(response) {
    return list(response.output).flatMap((item) => {
        if (!isObj(item))
            return [];
        if (item.type === 'function_call')
            return [{ type: 'tool', name: String(item.name), args: parseArgs(item.arguments) }];
        if (item.type !== 'message')
            return [];
        const text = list(item.content)
            .map((part) => (isObj(part) && typeof part.text === 'string' ? part.text : ''))
            .join('');
        return text ? [{ type: 'text', text }] : [];
    });
}
function googleBlocks(response) {
    const candidate = list(response.candidates)[0];
    const content = isObj(candidate) && isObj(candidate.content) ? candidate.content : {};
    return list(content.parts).flatMap((part) => {
        if (!isObj(part) || part.thought === true)
            return [];
        if (isObj(part.functionCall))
            return [{ type: 'tool', name: String(part.functionCall.name), args: part.functionCall.args }];
        return typeof part.text === 'string' ? [{ type: 'text', text: part.text }] : [];
    });
}
/** The ordered text and tool blocks of a recorded response, thinking left out. */
export function responseBlocks(api, responseJson) {
    if (!responseJson)
        return [];
    let response;
    try {
        response = JSON.parse(responseJson);
    }
    catch {
        return [];
    }
    if (!isObj(response))
        return [];
    switch (api) {
        case 'anthropic-messages':
            return messagesBlocks(response);
        case 'openai-completions':
            return completionBlocks(response);
        case 'openai-responses':
        case 'openai-codex-responses':
            return responsesBlocks(response);
        case 'google-generative-ai':
        case 'google-vertex':
            return googleBlocks(response);
        default:
            return [];
    }
}
//# sourceMappingURL=first-action.js.map