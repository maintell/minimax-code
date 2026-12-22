import { isLLMDeterministicRequestRejection, isLLMDeterministicStreamRefusal, isLLMRecoverableStreamInterruption, isLLMTransportRetryReason, normalizeLLMError, toLLMFailureErrorKind, toLLMMetricErrorKind, toLLMProtocolClassification, toLLMRetryDecision, } from '@mavis/shared/llm-error-classifier';
import { isLocalResourceErrorKind } from '@mavis/shared/local-resource-errors';
import { parseByokErrorAttribution } from '@mavis/shared/byok-error-attribution';
import { LLM_PARTIAL_STREAM_RESET, readInFlightRequestHeaders, } from '../protocol/stream-reset.js';
import { DEFAULT_LLM_REPLY_GUARD_POLICY, DEFAULT_LLM_RETRY_POLICY, } from './llm-retry.js';
import { readLLMStreamFailureKind } from './llm-stream-failure.js';
export const PUBLIC_ERROR_MESSAGES = {
    abort: 'LLM request was cancelled',
    timeout: 'LLM request timed out',
    rate_limited: 'LLM provider rate limited the request',
    tpm_rate_limited: 'LLM provider token rate limit reached',
    usage_limit: 'LLM usage limit reached',
    credits_exhausted: 'LLM credits exhausted',
    auth: 'LLM provider authentication failed',
    bad_request: 'LLM provider rejected the request',
    not_found: 'LLM provider resource not found',
    content_filter: 'LLM provider blocked the response',
    server_error: 'LLM provider request failed',
    overloaded: 'LLM provider is overloaded',
    network: 'LLM network connection failed',
    empty_response: 'LLM provider returned an empty response',
    // Same words as `unknown`: the reason only splits the metrics, not what users read.
    reply_loop: 'LLM request failed',
    unknown: 'LLM request failed',
    length: 'LLM response reached the length limit',
};
/**
 * The custom provider a BYOK-attributed failure names. The host's BYOK error
 * attribution writes it into the failure text whatever `model.provider` an
 * OAuth route resolved to, and the shared parser reads it the same way the
 * final error does, so the retry event names the same provider.
 */
function byokCustomProviderId(message) {
    const providerId = parseByokErrorAttribution(message)?.errorProviderId;
    return providerId?.startsWith('custom_provider:') ? providerId : undefined;
}
/**
 * The fixed public error for a failed attempt: no request content or provider
 * text, only the user's own custom provider id when the failure names one.
 */
export function publicRetryError(normalized, reason) {
    const protocol = toLLMProtocolClassification(normalized);
    const providerId = byokCustomProviderId(normalized.sanitizedMessage);
    return {
        reason,
        ...(protocol ? { code: protocol.code } : {}),
        message: PUBLIC_ERROR_MESSAGES[reason],
        ...(providerId ? { providerId } : {}),
    };
}
/** Ask the inner stream to stop without waiting on one that may never settle. */
export function releaseIterator(iterator) {
    void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
}
function expectedToolsFrom(final) {
    return final.content.flatMap((block) => block.type === 'toolCall' ? [{ toolCallId: block.id, toolName: block.name }] : []);
}
export function classifyCallOutcome(final, thrown, explicitAbort, providerError) {
    if (thrown === undefined && final?.stopReason !== 'error' && final?.stopReason !== 'aborted') {
        return { outcome: 'success', errorKind: 'none', metricKind: 'none' };
    }
    const normalized = normalizeLLMError({
        ...(thrown !== undefined ? { raw: thrown } : {}),
        ...(providerError !== undefined ? { providerError } : {}),
        ...(final?.stopReason ? { finishReason: final.stopReason } : {}),
        ...(final?.errorMessage ? { errorMessage: final.errorMessage } : {}),
        explicitAbort: explicitAbort || final?.stopReason === 'aborted',
    });
    const errorKind = toLLMFailureErrorKind(normalized.facts);
    // A loop this layer cut has no provider error, and its words quote the reply;
    // the marker on the message names it. An abort stays an abort.
    if (errorKind !== 'abort' && readLLMStreamFailureKind({ final, thrown }) === 'llm_reply_loop') {
        return { outcome: 'error', errorKind: 'reply_loop', metricKind: 'reply_loop' };
    }
    return {
        outcome: errorKind === 'abort' ? 'abort' : 'error',
        errorKind,
        metricKind: toLLMMetricErrorKind(normalized.facts),
    };
}
/**
 * The event a settled logical call reports. A host verdict replaces the
 * classified failure, except when the call ran out of a local resource: that is
 * the cause and the verdict only names its symptom, so the verdict goes to
 * `legacyFinal` for hosts without registry metrics.
 */
