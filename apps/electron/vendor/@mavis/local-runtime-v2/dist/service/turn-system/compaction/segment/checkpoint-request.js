import { omitUnsampleableVideosForModel, projectAgentMessagesForModel, } from '@mavis/agent-core/pi-turn-runner';
import { parseSegmentCheckpoint } from './algorithm/output-parser.js';
import { resolveSegmentProtocol, buildSegmentControlText, buildSegmentSharedPrefixControlText, } from '../../../coordinator-text/index.js';
import { buildIsolatedTranscript } from './algorithm/transcript.js';
import { fingerprintRequest, firstRequestDifference, } from './request-fingerprint.js';
/**
 * A compaction model call gives up after 5 minutes. A Turn stops waiting for
 * it much earlier (the coordinator's foreground wait); the call keeps running
 * so its result can still be committed at a later Turn start.
 */
const SEGMENT_CHECKPOINT_TIMEOUT_MS = 300_000;
/**
 * Isolated fallback effort: when the shared-prefix request at the session's own
 * effort fails (tool call, empty/incomplete summary, length truncation, timeout
 * or upstream error), the fallback isolated request lowers effort to `low` so a
 * forced-thinking model writes the handoff directly instead of exhausting its
 * output budget inside reasoning.
 */
const SEGMENT_CHECKPOINT_EFFORT = 'low';
const AT_OR_BELOW_CHECKPOINT_EFFORT = new Set([
    'none',
    'minimal',
    SEGMENT_CHECKPOINT_EFFORT,
    'NONE',
    'MINIMAL',
    'LOW',
]);
class SegmentCheckpointRequestError extends Error {
    reason;
    name = 'SegmentCheckpointRequestError';
    constructor(reason, message, options) {
        super(message, options);
        this.reason = reason;
    }
}
/**
 * One Bunny compaction model call. When `sharedPrefix` is available, first sends
 * the `shared_prefix` shape keeping the main conversation's exact `thinkingLevel`
 * / effort, `systemPrompt` and `tools` so prefix cache hits even on reasoning
 * models. If that attempt fails with `tool_call`, `empty` (or incomplete
 * 5-section summary), `stopReason === 'length'`, timeout or non-abort provider
 * error, immediately falls back once to `'low'`-effort `isolated`. External
 * cancellation (`input.signal.aborted`) aborts directly without falling back.
 */