function callSettledEvent(context, thrown, final) {
    const aborted = context.signal?.aborted === true;
    const classified = classifyCallOutcome(final, thrown, aborted, context.state.providerError);
    let finalOutcome = {
        outcome: classified.outcome,
        errorKind: classified.errorKind,
    };
    let legacyFinal = {
        outcome: classified.outcome,
        errorKind: classified.metricKind,
    };
    const verdict = context.state.terminalErrorKind;
    if (classified.outcome !== 'success' && !aborted && verdict) {
        legacyFinal = { outcome: verdict === 'abort' ? 'abort' : 'error', errorKind: verdict };
        if (!isLocalResourceErrorKind(finalOutcome.errorKind))
            finalOutcome = legacyFinal;
    }
    const usage = finalOutcome.outcome === 'success' ? callUsage(final) : undefined;
    return {
        sessionId: context.input.sessionId,
        turnId: context.input.turnId,
        callId: context.callId,
        scope: context.input.scope,
        provider: String(context.model.provider),
        model: String(context.model.id),
        final: finalOutcome,
        ...(isLocalResourceErrorKind(finalOutcome.errorKind) ? { legacyFinal } : {}),
        retryTriggered: context.state.retryTriggered,
        ...(context.state.retryReason ? { retryReason: context.state.retryReason } : {}),
        requestAttempts: context.state.requestAttempts,
        ...(finalOutcome.outcome === 'success' && final
            ? { expectedTools: expectedToolsFrom(final) }
            : {}),
        ...(usage ? { usage } : {}),
    };
}
/** Keep the provider error of the current attempt while passing it to the caller's observer. */
export function captureProviderError(options, state) {
    const callerOnProviderError = options?.onProviderError;
    const inFlightHeaders = readInFlightRequestHeaders(options);
    return {
        ...(options ?? {}),
        ...(inFlightHeaders ? { headers: { ...(options?.headers ?? {}), ...inFlightHeaders } } : {}),
        onProviderError(error, errorModel) {
            state.providerError = error;
            callerOnProviderError?.(error, errorModel);
        },
    };
}
/**
 * Project the provider usage of a successful call into the four raw buckets.
 *
 * Provider payloads are untrusted input, so a missing or non-finite bucket is
 * normalised to zero rather than propagated as NaN. Absent usage yields
 * `undefined` so observers can distinguish "no usage reported" from "zero
 * tokens used".
 */