export async function requestSegmentCheckpoint(input) {
    const timeoutMs = input.timeoutMs ?? SEGMENT_CHECKPOINT_TIMEOUT_MS;
    if (input.signal?.aborted) {
        throw new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', {
            cause: input.signal.reason,
        });
    }
    if (input.sharedPrefix) {
        const sharedResponse = await trySharedPrefixCheckpoint(input, input.sharedPrefix, timeoutMs);
        if (sharedResponse)
            return sharedResponse;
    }
    const isolatedTimeout = AbortSignal.timeout(timeoutMs);
    const isolatedSignal = input.signal
        ? AbortSignal.any([input.signal, isolatedTimeout])
        : isolatedTimeout;
    return toResponse(input, await send(input, buildIsolatedContext(input), isolatedSignal, {
        timeout: isolatedTimeout,
        lowerEffort: true,
    }), 'isolated');
}
async function trySharedPrefixCheckpoint(input, prefix, timeoutMs) {
    const sharedTimeout = AbortSignal.timeout(timeoutMs);
    const sharedSignal = input.signal
        ? AbortSignal.any([input.signal, sharedTimeout])
        : sharedTimeout;
    try {
        const shared = await send(input, buildSharedContext(input, prefix), sharedSignal, {
            sessionId: prefix.sessionId,
            timeout: sharedTimeout,
            lowerEffort: false,
        });
        if (shared.final.stopReason === 'length')
            return undefined;
        const response = toResponse(input, shared, 'shared_prefix');
        parseSegmentCheckpoint(response.text);
        return response;
    }
    catch (error) {
        if (isExternalAbortError(input.signal, error)) {
            throw toAbortedCheckpointError(error);
        }
        return undefined;
    }
}
function isExternalAbortError(signal, error) {
    return Boolean(signal?.aborted ||
        (error instanceof SegmentCheckpointRequestError && error.reason === 'aborted'));
}
function toAbortedCheckpointError(error) {
    return error instanceof SegmentCheckpointRequestError
        ? error
        : new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', {
            cause: error,
        });
}
function buildSharedContext(input, prefix) {
    const projected = projectAgentMessagesForModel(prefix.projectRequestMessages(input.records.map((record) => record.message)), input.model).messages;
    return {
        systemPrompt: prefix.systemPrompt,
        messages: [
            ...projected,
            controlMessage(buildSegmentSharedPrefixControlText(input.control), projected),
        ],
        tools: [...prefix.tools],
    };
}
function buildIsolatedContext(input) {
    const projected = projectAgentMessagesForModel(buildIsolatedTranscript(input.records, input.facts), input.model).messages;
    return {
        systemPrompt: resolveSegmentProtocol(),
        messages: [...projected, controlMessage(buildSegmentControlText(input.control), projected)],
    };
}
function controlMessage(text, projected) {
    return {
        role: 'user',
        content: [{ type: 'text', text }],
        timestamp: projected.at(-1)?.timestamp ?? 0,
    };
}
async function send(input, context, signal, options) {
    let final;
    let sent;
    const request = await withSampleableVideos(context, input.model);
    try {
        const stream = await input.streamFn(input.model, request, streamOptions(input, signal, {
            sessionId: options.sessionId,
            sent: (payload) => {
                sent = fingerprintRequest(payload);
            },
            lower: options.lowerEffort,
        }));
        final = await stream.result();
    }
    catch (error) {
        throw requestError(error, input.signal, signal, options.timeout);
    }
    if (final.stopReason === 'aborted' || signal.aborted) {
        throw requestError(final.errorMessage, input.signal, signal, options.timeout);
    }
    if (final.stopReason === 'error') {
        throw new SegmentCheckpointRequestError('provider_error', final.errorMessage ?? 'provider error');
    }
    return { final, sent };
}
async function withSampleableVideos(context, model) {
    const sampled = await omitUnsampleableVideosForModel(context.messages, model);
    if (sampled.omittedCount + sampled.brokenCount + sampled.limitedCount === 0)
        return context;
    return { ...context, messages: sampled.messages };
}
function streamOptions(input, signal, call) {
    const effectiveThinkingLevel = call.lower && checkpointLowersEffort(input) ? SEGMENT_CHECKPOINT_EFFORT : input.thinkingLevel;
    return {
        ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
        ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
        reasoning: input.model.reasoning && effectiveThinkingLevel !== 'off'
            ? effectiveThinkingLevel
            : undefined,
        maxTokens: input.maxOutputTokens,
        ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
        onPayload: checkpointPayload(input.payloadTransform, call.sent, call.lower),
        signal,
    };
}
function checkpointPayload(transform, sent, lower) {
    return async (payload, model) => {
        const transformed = (await transform?.(payload, model)) ?? payload;
        const lowered = lower ? lowerEffort(transformed, model.api) : false;
        sent(transformed);
        if (lowered)
            return transformed;
        return transformed === payload ? undefined : transformed;
    };
}
function lowerContentsThinkingLevel(payload) {
    if (!isRecord(payload.generationConfig) || !isRecord(payload.generationConfig.thinkingConfig)) {
        return false;
    }
    const thinkingConfig = payload.generationConfig.thinkingConfig;
    const level = thinkingConfig.thinkingLevel;
    if (typeof level !== 'string' || !aboveCheckpointEffort(level))
        return false;
    thinkingConfig.thinkingLevel =
        level === level.toUpperCase()
            ? SEGMENT_CHECKPOINT_EFFORT.toUpperCase()
            : SEGMENT_CHECKPOINT_EFFORT;
    return true;
}
function lowerEffort(payload, api) {
    if (!isRecord(payload))
        return false;
    if (api === 'openai-completions') {
        if (!aboveCheckpointEffort(payload.reasoning_effort))
            return false;
        payload.reasoning_effort = SEGMENT_CHECKPOINT_EFFORT;
        return true;
    }
    if (isRecord(payload.generationConfig)) {
        return lowerContentsThinkingLevel(payload);
    }
    const holder = api === 'anthropic-messages' ? payload.output_config : payload.reasoning;
    if (!isRecord(holder) || !aboveCheckpointEffort(holder.effort))
        return false;
    holder.effort = SEGMENT_CHECKPOINT_EFFORT;
    return true;
}
function checkpointLowersEffort(input) {
    return (input.model.reasoning === true &&
        input.thinkingLevel !== 'off' &&
        aboveCheckpointEffort(input.thinkingLevel));
}
function aboveCheckpointEffort(effort) {
    return typeof effort === 'string' && !AT_OR_BELOW_CHECKPOINT_EFFORT.has(effort);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requestError(cause, externalSignal, combinedSignal, timeout) {
    if (externalSignal?.aborted) {
        return new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', { cause });
    }
    if (timeout.aborted) {
        return new SegmentCheckpointRequestError('timeout', 'Bunny compaction timed out.', { cause });
    }
    if (combinedSignal.aborted) {
        return new SegmentCheckpointRequestError('aborted', 'Bunny compaction was aborted.', { cause });
    }
    return new SegmentCheckpointRequestError('provider_error', cause instanceof Error ? cause.message : String(cause), { cause });
}
const rejectedAnswers = new WeakMap();
export function rejectedWith(error, answer, rule) {
    if (typeof error === 'object' && error !== null) {
        rejectedAnswers.set(error, {
            outputTokens: answer.outputTokens,
            cacheReadTokens: answer.cacheReadTokens,
            cacheWriteTokens: answer.cacheWriteTokens,
            inputTokens: answer.inputTokens,
            stopReason: answer.stopReason,
            ...(rule ? { rule } : {}),
        });
    }
    return error;
}
export function rejectedAnswerOf(error) {
    return typeof error === 'object' && error !== null ? rejectedAnswers.get(error) : undefined;
}
function rejectedAnswer(reason, message, answer) {
    return rejectedWith(new SegmentCheckpointRequestError(reason, message), answer, message);
}
function answerOf(final) {
    const usage = final.usage;
    return {
        outputTokens: count(usage?.output),
        inputTokens: count(usage?.input),
        cacheReadTokens: count(usage?.cacheRead),
        cacheWriteTokens: count(usage?.cacheWrite),
        stopReason: final.stopReason,
    };
}
function hasToolCall(final) {
    return final.stopReason === 'toolUse' || final.content.some((block) => block.type === 'toolCall');
}
function toResponse(input, sent, shape) {
    const { final } = sent;
    const answer = answerOf(final);
    if (hasToolCall(final)) {
        throw rejectedAnswer('tool_call', 'Bunny compaction called a tool.', answer);
    }
    const text = final.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
    if (!text.trim())
        throw rejectedAnswer('empty', 'Bunny compaction was empty.', answer);
    return {
        text,
        shape,
        ...answer,
        ...(sent.sent
            ? { prefixDifference: firstRequestDifference(input.mainRequest, sent.sent) }
            : {}),
    };
}
function count(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
//# sourceMappingURL=checkpoint-request.js.map