function callUsage(final) {
    const usage = final?.usage;
    if (!usage)
        return undefined;
    return {
        input: finiteTokens(usage.input),
        output: finiteTokens(usage.output),
        cacheRead: finiteTokens(usage.cacheRead),
        cacheWrite: finiteTokens(usage.cacheWrite),
    };
}
export function readProviderUsage(final) {
    try {
        const usage = final?.usage;
        if (!usage)
            return { complete: false };
        const input = readTokenBucket(usage.input);
        const output = readTokenBucket(usage.output);
        const cacheRead = readTokenBucket(usage.cacheRead);
        const cacheWrite = readTokenBucket(usage.cacheWrite);
        const totalTokens = readTokenBucket(usage.totalTokens);
        return {
            reportedUsage: {
                ...(input.valid ? { input: input.value } : {}),
                ...(output.valid ? { output: output.value } : {}),
                ...(cacheRead.valid ? { cacheRead: cacheRead.value } : {}),
                ...(cacheWrite.valid ? { cacheWrite: cacheWrite.value } : {}),
                ...(totalTokens.valid ? { totalTokens: totalTokens.value } : {}),
            },
            usage: {
                input: input.value,
                output: output.value,
                cacheRead: cacheRead.value,
                cacheWrite: cacheWrite.value,
            },
            // A stream that ended in an error or abort reports only what arrived
            // before it stopped (e.g. the input counted at message start), so its
            // usage is partial even when every bucket is a valid number.
            complete: final?.stopReason !== 'error' &&
                final?.stopReason !== 'aborted' &&
                input.valid &&
                output.valid &&
                cacheRead.valid &&
                cacheWrite.valid,
        };
    }
    catch {
        return { complete: false };
    }
}
function readTokenBucket(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? { value, valid: true }
        : { value: 0, valid: false };
}
export function finiteTokens(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
/** APIs whose every whole reply counts its tokens. */
const REPLIES_COUNTED = new Set([
    'anthropic-messages',
    'openai-responses',
    'openai-codex-responses',
]);
/**
 * A reply that ended `stop` with no text and no tool call: reasoning alone
 * says nothing the agent can act on. A Messages API empty
 * `end_turn` that counted its prompt is the model's answer, and stays one. Chat Completions, which most subscription transports
 * (Gemini's among them) are translated to, fails on any empty stop.
 */
export function isEmptyReply(final) {
    // A custom stream may end with a malformed message: never read that as an empty reply.
    if (!final || typeof final !== 'object' || !Array.isArray(final.content))
        return false;
    if (final.stopReason !== 'stop')
        return false;
    const content = final.content;
    if (content.some((block) => block.type === 'toolCall' || (block.type === 'text' && block.text.trim().length > 0)))
        return false;
    // Messages and Responses count every whole reply; one that counted its tokens and said
    // nothing is the model's answer (a turn ending after a tool result), not a lost reply.
    if (REPLIES_COUNTED.has(String(final.api)) && countedUsage(final))
        return false;
    return true;
}
function countedUsage(final) {
    const usage = final.usage;
    if (!usage)
        return false;
    return (finiteTokens(usage.input) +
        finiteTokens(usage.output) +
        finiteTokens(usage.cacheRead) +
        finiteTokens(usage.cacheWrite) >
        0);
}
export function replayStream(source, iterator, buffered, extra = {}) {
    if (!extra.guard && !extra.pending) {
        return {
            async *[Symbol.asyncIterator]() {
                let index = 0;
                while (index < buffered.length) {
                    const event = buffered[index];
                    index += 1;
                    if (event !== undefined)
                        yield event;
                }
                for (;;) {
                    const next = await iterator.next();
                    if (next.done)
                        return;
                    yield next.value;
                }
            },
            result: () => source.result(),
        };
    }
    return guardedReplay(source, iterator, buffered, extra);
}
/**
 * Replay through one reader that both the iterator and `result()` drive, so a
 * loop cut decides the result even for a consumer (or a settlement observer)
 * that asks for the result before, or instead of, reading the events. Events
 * are queued until read; an early `return()` stops the reader and releases the
 * provider stream.
 */
function guardedReplay(source, iterator, buffered, extra) {
    const queue = [...buffered];
    let finished = false;
    let cancelled = false;
    let failure;
    let cut;
    let wake;
    let pumping;
    const wakeReader = () => {
        const waiter = wake;
        wake = undefined;
        waiter?.();
    };
    const pump = () => {
        pumping ??= (async () => {
            try {
                let pending = extra.pending;
                for (;;) {
                    if (cancelled)
                        return;
                    const next = pending ? await pending : await iterator.next();
                    pending = undefined;
                    if (cancelled || next.done)
                        return;
                    const final = extra.guard?.(next.value);
                    if (final) {
                        cut = final;
                        extra.stop?.();
                        queue.push({ type: 'error', reason: 'error', error: final });
                        return;
                    }
                    queue.push(next.value);
                    wakeReader();
                }
            }
            catch (error) {
                failure = { error };
            }
            finally {
                finished = true;
                wakeReader();
            }
        })();
        return pumping;
    };
    return {
        async *[Symbol.asyncIterator]() {
            void pump();
            try {
                for (;;) {
                    const event = queue.shift();
                    if (event !== undefined) {
                        yield event;
                        continue;
                    }
                    if (finished) {
                        if (failure)
                            throw failure.error;
                        return;
                    }
                    await new Promise((resolve) => {
                        wake = resolve;
                    });
                }
            }
            finally {
                if (!finished) {
                    cancelled = true;
                    releaseIterator(iterator);
                }
            }
        },
        async result() {
            await pump();
            return cut ?? source.result();
        },
    };
}
export function throwingReplayStream(buffered, thrown) {
    return {
        async *[Symbol.asyncIterator]() {
            let index = 0;
            while (index < buffered.length) {
                const event = buffered[index];
                index += 1;
                if (event !== undefined)
                    yield event;
            }
            throw thrown;
        },
        async result() {
            throw thrown;
        },
    };
}
export function commitsOutput(event, holdReasoning = false) {
    if (event.type === 'text_delta' || event.type === 'toolcall_delta')
        return event.delta.length > 0;
    if (event.type === 'thinking_delta')
        return !holdReasoning && event.delta.length > 0;
    if (event.type === 'text_end')
        return event.content.length > 0;
    if (event.type === 'thinking_end')
        return !holdReasoning && event.content.length > 0;
    if (event.type === 'toolcall_end')
        return true;
    return 'partial' in event && hasCommittedContent(event.partial, holdReasoning);
}
function hasCommittedContent(message, holdReasoning) {
    return message.content.some((block) => {
        if (block.type === 'text')
            return block.text.length > 0;
        if (block.type === 'thinking')
            return !holdReasoning && block.thinking.length > 0;
        return block.type === 'toolCall';
    });
}
export function isFailureMessage(message) {
    return message.stopReason === 'error' || message.stopReason === 'aborted';
}
/**
 * Server-directed `Retry-After` / rate-limit reset waits may exceed the 30 s
 * exponential backoff cap (e.g. a 60 s rolling RPM/TPM bucket), while staying
 * bounded inside the logical retry window so a pathological header cannot stall
 * a call for hours.
 */
export const MAX_SERVER_RETRY_AFTER_MS = 120_000;
function serverRetryAfterCapMs(policy) {
    return Math.max(policy.maxDelayMs, Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.floor(policy.maxRetryElapsedMs / 2)));
}
export function retryDelayMs(retryAfterMs, retryAttempt, policy, random) {
    if (retryAfterMs !== undefined) {
        return Math.min(serverRetryAfterCapMs(policy), Math.max(0, Math.ceil(retryAfterMs)));
    }
    const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retryAttempt - 1));
    return Math.floor(exponential / 2 + (clampRandom(random()) * exponential) / 2);
}
/**
 * Cap reported `maxRetries` when retrying a stream-watchdog timeout whose own
 * per-attempt bound prevents all `policy.maxRetries` attempts from fitting
 * inside the remaining `maxRetryElapsedMs` window (so a 300 s timeout under a
 * 300 s window reports `1/1` rather than `1/10`).
 */
export function resolveEffectiveMaxRetries(policy, retriesUsed, remainingWindowMs, streamTimeoutMs) {
    if (streamTimeoutMs === undefined || streamTimeoutMs <= 0)
        return policy.maxRetries;
    let max = retriesUsed;
    let budgetMs = Math.max(0, remainingWindowMs);
    while (max < policy.maxRetries) {
        const minNextDelayMs = retryDelayMs(undefined, max + 1, policy, () => 0);
        if (streamTimeoutMs + minNextDelayMs > budgetMs)
            break;
        budgetMs -= streamTimeoutMs + minNextDelayMs;
        max += 1;
    }
    return max;
}
function clampRandom(value) {
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
function findHeader(headers, target) {
    if (!headers)
        return undefined;
    for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === target)
            return value;
    }
    return undefined;
}
export function parseRetryAfterMs(headers, nowMs) {
    if (!headers)
        return undefined;
    const retryAfterMs = findHeader(headers, 'retry-after-ms');
    const parsedMillis = retryAfterMs === undefined ? undefined : Number(retryAfterMs);
    if (parsedMillis !== undefined && Number.isFinite(parsedMillis))
        return Math.max(0, parsedMillis);
    const retryAfter = findHeader(headers, 'retry-after');
    if (!retryAfter)
        return undefined;
    const parsedSeconds = Number(retryAfter);
    if (Number.isFinite(parsedSeconds))
        return Math.max(0, parsedSeconds * 1_000);
    const parsedDate = Date.parse(retryAfter);
    return Number.isNaN(parsedDate) ? undefined : Math.max(0, parsedDate - nowMs);
}
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ms|h|m|s)/giu;
const DURATION_UNIT_MS = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
};
function parseDurationOrResetMs(raw, nowMs) {
    const trimmed = raw?.trim();
    if (!trimmed)
        return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
        if (numeric >= 1_000_000_000_000)
            return Math.max(0, numeric - nowMs);
        if (numeric >= 1_000_000_000)
            return Math.max(0, numeric * 1_000 - nowMs);
        return Math.max(0, numeric * 1_000);
    }
    let totalMs = 0;
    let matchedChars = 0;
    for (const match of trimmed.matchAll(GO_DURATION_PART_RE)) {
        const amount = Number(match[1]);
        const unit = DURATION_UNIT_MS[(match[2] ?? '').toLowerCase()];
        if (!Number.isFinite(amount) || unit === undefined)
            return undefined;
        totalMs += amount * unit;
        matchedChars += match[0].length;
    }
    if (matchedChars === trimmed.replace(/\s+/gu, '').length && matchedChars > 0) {
        return Math.max(0, Math.ceil(totalMs));
    }
    const parsedDate = Date.parse(trimmed);
    return Number.isNaN(parsedDate) ? undefined : Math.max(0, parsedDate - nowMs);
}
const RATE_LIMIT_RESET_HEADER_RE = /^(?:x-ratelimit-reset(?:-(?:requests|tokens))?|[\w-]+-ratelimit-(?:unified|requests|tokens)-reset)$/iu;
function parseRateLimitResetHeadersMs(headers, nowMs) {
    if (!headers)
        return undefined;
    const resetMsRaw = findHeader(headers, 'x-ratelimit-reset-ms');
    const resetMs = resetMsRaw === undefined ? undefined : Number(resetMsRaw);
    if (resetMs !== undefined && Number.isFinite(resetMs))
        return Math.max(0, resetMs);
    for (const [name, value] of Object.entries(headers)) {
        if (!RATE_LIMIT_RESET_HEADER_RE.test(name))
            continue;
        const parsed = parseDurationOrResetMs(value, nowMs);
        if (parsed !== undefined)
            return parsed;
    }
    return undefined;
}
const MESSAGE_RETRY_HINT_MULTI_RE = /\b(?:please\s+)?(?:try\s+again|retry)\s+(?:in|after)\s+(\d+)\s*m(?:in(?:ute)?s?)?\s*(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/iu;
const MESSAGE_RETRY_HINT_SINGLE_RE = /\b(?:please\s+)?(?:try\s+again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?)\b/iu;
const GOOGLE_RETRY_DELAY_RE = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/iu;
function unitMultiplierMs(unit) {
    const lower = unit.toLowerCase();
    if (lower.startsWith('ms') || lower.startsWith('millisecond'))
        return 1;
    if (lower.startsWith('m'))
        return 60_000;
    return 1_000;
}
export function parseMessageRetryHintMs(...sources) {
    for (const source of sources) {
        const text = source instanceof Error ? source.message : typeof source === 'string' ? source : undefined;
        if (!text || REFUSAL_COOLDOWN_RE.test(text))
            continue;
        const multi = MESSAGE_RETRY_HINT_MULTI_RE.exec(text);
        if (multi?.[1] && multi[2]) {
            return Math.ceil(Number(multi[1]) * 60_000 + Number(multi[2]) * 1_000);
        }
        const single = MESSAGE_RETRY_HINT_SINGLE_RE.exec(text);
        if (single?.[1] && single[2]) {
            return Math.ceil(Number(single[1]) * unitMultiplierMs(single[2]));
        }
        const google = GOOGLE_RETRY_DELAY_RE.exec(text);
        if (google?.[1])
            return Math.ceil(Number(google[1]) * 1_000);
    }
    return undefined;
}
export function parseShouldRetryHeader(responseHeaders, errors) {
    const candidates = [responseHeaders, ...errors.map(errorHeaders)];
    for (const headers of candidates) {
        const raw = findHeader(headers, 'x-should-retry')?.trim().toLowerCase();
        if (raw === 'true')
            return true;
        if (raw === 'false')
            return false;
    }
    return undefined;
}
/**
 * The wait a failed attempt names: explicit `Retry-After`, body retry hints,
 * or (on rate-limit responses) the bucket reset header.
 */
export function failureRetryAfterMs(responseHeaders, errors, nowMs, options = {}) {
    const fromResponse = parseRetryAfterMs(responseHeaders, nowMs);
    if (fromResponse !== undefined)
        return fromResponse;
    for (const error of errors) {
        const fromError = parseRetryAfterMs(errorHeaders(error), nowMs);
        if (fromError !== undefined)
            return fromError;
    }
    const fromHint = parseMessageRetryHintMs(...(options.messages ?? []), ...errors);
    if (fromHint !== undefined)
        return fromHint;
    if (!options.rateLimited)
        return undefined;
    const fromReset = parseRateLimitResetHeadersMs(responseHeaders, nowMs);
    if (fromReset !== undefined)
        return fromReset;
    for (const error of errors) {
        const fromErrorReset = parseRateLimitResetHeadersMs(errorHeaders(error), nowMs);
        if (fromErrorReset !== undefined)
            return fromErrorReset;
    }
    return undefined;
}
/** An HTTP error's response headers, as a Fetch `Headers` or a plain record. */
function errorHeaders(error) {
    if (typeof error !== 'object' || error === null)
        return undefined;
    const headers = error.headers;
    if (typeof headers !== 'object' || headers === null)
        return undefined;
    const record = {};
    if (typeof headers.forEach === 'function') {
        headers.forEach((value, name) => {
            if (typeof name === 'string' && typeof value === 'string')
                record[name] = value;
        });
    }
    else {
        for (const [name, value] of Object.entries(headers)) {
            if (typeof value === 'string')
                record[name] = value;
        }
    }
    return record;
}
/**
 * Polls of an offline wait start from at most 1 s: they only probe whether the
 * network is back (an online hint wakes them early anyway), so the longer
 * retry base would only delay the first request after the network returns. A
 * caller's shorter base still applies.
 */
const OFFLINE_POLL_BASE_DELAY_MS = 1_000;
export function offlinePollPolicy(policy) {
    return { ...policy, baseDelayMs: Math.min(policy.baseDelayMs, OFFLINE_POLL_BASE_DELAY_MS) };
}
export function retryTimeout() {
    const error = new Error('LLM request timed out');
    error.name = 'TimeoutError';
    return error;
}
export function createRetryBudget(callerSignal, deadlineAt) {
    const controller = new AbortController();
    let expired = false;
    const expire = () => {
        expired = true;
        controller.abort(retryTimeout());
    };
    let timer;
    const arm = (at) => {
        if (timer !== undefined)
            clearTimeout(timer);
        timer = undefined;
        if (expired || at === undefined)
            return;
        const delay = Math.max(0, at - Date.now());
        if (delay === 0)
            return expire();
        timer = setTimeout(expire, delay);
        timer.unref?.();
    };
    arm(deadlineAt);
    return {
        // Clearing the deadline must never detach subsequent user cancellation.
        signal: AbortSignal.any([callerSignal, controller.signal]),
        expired: () => expired,
        arm,
        stop: () => arm(undefined),
    };
}
/**
 * Only transport failures can mean the device is offline, and the host probe
 * decides. A failing probe counts as online, so the charged budget still ends
 * the call.
 */
export async function checkDeviceConnectivity(recovery, baseUrl, retryReason, signal, options) {
    if (!isLLMTransportRetryReason(retryReason))
        return 'online';
    if (signal?.aborted)
        return 'online';
    try {
        if (recovery.classifyConnectivity) {
            return options
                ? await recovery.classifyConnectivity(baseUrl, signal, options)
                : await recovery.classifyConnectivity(baseUrl, signal);
        }
        return (options
            ? await recovery.isOffline(baseUrl, signal, options)
            : await recovery.isOffline(baseUrl, signal))
            ? 'offline'
            : 'online';
    }
    catch {
        return 'online';
    }
}
/**
 * Sleep like `sleep` through an offline wait. The host's next resume hint ends
 * it early and resolves true: the device slept, so the wait opens a fresh
 * offline window. Its next online hint ends it early and resolves false: the
 * network is back, so the caller retries now within the same window.
 */
export async function sleepUntilResume(sleep, delayMs, signal, recovery) {
    if (!recovery) {
        await sleep(delayMs, signal);
        return false;
    }
    const resume = new AbortController();
    const online = new AbortController();
    const unsubscribeResume = recovery.onResume(() => resume.abort());
    const unsubscribeOnline = recovery.onOnline(() => online.abort());
    const hints = [resume.signal, online.signal];
    const linked = AbortSignal.any(signal ? [signal, ...hints] : hints);
    try {
        await sleep(delayMs, linked);
        return false;
    }
    catch (error) {
        if (signal?.aborted)
            throw error;
        if (resume.signal.aborted)
            return true;
        if (online.signal.aborted)
            return false;
        throw error;
    }
    finally {
        unsubscribeResume();
        unsubscribeOnline();
    }
}
export function createSystemWakeLatch(recovery) {
    let woke = false;
    let unsubscribe;
    return {
        arm() {
            if (unsubscribe || !recovery)
                return;
            try {
                unsubscribe = recovery.onResume(() => {
                    woke = true;
                });
            }
            catch {
                // A host without resume hints still has the overrun check.
            }
        },
        mark() {
            woke = true;
        },
        take() {
            const noticed = woke;
            woke = false;
            return noticed;
        },
        dispose() {
            unsubscribe?.();
            unsubscribe = undefined;
        },
    };
}
export function abortableSleep(delayMs, signal) {
    if (signal?.aborted)
        return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (signal)
                reject(abortError(signal));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
/** Read the live abort state; a narrowed inline read would go stale across awaits. */
export function signalAborted(signal) {
    return signal?.aborted === true;
}
export function abortError(signal) {
    return signal.reason instanceof Error ? signal.reason : new Error('LLM retry cancelled');
}
export function asError(value) {
    return value instanceof Error ? value : new Error(String(value ?? 'LLM request failed'));
}
export function defaultCallId() {
    return (globalThis.crypto?.randomUUID?.() ??
        `llm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
}
/**
 * After a refusal a provider may hold the caller off for a while and answer
 * every request with a 429 that names the wait, e.g.
 * `429 caller user is cooling down after refusal, retry after 16s`. A retry
 * sent before then is refused the same way, so automatic retries wait it out.
 */
const REFUSAL_COOLDOWN_RE = /cooling\s+down\s+after\s+refusal\b[\s\S]{0,80}?retry\s+after\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/iu;
/** The wait a refusal cool-down names in milliseconds; undefined when `texts` name none. */
export function refusalCooldownMs(...texts) {
    for (const text of texts) {
        const seconds = text ? Number(REFUSAL_COOLDOWN_RE.exec(text)?.[1]) : Number.NaN;
        if (Number.isFinite(seconds) && seconds >= 0)
            return Math.ceil(seconds * 1_000);
    }
    return undefined;
}
/**
 * The refusal cool-down a failure names in its own words or the provider's, as the
 * retry failure's `cooldownMs`: retries wait it out.
 */
export function refusalWaitFields(...sources) {
    const texts = sources.map((source) => source instanceof Error ? source.message : typeof source === 'string' ? source : undefined);
    const cooldownMs = refusalCooldownMs(...texts);
    return cooldownMs === undefined ? {} : { cooldownMs };
}
export function createNetworkWaitWindow() {
    let offlineSinceMs;
    let congestedSinceMs;
    return {
        recordAndIsExpired(verdict, nowMs, limits) {
            if (verdict === 'congested') {
                congestedSinceMs ??= nowMs;
                const limitMs = limits.maxCongestedWaitMs ?? limits.maxOfflineWaitMs;
                return nowMs - congestedSinceMs > limitMs;
            }
            offlineSinceMs ??= nowMs;
            congestedSinceMs = undefined;
            return nowMs - offlineSinceMs > limits.maxOfflineWaitMs;
        },
        clearCongested() {
            congestedSinceMs = undefined;
        },
        reset() {
            offlineSinceMs = undefined;
            congestedSinceMs = undefined;
        },
    };
}
export function isByokProvider(provider) {
    return provider === 'minimax_api' || provider.startsWith('custom_provider:');
}
export async function settleResult(source, settle) {
    try {
        const final = await source.result();
        settle(final);
        return final;
    }
    catch (error) {
        settle(undefined, error);
        throw error;
    }
}
export async function observe(promise) {
    try {
        await promise;
    }
    catch {
        // The consumer-facing result retains the rejection.
    }
}
export function observeCallSettlement(source, context) {
    if (!context.input.onCallSettled)
        return source;
    let settled = false;
    const settle = (final, error) => {
        if (settled)
            return;
        settled = true;
        notifyCallSettled(context, error, final);
    };
    const result = settleResult(source, settle);
    void observe(result);
    return {
        [Symbol.asyncIterator]() {
            let inner;
            try {
                inner = source[Symbol.asyncIterator]();
            }
            catch (error) {
                settle(undefined, error);
                throw error;
            }
            const iterator = {
                async next(...args) {
                    try {
                        return await inner.next(...args);
                    }
                    catch (error) {
                        settle(undefined, error);
                        throw error;
                    }
                },
            };
            if (inner.return)
                iterator.return = inner.return.bind(inner);
            if (inner.throw)
                iterator.throw = inner.throw.bind(inner);
            return iterator;
        },
        result: () => result,
    };
}
export function notifyCallSettled(context, thrown, final) {
    const observer = context.input.onCallSettled;
    if (!observer || context.state.settled)
        return;
    context.state.settled = true;
    void observeObserver(observer, callSettledEvent(context, thrown, final));
}
async function observeObserver(observer, event) {
    try {
        await observer(event);
    }
    catch {
        // Final-call observability must never change provider-call behavior.
    }
}
export async function notify(observer, event) {
    try {
        await observer?.(event);
    }
    catch {
        // Observability must never change provider-call correctness.
    }
}
export const EMPTY_REPLY_MESSAGE = 'LLM provider returned an empty response: the reply ended without text or a tool call';
export function streamInterruptionFailure(drained, facts, nowMs, thinkingGuard) {
    if (drained.kind === 'done') {
        const physical = thinkingGuard?.physical;
        if (!physical || drained.spokeVisibleOutput || !thinkingGuard.canRetryEmpty)
            return undefined;
        if (!isEmptyReply(physical))
            return undefined;
        const normalized = normalizeLLMError({ errorMessage: EMPTY_REPLY_MESSAGE });
        return {
            kind: 'empty_response',
            error: publicRetryError(normalized, 'empty_response'),
            retryReason: 'empty_response',
            partial: physical,
            interruptedMessage: EMPTY_REPLY_MESSAGE,
            handoverMessage: physical,
        };
    }
    if (drained.kind !== 'error' && drained.kind !== 'thrown')
        return undefined;
    if (drained.kind === 'error' &&
        !drained.spokeVisibleOutput &&
        thinkingGuard?.canRetryLoop &&
        readLLMStreamFailureKind({ final: drained.message }) === 'llm_reply_loop') {
        const normalized = normalizeLLMError({ errorMessage: drained.message.errorMessage });
        return {
            kind: 'reply_loop',
            error: publicRetryError(normalized, 'reply_loop'),
            retryReason: 'reply_loop',
            partial: drained.partial ?? drained.message,
            interruptedMessage: drained.message.errorMessage ?? PUBLIC_ERROR_MESSAGES.reply_loop,
        };
    }
    const final = drained.kind === 'error' ? drained.message : undefined;
    const responseStatus = facts.response?.status;
    const failureStatus = responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300)
        ? responseStatus
        : undefined;
    const normalized = normalizeLLMError({
        ...(drained.kind === 'thrown'
            ? { raw: drained.error }
            : facts.providerError !== undefined
                ? { raw: { message: final?.errorMessage, cause: facts.providerError } }
                : {}),
        ...(final?.stopReason ? { finishReason: final.stopReason } : {}),
        ...(final?.errorMessage ? { errorMessage: final.errorMessage } : {}),
        ...(failureStatus !== undefined ? { statusCode: failureStatus } : {}),
        explicitAbort: final?.stopReason === 'aborted',
    });
    const classified = toLLMRetryDecision(normalized);
    const recoverable = drained.spokeVisibleOutput
        ? isLLMRecoverableStreamInterruption(normalized)
        : isLLMRecoverableStreamInterruption(normalized) ||
            (classified.retryable && !isLLMDeterministicStreamRefusal(normalized));
    if (!recoverable)
        return undefined;
    const metricReason = toLLMMetricErrorKind(normalized.facts);
    const retryReason = classified.retryable ? classified.reason : 'network';
    const rateLimited = retryReason === 'rate_limited' || retryReason === 'tpm_rate_limited';
    return {
        error: publicRetryError(normalized, metricReason),
        retryReason,
        retryAfterMs: failureRetryAfterMs(facts.response?.headers, [facts.providerError, drained.kind === 'thrown' ? drained.error : undefined], nowMs, { rateLimited, messages: [final?.errorMessage, normalized.sanitizedMessage] }),
        ...(drained.partial ? { partial: drained.partial } : {}),
        interruptedMessage: drained.kind === 'error'
            ? (drained.message.errorMessage ?? PUBLIC_ERROR_MESSAGES.network)
            : asError(drained.error).message,
    };
}
export function partialStreamResetEvent(partial, model, settle) {
    const cleared = clearedPartial(partial, model);
    const event = {
        type: 'text_start',
        contentIndex: 0,
        partial: cleared,
    };
    Object.defineProperty(event, LLM_PARTIAL_STREAM_RESET, {
        value: {
            abandoned: partial ?? cleared,
            ...(settle ? { settle } : {}),
        },
        enumerable: true,
    });
    return event;
}
export async function waitResetOrAbort(settled, signal) {
    if (!signal) {
        await settled;
        return;
    }
    if (signal.aborted)
        return;
    let onAbort;
    const aborted = new Promise((resolve) => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        await Promise.race([settled, aborted]);
    }
    finally {
        signal.removeEventListener('abort', onAbort);
    }
}
function clearedPartial(partial, model) {
    if (!partial) {
        return {
            role: 'assistant',
            content: [],
            api: String(model.api),
            provider: String(model.provider),
            model: String(model.id),
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: 0,
        };
    }
    const cleared = { ...partial, content: [], stopReason: 'stop' };
    delete cleared.errorMessage;
    return cleared;
}
export function endedAfterReset(partial, model, stopReason, errorMessage) {
    return { ...clearedPartial(partial, model), stopReason, errorMessage };
}
export function decideAttemptRetry(input) {
    const { normalized } = input;
    if (input.contentReviewed) {
        return { retryable: false, reason: toLLMMetricErrorKind(normalized.facts) };
    }
    const classifiedDecision = toLLMRetryDecision(normalized);
    const terminalDecision = !classifiedDecision.retryable &&
        (classifiedDecision.reason === 'abort' ||
            classifiedDecision.reason === 'auth' ||
            classifiedDecision.reason === 'usage_limit' ||
            classifiedDecision.reason === 'credits_exhausted' ||
            classifiedDecision.reason === 'content_filter');
    const deterministic = terminalDecision || isLLMDeterministicRequestRejection(normalized) || input.isOverflow;
    if (input.vetoDeterministicRejections && isLLMDeterministicStreamRefusal(normalized)) {
        return { retryable: false, reason: toLLMMetricErrorKind(normalized.facts) };
    }
    if (input.shouldRetryHeader === false &&
        classifiedDecision.reason !== 'overloaded' &&
        !isLLMTransportRetryReason(classifiedDecision.reason)) {
        return { retryable: false, reason: toLLMMetricErrorKind(normalized.facts) };
    }
    if (!deterministic && (input.retryAllErrors || input.shouldRetryHeader === true)) {
        if (!classifiedDecision.retryable) {
            return { retryable: true, reason: classifiedDecision.reason };
        }
    }
    if (!classifiedDecision.retryable &&
        input.recoverStreamInterruptions &&
        isLLMRecoverableStreamInterruption(normalized)) {
        return { retryable: true, reason: 'network' };
    }
    return classifiedDecision;
}
export function isAbortFailure(failure) {
    return failure.normalized.facts.explicitAbort;
}
export async function discardAttempt(failure) {
    if (!failure.iterator?.return)
        return;
    await failure.iterator.return();
}
export function terminalFailure(failure) {
    if (failure.streamFailure)
        return failure.streamFailure.handover();
    if (!failure.stream)
        throw asError(failure.thrown);
    if (failure.thrown !== undefined) {
        return throwingReplayStream(failure.buffered, failure.thrown);
    }
    if (!failure.iterator)
        throw new Error('LLM failure stream iterator is unavailable');
    return replayStream(failure.stream, failure.iterator, failure.buffered);
}
export function observeTerminalFailure(failure, context) {
    try {
        return observeCallSettlement(terminalFailure(failure), context);
    }
    catch (error) {
        notifyCallSettled(context, error);
        throw error;
    }
}
export function resolvePolicy(policy) {
    return { ...DEFAULT_LLM_RETRY_POLICY, ...(policy ?? {}) };
}
export function resolveReplyGuardPolicy(policy, scope) {
    const defaultHold = scope === 'agent' ? DEFAULT_LLM_REPLY_GUARD_POLICY.holdReasoning : true;
    const merged = {
        ...DEFAULT_LLM_REPLY_GUARD_POLICY,
        holdReasoning: defaultHold,
        ...(policy ?? {}),
    };
    const count = (value, fallback) => Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
    const d = DEFAULT_LLM_REPLY_GUARD_POLICY;
    return {
        emptyRetries: count(merged.emptyRetries, d.emptyRetries),
        holdReasoning: merged.holdReasoning === true,
        holdReasoningMaxMs: count(merged.holdReasoningMaxMs, d.holdReasoningMaxMs),
        holdReasoningMaxEvents: count(merged.holdReasoningMaxEvents, d.holdReasoningMaxEvents),
        holdReasoningMaxChars: count(merged.holdReasoningMaxChars, d.holdReasoningMaxChars),
        loopGuard: merged.loopGuard !== false,
        loopRetries: count(merged.loopRetries, d.loopRetries),
    };
}
//# sourceMappingURL=llm-retry-support.js.map