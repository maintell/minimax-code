import { createAssistantMessageEventStream, isContextOverflow, } from '@earendil-works/pi-ai';
import { normalizeLLMError, } from '@mavis/shared/llm-error-classifier';
import { LLM_AWAIT_PARTIAL_STREAM_RESET } from '../protocol/stream-reset.js';
import { parseContentReviewError } from './content-review.js';
import { runWithLLMCallLifecycle, } from './llm-call-lifecycle.js';
import { LLMReplyLoopGuard, llmReplyLoopMessage, } from './llm-reply-loop-guard.js';
import { readLLMStreamFailureTimeoutMs, withLLMStreamFailure, } from './llm-stream-failure.js';
import { abortError, abortableSleep, captureProviderError, classifyCallOutcome, commitsOutput, createNetworkWaitWindow, createRetryBudget, checkDeviceConnectivity, createSystemWakeLatch, decideAttemptRetry, defaultCallId, discardAttempt, EMPTY_REPLY_MESSAGE, endedAfterReset, isAbortFailure, isByokProvider, isEmptyReply, isFailureMessage, failureRetryAfterMs, notify, notifyCallSettled, observe, observeCallSettlement, observeTerminalFailure, offlinePollPolicy, parseShouldRetryHeader, partialStreamResetEvent, waitResetOrAbort, PUBLIC_ERROR_MESSAGES, publicRetryError, readProviderUsage, releaseIterator, replayStream, resolveEffectiveMaxRetries, resolvePolicy, resolveReplyGuardPolicy, retryDelayMs, retryTimeout, settleResult, signalAborted, sleepUntilResume, streamInterruptionFailure, terminalFailure, refusalWaitFields, } from './llm-retry-support.js';
/** Symbol-keyed identity shared by physical attempts of one logical call. */
export const LLM_RETRY_CALL_IDENTITY = Symbol('mavis.llmRetryCallIdentity');
/** Required synchronous admission hook, called before each physical request; failures stop dispatch. */
export const LLM_RETRY_BEFORE_REQUEST = Symbol('mavis.llmRetryBeforeRequest');
/** Symbol-keyed observer for every physical provider request in a logical call. */
export const LLM_RETRY_REQUEST_SETTLED_OBSERVER = Symbol('mavis.llmRetryRequestSettledObserver');
/** A wait that overran its delay by more than this spanned a system sleep. */
export const SYSTEM_SLEEP_GAP_MS = 30_000;
/**
 * Whether a wait of `delayMs` that started at `sleptFromMs` spanned a system
 * sleep. Timers stand still while the system sleeps and the wall clock does
 * not, and an overdue timer fires on wake before any resume hint arrives, so
 * the overrun itself marks the wake: time asleep is not time waited.
 */
export function overranSystemSleep(sleptFromMs, nowMs, delayMs) {
    return nowMs - sleptFromMs > delayMs + SYSTEM_SLEEP_GAP_MS;
}
/**
 * One backoff for every retryable failure, whatever its reason.
 *
 * Why one: the failures that reach a retry recover on the provider's clock,
 * not ours. A 429 is metered over a rolling minute, and a 529 overload or a
 * gateway 5xx typically lasts tens of seconds to minutes. A 1 s base spent a
 * whole budget in ~16 s (0.5/1/2/4/8 s at zero jitter), inside the very window
 * that had just refused the request, so the call gave up while the provider
 * was still refusing. A timeout already spent its own wait before failing, so
 * a few more seconds before its retry do not show; a device that is offline is
 * waited out by network recovery instead, outside this budget.
 *
 * Shape: equal-jitter exponential from a 5 s base, each wait capped at 30 s
 * (2.5–5, 5–10, 10–20 s, then 15–30 s), at most ten retries and at most 300 s
 * from the first failure, whichever comes first. Ten waits take ~122 s at zero
 * jitter and ~245 s at full jitter, so the elapsed window only cuts in when the
 * failing requests themselves are slow. `Retry-After` still wins over the
 * computed wait (`retryDelayMs`), and a refusal cool-down still sets a floor.
 */
export const DEFAULT_LLM_RETRY_POLICY = {
    maxRetries: 10,
    baseDelayMs: 5_000,
    maxDelayMs: 30_000,
    maxRetryElapsedMs: 300_000,
};
export const DEFAULT_LLM_REPLY_GUARD_POLICY = {
    emptyRetries: 2,
    holdReasoning: false,
    holdReasoningMaxMs: 4 * 60_000,
    holdReasoningMaxEvents: 20_000,
    holdReasoningMaxChars: 1 << 20,
    loopGuard: true,
    loopRetries: 1,
};
/** A hold never runs into the call's own deadline: it is released this long before it. */
const HOLD_DEADLINE_MARGIN_MS = 1_000;
/** Message prefix of {@link LLMRequestStoppedError}; Pi keeps only the message of a run failure. */
export const LLM_REQUEST_STOPPED_MESSAGE_PREFIX = 'LLM request stopped before sending:';
/** The host refused to send a logical request (see `LLMRequestAdmission`). */
export class LLMRequestStoppedError extends Error {
    reason;
    name = 'LLMRequestStoppedError';
    constructor(reason) {
        super(`${LLM_REQUEST_STOPPED_MESSAGE_PREFIX} ${reason}`);
        this.reason = reason;
    }
}
/** Whether a Pi run failure is a request the host refused to send. */
export function isLLMRequestStoppedMessage(message) {
    return message?.startsWith(LLM_REQUEST_STOPPED_MESSAGE_PREFIX) === true;
}
/** Add framework-owned transport retry to a provider StreamFn. Hosts opt in explicitly. */
export function withLLMRetry(inner, input) {
    return (async (model, context, options) => {
        const callId = input.generateCallId?.() ?? defaultCallId();
        const identity = {};
        const state = { retryTriggered: false, requestAttempts: 0 };
        if (!input.lifecycle)
            return createRetryLoop(inner, input, callId, identity, state)(model, context, options);
        const callerSignal = options?.signal ?? new AbortController().signal;
        // The host contract is absolute Unix ms, independent of a test/observer clock.
        // Short auxiliary requests must not acquire a fresh, longer budget during admission/recovery.
        const requestedMs = options?.timeoutMs;
        const timeoutMs = typeof requestedMs === 'number' && Number.isFinite(requestedMs) && requestedMs > 0
            ? requestedMs
            : Infinity;
        // Admission (and the host's recovery) is bounded by the retry budget, including the per-attempt
        // admission the lease runs before it sends (an account's queue for a free slot). The request
        // itself is not: once sent, only the caller's own timeout bounds it, as without a host lease
        // (agent-core's first-event and idle watchdogs bound the wait for a reply).
        const deadlineAt = Date.now() + Math.floor(Math.min(resolvePolicy(input.policy).maxRetryElapsedMs, timeoutMs));
        const hardDeadlineAt = Number.isFinite(timeoutMs)
            ? Date.now() + Math.floor(timeoutMs)
            : undefined;
        const budget = createRetryBudget(callerSignal, deadlineAt);
        // The lease calls this once its admission is done and the request goes out.
        const sent = (sentModel, sentContext, sentOptions) => {
            budget.arm(hardDeadlineAt);
            return inner(sentModel, sentContext, sentOptions);
        };
        const settlement = { input, model, callId, state, signal: callerSignal };
        try {
            const stream = await runWithLLMCallLifecycle(input.lifecycle, {
                identity,
                callId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                scope: input.scope,
                signal: budget.signal,
                deadlineAt,
            }, async (lease) => createRetryLoop(lease.wrapAttempt(sent), input, callId, identity, state, lease, hardDeadlineAt, budget, deadlineAt)(model, context, { ...options, signal: lease.signal }));
            // Required cleanup settles before the logical outcome is published.
            return observeCallSettlement(stream, settlement);
        }
        catch (error) {
            if (budget.expired() && !callerSignal.aborted)
                state.terminalErrorKind = 'timeout';
            notifyCallSettled(settlement, error);
            throw error;
        }
        finally {
            budget.stop();
        }
    });
}
function createRetryLoop(inner, input, callId, callIdentity, state, lease, 
/** With a host lease: the caller's own timeout, the only bound on a request in flight. */
hardDeadlineAt, budget, 
/** With a host lease: the bound on the first attempt's admission (the retry budget). */
admissionDeadlineAt) {
    const policy = resolvePolicy(input.policy);
    const replyGuard = resolveReplyGuardPolicy(input.replyGuard, input.scope);
    const nowMs = input.nowMs ?? Date.now;
    const random = input.random ?? Math.random;
    const sleep = input.sleep ?? abortableSleep;
    // Request accounting (upstream): the agent scope's admission lifecycle, or a
    // counting-only recorder for every non-title scope.
    const lifecycle = input.scope === 'agent' && input.requestLifecycle
        ? input.requestLifecycle
        : input.scope !== 'title' && input.usageRecorder
            ? recordingLifecycle(input.usageRecorder, input.scope)
            : undefined;
    return (async (model, originalContext, options) => {
        // Admission may stop the request before any transport: no call settles then.
        const request = await admitRequest(lifecycle, callId, originalContext);
        const { context } = request;
        // With a host lease, only the outer cleanup wrapper may publish settlement.
        const settlement = {
            input: lease ? { ...input, onCallSettled: undefined } : input,
            model,
            callId,
            state,
            signal: options?.signal,
        };
        // Retries charged to `policy`; offline waits never count against it.
        let retriesUsed = 0;
        let retryStartedAtMs;
        // Offline waits are not charged. They are bounded by `maxOfflineWaitMs` from
        // the first offline verdict; only a system wake opens a fresh offline window,
        // so a probe that flips between verdicts still ends the call.
        const networkWaitWindow = createNetworkWaitWindow();
        let offlinePolls = 0;
        // With a host lease: retries and recovery share the retry budget from the first failure.
        let retryDeadlineAt;
        let currentAdmissionDeadlineAt = admissionDeadlineAt;
        const freshAdmissionDeadlineAt = () => admissionDeadlineAt === undefined
            ? undefined
            : Math.min(hardDeadlineAt ?? Infinity, Date.now() + policy.maxRetryElapsedMs);
        const deadlineAt = () => retryDeadlineAt ?? hardDeadlineAt;
        // Short calls with an explicit caller timeout keep their hard bound; unbounded calls
        // wait out device network outages and system sleep even under a host credential lease.
        const offlineRecovery = hardDeadlineAt === undefined ? input.networkRecovery : undefined;
        let requestAttempt = 1;
        // Asks spent on empty and looping replies; each is also a retry of the policy's budget.
        let emptyRetries = 0;
        let loopRetries = 0;
        let effectiveMaxRetries = policy.maxRetries;
        const wake = createSystemWakeLatch(offlineRecovery);
        const event = (status, error, exhaustedReason) => ({
            sessionId: input.sessionId,
            turnId: input.turnId,
            callId,
            scope: input.scope,
            status,
            retryAttempt: retriesUsed,
            maxRetries: effectiveMaxRetries,
            requestAttempt,
            ...(exhaustedReason ? { exhaustedReason } : {}),
            ...(error ? { error } : {}),
        });
        try {
            while (retriesUsed <= policy.maxRetries) {
                if (options?.signal?.aborted)
                    throw abortError(options.signal);
                const attemptDeadlineAt = deadlineAt();
                if (attemptDeadlineAt !== undefined && Date.now() >= attemptDeadlineAt)
                    throw retryTimeout();
                // The lease's admission for this attempt is bounded by the retry budget; the wrapped inner
                // re-arms the caller's own timeout once the request is sent.
                budget?.arm(retryDeadlineAt ?? currentAdmissionDeadlineAt);
                state.terminalErrorKind = undefined;
                state.providerError = undefined;
                const beforeRequest = options?.[LLM_RETRY_BEFORE_REQUEST];
                beforeRequest?.(requestAttempt);
                await lifecycle?.beforeAttempt({ callId, requestAttempt });
                // Admission/accounting can yield while the user stops the turn.
                if (options?.signal?.aborted)
                    throw abortError(options.signal);
                state.requestAttempts = requestAttempt;
                const preflight = await preflightAttempt(inner, model, context, captureProviderError(options, state), nowMs, callIdentity, isByokProvider(model.provider), requestAttempt, request.observeAttempt(requestSettledObserver(options)), budget, {
                    policy: replyGuard,
                    emptyRetry: emptyRetries < replyGuard.emptyRetries && retriesUsed < policy.maxRetries,
                    loopRetry: loopRetries < replyGuard.loopRetries && retriesUsed < policy.maxRetries,
                    ...(attemptDeadlineAt !== undefined ? { deadlineAt: attemptDeadlineAt } : {}),
                }, { recoverStreamInterruptions: input.recoverPartialStream === true });
                if (options?.signal?.aborted) {
                    if (preflight.kind !== 'committed') {
                        if (requestAttempt > 1)
                            await notify(input.observer, event('cancelled', preflight.failure.error));
                        return request.settleWith(await request.guardThrow(options?.signal, () => observeTerminalFailure(preflight.failure, settlement)), options?.signal);
                    }
                    throw abortError(options.signal);
                }
                if (preflight.kind === 'committed') {
                    budget?.stop();
                    input.networkRecovery?.markReachable(model.baseUrl);
                    if (requestAttempt > 1)
                        await notify(input.observer, event('recovered'));
                    const committed = input.recoverPartialStream === true
                        ? recoveringStream(preflight.stream, preflight.facts, {
                            inner,
                            input,
                            policy,
                            replyGuard,
                            model,
                            context,
                            options,
                            callId,
                            callIdentity,
                            state,
                            ...(lease ? { lease } : {}),
                            lifecycle,
                            request,
                            networkRecovery: offlineRecovery,
                            ...(hardDeadlineAt !== undefined ? { deadlineAt: hardDeadlineAt } : {}),
                            requestAttempt,
                            retriesUsed,
                            emptyRetries,
                            loopRetries,
                            nowMs,
                            random,
                            sleep,
                        })
                        : preflight.stream;
                    return request.settleWith(observeCallSettlement(committed, settlement), options?.signal);
                }
                const failure = preflight.failure;
                const owned = failure.streamFailure;
                // A reply this layer ends on its own (a loop cut) is not the host's to judge.
                const hostDecision = owned && !owned.retry
                    ? undefined
                    : await lease?.classifyFailure?.({
                        ...(failure.thrown !== undefined ? { thrown: failure.thrown } : {}),
                        ...(failure.final !== undefined ? { final: failure.final } : {}),
                        ...(failure.response !== undefined ? { response: failure.response } : {}),
                    });
                const ownDecision = {
                    kind: preflight.kind === 'failure' ? 'retry' : 'terminal',
                    errorKind: failure.error.reason,
                    ...(preflight.kind === 'failure' ? { retryReason: preflight.failure.retryReason } : {}),
                    retryAfterMs: failure.retryAfterMs,
                };
                // An empty or looping reply came whole over a healthy transport, which a provider
                // classifier only reads as a bad request: the host may move it to another account
                // (`retry`), and any other verdict leaves it to this layer's own bounded retry.
                const decision = owned
                    ? owned.retry && hostDecision?.kind === 'retry'
                        ? hostDecision
                        : ownDecision
                    : (hostDecision ?? ownDecision);
                if (hostDecision && !owned) {
                    failure.error = publicRetryError(failure.normalized, decision.errorKind);
                    state.terminalErrorKind = decision.errorKind;
                }
                const failureAtMs = nowMs();
                // An offline device is waited out instead of spending the retry budget.
                // A host lease bounds the whole call by its deadline, so it keeps the
                // bounded budget only.
                const recovery = offlineRecovery;
                const connectivity = recovery &&
                    preflight.kind === 'failure' &&
                    decision.kind === 'retry' &&
                    !owned &&
                    !isAbortFailure(failure)
                    ? await checkDeviceConnectivity(recovery, model.baseUrl, preflight.failure.retryReason, options?.signal, isByokProvider(model.provider) ? { byokProvider: true } : undefined)
                    : 'online';
                if (recovery && connectivity !== 'online') {
                    if (networkWaitWindow.recordAndIsExpired(connectivity, failureAtMs, recovery)) {
                        await notify(input.observer, event('exhausted', failure.error, 'window_expired'));
                        return request.settleWith(await request.guardThrow(options?.signal, () => observeTerminalFailure(failure, settlement)), options?.signal);
                    }
                    // Time spent offline does not count against the charged window or lease retry timer.
                    budget?.stop();
                    retryDeadlineAt = undefined;
                    retryStartedAtMs = undefined;
                    effectiveMaxRetries = policy.maxRetries;
                    offlinePolls += 1;
                    await discardAttempt(failure);
                    if (options?.signal?.aborted)
                        throw abortError(options.signal);
                    const offlineDelayMs = retryDelayMs(undefined, offlinePolls, offlinePollPolicy(policy), random);
                    await notify(input.observer, {
                        ...event('waiting', failure.error),
                        retryAttempt: 0,
                        requestAttempt: requestAttempt + 1,
                        delayMs: offlineDelayMs,
                        nextRetryAtMs: nowMs() + offlineDelayMs,
                        waitingFor: 'network',
                    });
                    let resumed;
                    try {
                        const sleptFromMs = nowMs();
                        resumed =
                            (await sleepUntilResume(sleep, offlineDelayMs, options?.signal, recovery)) ||
                                overranSystemSleep(sleptFromMs, nowMs(), offlineDelayMs);
                    }
                    catch (error) {
                        await notify(input.observer, {
                            ...event('cancelled', failure.error),
                            retryAttempt: 0,
                            requestAttempt: requestAttempt + 1,
                        });
                        throw error;
                    }
                    if (resumed) {
                        // A wake gives the network a fresh window; time asleep is not waiting.
                        networkWaitWindow.reset();
                        offlinePolls = 0;
                    }
                    currentAdmissionDeadlineAt = freshAdmissionDeadlineAt();
                    requestAttempt += 1;
                    continue;
                }
                networkWaitWindow.clearCongested();
                offlinePolls = 0;
                // A wake since the window opened restarts it: time asleep is not time retrying.
                if (wake.take()) {
                    retryStartedAtMs = undefined;
                    retryDeadlineAt = undefined;
                    effectiveMaxRetries = policy.maxRetries;
                    currentAdmissionDeadlineAt = freshAdmissionDeadlineAt();
                }
                retryStartedAtMs ??= failureAtMs;
                wake.arm();
                if (budget && retryDeadlineAt === undefined) {
                    retryDeadlineAt = Math.min(hardDeadlineAt ?? Infinity, Date.now() + policy.maxRetryElapsedMs);
                    budget.arm(retryDeadlineAt);
                }
                const delayMs = Math.max(retryDelayMs(decision.retryAfterMs ?? failure.retryAfterMs, retriesUsed + 1, policy, random), failure.cooldownMs ?? 0);
                const expired = retryDeadlineAt !== undefined
                    ? Date.now() + delayMs >= retryDeadlineAt
                    : failureAtMs + delayMs - retryStartedAtMs > policy.maxRetryElapsedMs;
                const cannotRecover = decision.kind === 'recover' && (!lease?.recover || retryDeadlineAt === undefined);
                if (isAbortFailure(failure) ||
                    decision.kind === 'terminal' ||
                    cannotRecover ||
                    retriesUsed >= policy.maxRetries ||
                    expired) {
                    // An empty reply handed over as it came ends the call with that reply, not a failure.
                    const handedOver = owned?.kind === 'llm_empty_response';
                    if (handedOver) {
                        if (requestAttempt > 1)
                            await notify(input.observer, event('recovered'));
                    }
                    else if (preflight.kind === 'failure' || requestAttempt > 1) {
                        const cancelled = isAbortFailure(failure);
                        const exhaustedReason = cancelled
                            ? undefined
                            : decision.kind === 'terminal' || cannotRecover
                                ? 'non_retryable'
                                : retriesUsed >= policy.maxRetries
                                    ? 'max_retries'
                                    : 'window_expired';
                        await notify(input.observer, event(cancelled ? 'cancelled' : 'exhausted', failure.error, exhaustedReason));
                    }
                    return request.settleWith(await request.guardThrow(options?.signal, () => observeTerminalFailure(failure, settlement)), options?.signal);
                }
                // A failed attempt must release transport and credential resources before recovery.
                await discardAttempt(failure);
                if (options?.signal?.aborted)
                    throw abortError(options.signal);
                if (decision.kind === 'recover' && lease?.recover && retryDeadlineAt !== undefined) {
                    if (Date.now() >= retryDeadlineAt)
                        throw retryTimeout();
                    await lease.recover({ signal: lease.signal, deadlineAt: retryDeadlineAt });
                }
                if (options?.signal?.aborted)
                    throw abortError(options.signal);
                if (retryDeadlineAt !== undefined && Date.now() + delayMs >= retryDeadlineAt)
                    throw retryTimeout();
                state.retryTriggered = true;
                retriesUsed += 1;
                if (owned?.kind === 'llm_empty_response')
                    emptyRetries += 1;
                if (owned?.kind === 'llm_reply_loop')
                    loopRetries += 1;
                // Credential recovery has no transport retry reason; never inherit BYOK's network fallback.
                state.retryReason ??= decision.retryReason;
                const streamTimeoutMs = readLLMStreamFailureTimeoutMs(failure);
                const remainingWindowMs = retryDeadlineAt !== undefined
                    ? retryDeadlineAt - (Date.now() + delayMs)
                    : policy.maxRetryElapsedMs - (failureAtMs + delayMs - retryStartedAtMs);
                effectiveMaxRetries = resolveEffectiveMaxRetries(policy, retriesUsed, remainingWindowMs, streamTimeoutMs);
                await notify(input.observer, {
                    ...event('waiting', failure.error),
                    retryAttempt: retriesUsed,
                    requestAttempt: requestAttempt + 1,
                    delayMs,
                    nextRetryAtMs: nowMs() + delayMs,
                });
                try {
                    const sleptFromMs = nowMs();
                    await sleep(delayMs, options?.signal);
                    if (overranSystemSleep(sleptFromMs, nowMs(), delayMs))
                        wake.mark();
                }
                catch (error) {
                    await notify(input.observer, {
                        ...event('cancelled', failure.error),
                        retryAttempt: retriesUsed,
                        requestAttempt: requestAttempt + 1,
                    });
                    throw error;
                }
                requestAttempt += 1;
            }
            throw new Error('LLM retry loop ended without a provider result');
        }
        catch (error) {
            notifyCallSettled(settlement, error);
            await request.settleThrown(error, options?.signal);
            throw error;
        }
        finally {
            wake.dispose();
        }
    });
}
/** A lifecycle that admits every request unchanged and only records its attempts. */
function recordingLifecycle(recorder, scope) {
    return {
        admit: async () => ({ kind: 'send', tools: 'all' }),
        beforeAttempt: async () => undefined,
        ...(recorder.recordAttempts
            ? {
                recordAttempts: async ({ callId, attempts }) => {
                    await recorder.recordAttempts?.({ callId, scope, attempts });
                },
            }
            : {}),
        settle: async (settlement) => {
            try {
                await recorder.settle({ ...settlement, scope });
            }
            catch {
                // Counting only: a recorder failure never fails the request.
            }
        },
    };
}
/**
 * Admit one logical request through the host lifecycle. Without a lifecycle
 * every method is a pass-through, so hosts that do not account requests keep
 * the exact pre-lifecycle stream composition.
 */
async function admitRequest(lifecycle, callId, context) {
    if (!lifecycle) {
        return {
            context,
            observeAttempt: (observer) => observer,
            settleWith: (stream) => stream,
            settleThrown: async () => undefined,
            guardThrow: async (_signal, step) => step(),
        };
    }
    const admission = await lifecycle.admit({ callId });
    if (admission.kind === 'stop') {
        // Nothing was handed to the transport: settle so the reservation is
        // released. No call settles either, so call metrics see no LLM failure.
        const error = new LLMRequestStoppedError(admission.reason);
        await lifecycle.settle({ callId, outcome: 'abort', attempts: [] });
        throw error;
    }
    const attempts = [];
    const recordAttempts = lifecycle.recordAttempts?.bind(lifecycle);
    // The chain of attempt records issued so far; settlement waits for it.
    let recorded;
    let settled;
    const settle = (final, thrown, aborted) => {
        if (!settled) {
            const settlement = {
                callId,
                outcome: classifyCallOutcome(final, thrown, aborted).outcome,
                attempts: [...attempts],
            };
            settled = recorded
                ? recorded.then(() => lifecycle.settle(settlement))
                : lifecycle.settle(settlement);
        }
        return settled;
    };
    return {
        context: projectAdmittedContext(context, admission),
        observeAttempt: (observer) => (event) => {
            attempts.push(event);
            if (recordAttempts) {
                const input = { callId, attempts: [...attempts] };
                recorded = (recorded ?? Promise.resolve())
                    .then(() => recordAttempts(input))
                    .catch(() => {
                    // A record is a durability checkpoint, not a barrier: `settle`
                    // still carries every attempt, so the request goes on.
                });
            }
            observer?.(event);
        },
        settleWith: (stream, signal) => gateResult(stream, settle, signal, admission.tools === 'none' ? withoutToolIntents : undefined),
        settleThrown: (error, signal) => settle(undefined, error, signal?.aborted === true),
        guardThrow: async (signal, step) => {
            try {
                return step();
            }
            catch (error) {
                await settle(undefined, error, signal?.aborted === true);
                throw error;
            }
        },
    };
}
function projectAdmittedContext(context, admission) {
    if (admission.tools === 'all' && !admission.instruction)
        return context;
    return {
        ...context,
        ...(admission.tools === 'none' ? { tools: [] } : {}),
        ...(admission.instruction
            ? {
                systemPrompt: context.systemPrompt
                    ? `${context.systemPrompt}\n\n${admission.instruction}`
                    : admission.instruction,
            }
            : {}),
    };
}
/**
 * A request sent without tools may still come back with tool intents. They
 * are dropped before the agent loop sees the message, so nothing runs and no
 * proposal is made; the request is still settled with the provider's answer.
 */
function withoutToolIntents(final) {
    // 失败的消息原样返回：agent loop 不会执行它的工具调用；复制一份还会丢掉网关打回（content_error）
    // 按对象登记的结构化信息，runner 就认不出来了。
    if (final.stopReason === 'error')
        return final;
    if (!final.content.some((block) => block.type === 'toolCall'))
        return final;
    return {
        ...final,
        content: final.content.filter((block) => block.type !== 'toolCall'),
        stopReason: final.stopReason === 'toolUse' ? 'stop' : final.stopReason,
    };
}
function withoutToolIntentEvent(event) {
    if (event.type === 'toolcall_start' ||
        event.type === 'toolcall_delta' ||
        event.type === 'toolcall_end') {
        return undefined;
    }
    if (event.type !== 'done')
        return event;
    return {
        ...event,
        reason: event.reason === 'toolUse' ? 'stop' : event.reason,
        message: withoutToolIntents(event.message),
    };
}
/**
 * Hold the logical result until the host settled the request. Pi awaits
 * `result()` before it emits `message_end`, runs tools or sends the next
 * request, so every later step observes the settled ledger.
 */
function gateResult(source, settle, signal, project) {
    let gated;
    const result = () => {
        gated ??= Promise.resolve()
            .then(() => source.result())
            .then(async (final) => {
            await settle(final, undefined, signal?.aborted === true);
            return project ? project(final) : final;
        }, async (error) => {
            await settle(undefined, error, signal?.aborted === true);
            throw error;
        });
        return gated;
    };
    return {
        [Symbol.asyncIterator]() {
            const inner = source[Symbol.asyncIterator]();
            // A consumer that only iterates still waits for the settlement at the end.
            const iterator = {
                async next(...args) {
                    for (;;) {
                        let next;
                        try {
                            next = await inner.next(...args);
                        }
                        catch (error) {
                            await result().catch(() => undefined);
                            throw error;
                        }
                        if (next.done) {
                            await result().catch(() => undefined);
                            return next;
                        }
                        if (!project)
                            return next;
                        const event = withoutToolIntentEvent(next.value);
                        if (event)
                            return { done: false, value: event };
                    }
                },
            };
            if (inner.return)
                iterator.return = inner.return.bind(inner);
            if (inner.throw)
                iterator.throw = inner.throw.bind(inner);
            return iterator;
        },
        result,
    };
}
const NO_REPLY_GUARD = {
    policy: { ...DEFAULT_LLM_REPLY_GUARD_POLICY, emptyRetries: 0, loopGuard: false, loopRetries: 0 },
    emptyRetry: false,
    loopRetry: false,
};
async function preflightAttempt(inner, model, context, options, nowMs, callIdentity, retryAllErrors, requestAttempt, onRequestSettled, budget, guard = NO_REPLY_GUARD, failurePolicy = {}) {
    // Filled by the provider callbacks for as long as the attempt runs, so a
    // committed attempt still reports what it says after the commit boundary.
    const facts = {};
    const callerOnResponse = options?.onResponse;
    // A reply cut for looping must also stop the provider request (it would otherwise run to its
    // output limit): this attempt's own signal, linked to the caller's.
    const stopController = guard.policy.loopGuard ? new AbortController() : undefined;
    const callerOnProviderError = options?.onProviderError;
    const attemptOptions = {
        ...(options ?? {}),
        ...(stopController
            ? {
                signal: options?.signal
                    ? AbortSignal.any([options.signal, stopController.signal])
                    : stopController.signal,
            }
            : {}),
        maxRetries: 0,
        onProviderError: (error, responseModel) => {
            // Providers flatten exceptions to text in their error events. Keep the
            // typed cause for this attempt only; never put it into public events.
            facts.providerError = error;
            try {
                callerOnProviderError?.(error, responseModel);
            }
            catch {
                // Observability must not replace the original transport failure.
            }
        },
        onResponse: async (value, responseModel) => {
            facts.response = value;
            await callerOnResponse?.(value, responseModel);
        },
    };
    Object.defineProperty(attemptOptions, LLM_RETRY_CALL_IDENTITY, {
        value: callIdentity,
        // StreamFn composition uses object spread. Enumerable symbol keys survive
        // those wrappers while remaining invisible to JSON/provider payloads.
        enumerable: true,
    });
    let stream;
    try {
        stream = await inner(model, context, attemptOptions);
    }
    catch (thrown) {
        notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
        return failureResult({
            thrown,
            response: facts.response,
            buffered: [],
            nowMs,
            retryAllErrors,
            ...failurePolicy,
        });
    }
    let iterator;
    try {
        iterator = stream[Symbol.asyncIterator]();
    }
    catch (thrown) {
        notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
        return failureResult({
            thrown,
            response: facts.response,
            stream,
            buffered: [],
            nowMs,
            retryAllErrors,
            ...failurePolicy,
        });
    }
    const buffered = [];
    const loop = guard.policy.loopGuard ? new LLMReplyLoopGuard() : undefined;
    const hold = guard.policy.holdReasoning
        ? new ReasoningHold(guard.policy, guard.deadlineAt)
        : undefined;
    let lastPartial;
    const stopProvider = () => {
        if (stopController && !stopController.signal.aborted)
            stopController.abort(replyLoopStopReason());
        releaseIterator(iterator);
    };
    const cutFinal = (trip) => withLLMStreamFailure(detachedPartial(lastPartial, model), 'llm_reply_loop', llmReplyLoopMessage(trip), {
        channel: trip.channel ?? (trip.reasoning ? 'reasoning' : 'text'),
        window: trip.window,
        runOn: trip.runOn,
    });
    const commit = (pending) => {
        budget?.stop();
        return {
            kind: 'committed',
            stream: observeRequestSettlement(replayStream(stream, iterator, buffered, {
                ...(pending ? { pending } : {}),
                ...(loop
                    ? {
                        // After the commit boundary a loop is cut with an error; nothing is asked again.
                        guard: (event) => {
                            const partial = partialOf(event);
                            if (partial)
                                lastPartial = partial;
                            const trip = loop.feed(event);
                            return trip ? cutFinal(trip) : undefined;
                        },
                        stop: stopProvider,
                    }
                    : {}),
            }), requestAttempt, onRequestSettled, options?.signal),
            facts,
        };
    };
    const emptyFailure = (final) => ownedFailure({
        kind: 'llm_empty_response',
        final: withLLMStreamFailure(final, 'llm_empty_response', EMPTY_REPLY_MESSAGE),
        retry: true,
        // When nobody asks again, the empty reply goes on exactly as the provider sent it.
        handover: () => replayStream(stream, iterator, buffered),
        response: facts.response,
        stream,
        iterator,
        buffered,
    });
    for (;;) {
        let next;
        try {
            const pending = iterator.next();
            next = hold?.active ? await hold.race(pending) : await pending;
            // Reasoning held as long as it may be: what is held goes now, and the reply commits.
            if (next === HOLD_EXPIRED)
                return commit(pending);
        }
        catch (thrown) {
            notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
            return failureResult({
                thrown,
                response: facts.response,
                stream,
                iterator,
                buffered,
                nowMs,
                retryAllErrors,
                ...failurePolicy,
            });
        }
        if (next.done) {
            try {
                const final = await stream.result();
                notifyRequestSettled(onRequestSettled, requestAttempt, final, undefined, options?.signal);
                if (isFailureMessage(final)) {
                    return failureResult({
                        final,
                        providerError: facts.providerError,
                        response: facts.response,
                        stream,
                        iterator,
                        buffered,
                        nowMs,
                        retryAllErrors,
                        ...failurePolicy,
                    });
                }
                if (guard.emptyRetry && isEmptyReply(final))
                    return emptyFailure(final);
                return { kind: 'committed', stream: replayStream(stream, iterator, buffered), facts };
            }
            catch (thrown) {
                notifyRequestSettled(onRequestSettled, requestAttempt, undefined, thrown, options?.signal);
                return failureResult({
                    thrown,
                    response: facts.response,
                    stream,
                    iterator,
                    buffered,
                    nowMs,
                    retryAllErrors,
                    ...failurePolicy,
                });
            }
        }
        const event = next.value;
        buffered.push(event);
        const partial = partialOf(event);
        if (partial)
            lastPartial = partial;
        if (event.type === 'error') {
            notifyRequestSettled(onRequestSettled, requestAttempt, event.error, undefined, options?.signal);
            return failureResult({
                final: event.error,
                providerError: facts.providerError,
                response: facts.response,
                stream,
                iterator,
                buffered,
                nowMs,
                retryAllErrors,
                ...failurePolicy,
            });
        }
        const trip = loop?.feed(event);
        if (trip) {
            // Nothing of this reply was released yet: one whose held reasoning looped before it said
            // anything is asked again; any other loop ends the reply with its error.
            const final = cutFinal(trip);
            stopProvider();
            notifyRequestSettled(onRequestSettled, requestAttempt, final, undefined, options?.signal);
            const retry = guard.loopRetry && trip.reasoning && !loop.spoke;
            return ownedFailure({
                kind: 'llm_reply_loop',
                final,
                retry,
                handover: () => cutStream(buffered, final),
                response: facts.response,
                stream,
                iterator,
                buffered,
            });
        }
        if (event.type === 'done' && guard.emptyRetry && isEmptyReply(event.message)) {
            notifyRequestSettled(onRequestSettled, requestAttempt, event.message, undefined, options?.signal);
            return emptyFailure(event.message);
        }
        // A visible delta is the retry commit boundary for every provider. Once
        // callers can observe output, silently replacing the physical request
        // would either buffer the whole response or replay duplicate content.
        // BYOK keeps its broader pre-output retry classification, but a later
        // stream failure must stay on the already-committed attempt. Held
        // reasoning is not visible yet: it commits with the first text or tool
        // call, or once the hold reaches its bounds.
        if (commitsOutput(event, hold !== undefined) || (!retryAllErrors && event.type === 'done')) {
            return commit();
        }
        if (hold && commitsOutput(event)) {
            hold.note(event);
            if (hold.over(buffered.length))
                return commit();
        }
    }
}
/** A failure decided by this layer on a reply the provider sent (empty or looping). */
function ownedFailure(input) {
    const normalized = normalizeLLMError({
        ...(input.final.errorMessage ? { errorMessage: input.final.errorMessage } : {}),
    });
    const reason = input.kind === 'llm_empty_response' ? 'empty_response' : 'reply_loop';
    const failure = {
        normalized,
        error: publicRetryError(normalized, reason),
        stream: input.stream,
        iterator: input.iterator,
        buffered: input.buffered,
        final: input.final,
        ...(input.response ? { response: input.response } : {}),
        streamFailure: { kind: input.kind, retry: input.retry, handover: input.handover },
    };
    return input.retry
        ? // Shown as an interrupted connection being retried, as a dropped stream is.
            { kind: 'failure', failure: { ...failure, retryReason: 'network' } }
        : { kind: 'terminal', failure };
}
const HOLD_EXPIRED = Symbol('llm-reasoning-hold-expired');
/**
 * Reasoning held back before the first text or tool call. It ends at its time bound, its event or
 * character bound, or ahead of the call's own deadline, whichever comes first.
 */
class ReasoningHold {
    policy;
    deadlineAt;
    startedAt;
    chars = 0;
    constructor(policy, deadlineAt) {
        this.policy = policy;
        this.deadlineAt = deadlineAt;
    }
    get active() {
        return this.startedAt !== undefined;
    }
    note(event) {
        this.startedAt ??= Date.now();
        if (event.type === 'thinking_delta')
            this.chars += event.delta.length;
    }
    over(heldEvents) {
        return (heldEvents >= this.policy.holdReasoningMaxEvents ||
            this.chars >= this.policy.holdReasoningMaxChars ||
            Date.now() >= this.releaseAt());
    }
    async race(pending) {
        const wait = this.releaseAt() - Date.now();
        if (wait <= 0)
            return HOLD_EXPIRED;
        let timer;
        const expired = new Promise((resolve) => {
            timer = setTimeout(() => resolve(HOLD_EXPIRED), wait);
            timer.unref?.();
        });
        try {
            return await Promise.race([pending, expired]);
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    }
    releaseAt() {
        const held = (this.startedAt ?? Date.now()) + this.policy.holdReasoningMaxMs;
        return this.deadlineAt === undefined
            ? held
            : Math.min(held, this.deadlineAt - HOLD_DEADLINE_MARGIN_MS);
    }
}
function replyLoopStopReason() {
    const error = new Error('LLM reply stopped: stuck in a loop');
    error.name = 'AbortError';
    return error;
}
function partialOf(event) {
    if (event.type === 'done')
        return event.message;
    if (event.type === 'error')
        return event.error;
    return event.partial;
}
/** Detach from the provider's mutable partial so a late write cannot rewrite the cut message. */
function detachedPartial(partial, model) {
    if (partial) {
        return { ...partial, content: partial.content.map((block) => ({ ...block })) };
    }
    return {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'error',
        timestamp: Date.now(),
    };
}
/** What came of a reply before its loop was found, then its error. */
function cutStream(buffered, final) {
    return {
        async *[Symbol.asyncIterator]() {
            for (const event of buffered)
                yield event;
            yield { type: 'error', reason: 'error', error: final };
        },
        result: async () => final,
    };
}
/**
 * Forward one committed attempt in real time, pushing every frame to `push` as
 * it arrives. A visible delta is already in the consumer's hands, so nothing is
 * buffered: only the terminal frames are held back, and the caller releases
 * them once the attempt that produced them can no longer be resent.
 *
 * `suppressStart` drops the `start` frame of a resent attempt. pi's agent loop
 * pushes a partial into the transcript on every `start` it sees, so a second one
 * would leave the abandoned attempt in the message history.
 */
async function forwardCommittedAttempt(stream, suppressStart, push) {
    let partial;
    let spokeVisibleOutput = false;
    try {
        for await (const event of stream) {
            if (event.type === 'start') {
                partial = event.partial;
                if (suppressStart)
                    continue;
            }
            else if ('partial' in event) {
                partial = event.partial;
            }
            if (event.type === 'error') {
                return {
                    kind: 'error',
                    event,
                    message: event.error,
                    spokeVisibleOutput,
                    ...(partial ? { partial } : {}),
                };
            }
            if (event.type === 'done') {
                return { kind: 'done', event, message: event.message, spokeVisibleOutput };
            }
            if (commitsOutput(event, true))
                spokeVisibleOutput = true;
            push(event);
        }
    }
    catch (error) {
        return { kind: 'thrown', error, spokeVisibleOutput, ...(partial ? { partial } : {}) };
    }
    // No terminal frame: the attempt's own result decides, exactly as before.
    return { kind: 'ended' };
}
/** Release a failed attempt's transport before waiting for the next one. */
async function releaseAttempt(failure) {
    if (failure)
        await discardAttempt(failure);
    return undefined;
}
/**
 * Replay a pre-commit failure's own frames to the consumer. Call settlement is
 * left to the wrapper around the whole recovery stream, so this must not
 * observe it a second time.
 */
async function replayFailure(stream, suppressStart, push) {
    for await (const event of stream) {
        if (suppressStart && event.type === 'start')
            continue;
        push(event);
    }
}
/** Ask the host lease to classify a thinking-only failure before any visible output was rendered. */
async function classifyThinkingOnlyLeaseFailure(lease, drained, donePhysical, facts, ownedKind) {
    if (!lease?.classifyFailure || drained.kind === 'ended' || drained.spokeVisibleOutput) {
        return undefined;
    }
    if (ownedKind === 'reply_loop')
        return undefined;
    const final = drained.kind === 'error' ? drained.message : donePhysical;
    const decision = await lease.classifyFailure({
        ...(drained.kind === 'thrown' ? { thrown: drained.error } : {}),
        ...(final ? { final } : {}),
        ...(facts.response ? { response: facts.response } : {}),
    });
    if (ownedKind === 'empty_response') {
        return decision?.kind === 'retry' ? decision : undefined;
    }
    return decision;
}
/**
 * Own a committed attempt so a stream that breaks after the consumer already saw
 * output can be resent inside the same logical call.
 *
 * The resend continues the pre-commit loop's retry count, backoff, host
 * deadline, offline wait, cancellation, observer events, request lifecycle and
 * settlement — there is no second retry count. Events are forwarded as they
 * arrive; a stream-reset frame tells the consumer to close the abandoned
 * attempt before the resend, and the resent attempt's `start` frame is
 * suppressed so pi keeps a single assistant slot in the message history.
 *
 * The loop runs on its own instead of being pulled by the consumer: a
 * result-only consumer (checkpoint compaction, the title scope) never iterates,
 * and a pull-driven loop would leave `result()` pending forever.
 */
function recoveringStream(first, firstFacts, recovery) {
    const { input, policy, state, callId, model, nowMs, random, sleep, deadlineAt } = recovery;
    const networkRecovery = recovery.networkRecovery;
    const options = recovery.options;
    const signal = options?.signal;
    const queue = createAssistantMessageEventStream();
    const push = (event) => queue.push(event);
    // The logical result is decided by the recovery itself, not by the attempt
    // that happened to commit first: the wrapper around this stream reads
    // `result()` as soon as it is built, so it must be a promise this loop
    // settles when the delivered attempt ends.
    let resolveFinal;
    let rejectFinal;
    const finalResult = new Promise((resolve, reject) => {
        resolveFinal = resolve;
        rejectFinal = reject;
    });
    // An iterate-only consumer never attaches a handler to the logical result;
    // the rejection still reaches it through the iteration.
    void finalResult.catch(() => undefined);
    let pendingError;
    let requestAttempt = recovery.requestAttempt;
    let retriesUsed = recovery.retriesUsed;
    let emptyRetries = recovery.emptyRetries;
    let loopRetries = recovery.loopRetries;
    let effectiveMaxRetries = policy.maxRetries;
    let retryStartedAtMs;
    const wake = createSystemWakeLatch(networkRecovery);
    const networkWaitWindow = createNetworkWaitWindow();
    let offlinePolls = 0;
    const event = (status, error, exhaustedReason) => ({
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId,
        scope: input.scope,
        status,
        retryAttempt: retriesUsed,
        maxRetries: effectiveMaxRetries,
        requestAttempt,
        ...(exhaustedReason ? { exhaustedReason } : {}),
        ...(error ? { error } : {}),
    });
    const beforeRequest = options?.[LLM_RETRY_BEFORE_REQUEST];
    const run = async () => {
        let stream = first;
        let facts = firstFacts;
        let suppressStart = false;
        let everSpokeVisibleOutput = false;
        for (;;) {
            const drained = await forwardCommittedAttempt(stream, suppressStart, push);
            if (drained.kind !== 'ended' && drained.spokeVisibleOutput) {
                everSpokeVisibleOutput = true;
            }
            let donePhysical;
            if (drained.kind === 'done') {
                // The attempt's own result is the authority on what the provider
                // produced: a provider that fails while finalising must never be
                // reported as a success, or the agent loop would run the tools of a
                // message that does not exist.
                try {
                    donePhysical = await stream.result();
                }
                catch (error) {
                    rejectFinal(error);
                    throw error;
                }
            }
            if (drained.kind === 'ended') {
                void stream.result().then(resolveFinal, rejectFinal);
                return;
            }
            // The attempt's known usage must be on the ledger before the next
            // physical request. Best effort: a broken attempt may never settle.
            if (drained.kind === 'error')
                await stream.result().catch(() => undefined);
            const interruption = streamInterruptionFailure(drained, facts, nowMs(), {
                ...(donePhysical ? { physical: donePhysical } : {}),
                canRetryEmpty: emptyRetries < recovery.replyGuard.emptyRetries && retriesUsed < policy.maxRetries,
                canRetryLoop: loopRetries < recovery.replyGuard.loopRetries && retriesUsed < policy.maxRetries,
            });
            if (!interruption || signalAborted(signal)) {
                if (drained.kind === 'done') {
                    resolveFinal(donePhysical ?? drained.message);
                    push(drained.event);
                    return;
                }
                // Fail closed exactly as before: this attempt's own terminal frame.
                if (drained.kind === 'thrown')
                    throw drained.error;
                resolveFinal(drained.message);
                push(drained.event);
                return;
            }
            const hostVerdict = everSpokeVisibleOutput
                ? undefined
                : await classifyThinkingOnlyLeaseFailure(recovery.lease, drained, donePhysical, facts, interruption.kind);
            if (hostVerdict?.kind === 'terminal' ||
                (hostVerdict?.kind === 'recover' && !recovery.lease?.recover)) {
                state.terminalErrorKind = hostVerdict.errorKind;
                if (drained.kind === 'done') {
                    resolveFinal(donePhysical ?? drained.message);
                    push(drained.event);
                    return;
                }
                if (drained.kind === 'thrown')
                    throw drained.error;
                resolveFinal(drained.message);
                push(drained.event);
                return;
            }
            if (interruption.kind === 'empty_response')
                emptyRetries += 1;
            if (interruption.kind === 'reply_loop')
                loopRetries += 1;
            const partial = interruption.partial;
            const interruptedMessage = interruption.interruptedMessage;
            const awaitReset = options?.[LLM_AWAIT_PARTIAL_STREAM_RESET] === true;
            let reset = false;
            let resetSettled;
            const ensureReset = () => {
                if (reset)
                    return;
                reset = true;
                // The consumer must close what it already rendered before the resend.
                if (!awaitReset) {
                    push(partialStreamResetEvent(partial, model));
                    return;
                }
                let settle;
                resetSettled = new Promise((resolve) => {
                    settle = resolve;
                });
                push(partialStreamResetEvent(partial, model, settle));
            };
            /** End the call when no further attempt is made, with the failure that ended it. */
            const giveUp = async (status, error, last, exhaustedReason) => {
                if (interruption.handoverMessage && status === 'exhausted' && !last) {
                    if (requestAttempt > 1)
                        await notify(input.observer, event('recovered'));
                    resolveFinal(interruption.handoverMessage);
                    push({ type: 'done', reason: 'stop', message: interruption.handoverMessage });
                    return;
                }
                await notify(input.observer, event(status, error, status === 'exhausted' ? exhaustedReason : undefined));
                if (last) {
                    const delivered = terminalFailure(last);
                    void delivered.result().then(resolveFinal, rejectFinal);
                    await replayFailure(delivered, suppressStart, push);
                    return;
                }
                if (!reset) {
                    if (drained.kind === 'thrown')
                        throw drained.error;
                    resolveFinal(drained.kind === 'done' ? (donePhysical ?? drained.message) : drained.message);
                    push(drained.event);
                    return;
                }
                const ended = endedAfterReset(partial, model, status === 'cancelled' ? 'aborted' : 'error', status === 'cancelled' ? PUBLIC_ERROR_MESSAGES.abort : interruptedMessage);
                resolveFinal(ended);
                push({ type: 'error', reason: status === 'cancelled' ? 'aborted' : 'error', error: ended });
            };
            let error = hostVerdict && !interruption.kind
                ? publicRetryError(normalizeLLMError({ errorMessage: interruptedMessage }), hostVerdict.errorKind)
                : interruption.error;
            let retryAfterMs = hostVerdict?.retryAfterMs ?? interruption.retryAfterMs;
            let retryReason = hostVerdict?.retryReason ?? interruption.retryReason;
            let needsLeaseRecover = hostVerdict?.kind === 'recover';
            let last;
            for (;;) {
                const failureAtMs = nowMs();
                const postCommitConnectivity = networkRecovery
                    ? await checkDeviceConnectivity(networkRecovery, model.baseUrl, retryReason, signal, isByokProvider(model.provider) ? { byokProvider: true } : undefined)
                    : 'online';
                if (networkRecovery && postCommitConnectivity !== 'online') {
                    // An offline or transport-congested device is waited out instead of
                    // spending the retry budget, bounded by its respective window.
                    if (networkWaitWindow.recordAndIsExpired(postCommitConnectivity, failureAtMs, networkRecovery)) {
                        await giveUp('exhausted', error, last, 'window_expired');
                        return;
                    }
                    retryStartedAtMs = undefined;
                    effectiveMaxRetries = policy.maxRetries;
                    offlinePolls += 1;
                    last = await releaseAttempt(last);
                    ensureReset();
                    const offlineDelayMs = retryDelayMs(undefined, offlinePolls, offlinePollPolicy(policy), random);
                    await notify(input.observer, {
                        ...event('waiting', error),
                        retryAttempt: 0,
                        requestAttempt: requestAttempt + 1,
                        delayMs: offlineDelayMs,
                        nextRetryAtMs: nowMs() + offlineDelayMs,
                        waitingFor: 'network',
                    });
                    let resumed;
                    try {
                        const sleptFromMs = nowMs();
                        resumed =
                            (await sleepUntilResume(sleep, offlineDelayMs, signal, networkRecovery)) ||
                                overranSystemSleep(sleptFromMs, nowMs(), offlineDelayMs);
                    }
                    catch {
                        await giveUp('cancelled', error, undefined);
                        return;
                    }
                    if (resumed) {
                        networkWaitWindow.reset();
                        offlinePolls = 0;
                    }
                }
                else {
                    networkWaitWindow.clearCongested();
                    offlinePolls = 0;
                    if (wake.take()) {
                        retryStartedAtMs = undefined;
                        effectiveMaxRetries = policy.maxRetries;
                    }
                    retryStartedAtMs ??= failureAtMs;
                    wake.arm();
                    const delayMs = Math.max(retryDelayMs(retryAfterMs, retriesUsed + 1, policy, random), last?.cooldownMs ?? 0);
                    const expired = deadlineAt !== undefined
                        ? Date.now() + delayMs >= deadlineAt
                        : failureAtMs + delayMs - retryStartedAtMs > policy.maxRetryElapsedMs;
                    if (retriesUsed >= policy.maxRetries || expired) {
                        await giveUp('exhausted', error, last, retriesUsed >= policy.maxRetries ? 'max_retries' : 'window_expired');
                        return;
                    }
                    const initialFailure = drained.kind === 'thrown'
                        ? { thrown: drained.error }
                        : { final: donePhysical ?? drained.message };
                    const streamTimeoutMs = readLLMStreamFailureTimeoutMs(last ?? initialFailure);
                    last = await releaseAttempt(last);
                    if (needsLeaseRecover && recovery.lease?.recover) {
                        needsLeaseRecover = false;
                        const recoverDeadline = Math.min(deadlineAt ?? Infinity, Date.now() + policy.maxRetryElapsedMs);
                        await recovery.lease.recover({
                            signal: recovery.lease.signal,
                            deadlineAt: recoverDeadline,
                        });
                        if (signalAborted(signal)) {
                            await giveUp('cancelled', error, undefined);
                            return;
                        }
                    }
                    state.retryTriggered = true;
                    retriesUsed += 1;
                    state.retryReason ??= retryReason;
                    const remainingWindowMs = deadlineAt !== undefined
                        ? deadlineAt - (Date.now() + delayMs)
                        : policy.maxRetryElapsedMs - (failureAtMs + delayMs - retryStartedAtMs);
                    effectiveMaxRetries = resolveEffectiveMaxRetries(policy, retriesUsed, remainingWindowMs, streamTimeoutMs);
                    ensureReset();
                    await notify(input.observer, {
                        ...event('waiting', error),
                        requestAttempt: requestAttempt + 1,
                        delayMs,
                        nextRetryAtMs: nowMs() + delayMs,
                    });
                    try {
                        const sleptFromMs = nowMs();
                        await sleep(delayMs, signal);
                        if (overranSystemSleep(sleptFromMs, nowMs(), delayMs))
                            wake.mark();
                    }
                    catch {
                        await giveUp('cancelled', error, undefined);
                        return;
                    }
                }
                // From here on every attempt resends a message the consumer already saw
                // a `start` for, including a retry that ends before producing output.
                suppressStart = true;
                if (resetSettled) {
                    await waitResetOrAbort(resetSettled, signal);
                    resetSettled = undefined;
                }
                if (signalAborted(signal)) {
                    await giveUp('cancelled', error, undefined);
                    return;
                }
                requestAttempt += 1;
                beforeRequest?.(requestAttempt);
                await recovery.lifecycle?.beforeAttempt({ callId, requestAttempt });
                // Admission can yield while the user stops the turn: nothing is sent then.
                if (signalAborted(signal)) {
                    await giveUp('cancelled', error, undefined);
                    return;
                }
                state.requestAttempts = requestAttempt;
                state.providerError = undefined;
                const next = await preflightAttempt(recovery.inner, model, recovery.context, captureProviderError(options, state), nowMs, recovery.callIdentity, 
                // A resend never inherits the BYOK retry-everything path: a
                // deterministic rejection or an unknown upstream error on the resent
                // attempt ends the call instead of spending the rest of the budget.
                false, requestAttempt, recovery.request.observeAttempt(requestSettledObserver(options)), undefined, {
                    policy: recovery.replyGuard,
                    emptyRetry: false,
                    loopRetry: false,
                    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
                }, { recoverStreamInterruptions: true, vetoDeterministicRejections: true });
                if (next.kind === 'committed') {
                    input.networkRecovery?.markReachable(model.baseUrl);
                    // Healthy streaming after recovery is forward progress, not retry wait; keep retriesUsed capped.
                    retryStartedAtMs = undefined;
                    wake.take();
                    await notify(input.observer, event('recovered'));
                    effectiveMaxRetries = policy.maxRetries;
                    stream = next.stream;
                    facts = next.facts;
                    break;
                }
                const nextOwned = next.failure.streamFailure;
                // Once visible output was already shown, keep retries on the same account (pool-lease
                // invariant); and never hand a reply this layer cut on its own (loop cut) to the host.
                const nextHostDecision = !everSpokeVisibleOutput &&
                    !(nextOwned && !nextOwned.retry) &&
                    !isAbortFailure(next.failure) &&
                    !signalAborted(signal)
                    ? await recovery.lease?.classifyFailure?.({
                        ...(next.failure.thrown !== undefined ? { thrown: next.failure.thrown } : {}),
                        ...(next.failure.final !== undefined ? { final: next.failure.final } : {}),
                        ...(next.failure.response !== undefined ? { response: next.failure.response } : {}),
                    })
                    : undefined;
                if (nextHostDecision) {
                    next.failure.error = publicRetryError(next.failure.normalized, nextHostDecision.errorKind);
                    state.terminalErrorKind = nextHostDecision.errorKind;
                }
                const nextCannotRecover = nextHostDecision?.kind === 'recover' && !recovery.lease?.recover;
                const nextTerminal = nextHostDecision
                    ? nextHostDecision.kind === 'terminal' || nextCannotRecover
                    : next.kind === 'terminal';
                if (nextTerminal || isAbortFailure(next.failure) || signalAborted(signal)) {
                    const cancelled = signalAborted(signal) || isAbortFailure(next.failure);
                    await giveUp(cancelled ? 'cancelled' : 'exhausted', next.failure.error, next.failure, 'non_retryable');
                    return;
                }
                last = next.failure;
                error = next.failure.error;
                retryAfterMs =
                    nextHostDecision?.retryAfterMs ??
                        (next.kind === 'failure' ? next.failure.retryAfterMs : undefined);
                retryReason =
                    nextHostDecision?.retryReason ??
                        (next.kind === 'failure' ? next.failure.retryReason : next.failure.error.reason);
                needsLeaseRecover = nextHostDecision?.kind === 'recover';
            }
        }
    };
    void run()
        .finally(() => wake.dispose())
        .then(() => queue.end(), (error) => {
        pendingError = { error };
        rejectFinal(error);
        queue.end();
    });
    return {
        [Symbol.asyncIterator]() {
            const inner = queue[Symbol.asyncIterator]();
            const iterator = {
                async next(...args) {
                    const next = await inner.next(...args);
                    if (next.done && pendingError)
                        throw pendingError.error;
                    return next;
                },
            };
            if (inner.return)
                iterator.return = inner.return.bind(inner);
            if (inner.throw)
                iterator.throw = inner.throw.bind(inner);
            return iterator;
        },
        result: () => finalResult,
    };
}
function requestSettledObserver(options) {
    return options?.[LLM_RETRY_REQUEST_SETTLED_OBSERVER];
}
function notifyRequestSettled(observer, requestAttempt, final, thrown, signal) {
    if (!observer)
        return;
    const providerUsage = readProviderUsage(final);
    try {
        observer({
            requestAttempt,
            outcome: classifyCallOutcome(final, thrown, signal?.aborted === true).outcome,
            ...(providerUsage.usage ? { usage: providerUsage.usage } : {}),
            ...(providerUsage.reportedUsage ? { reportedUsage: providerUsage.reportedUsage } : {}),
            usageComplete: providerUsage.complete,
            ...(final && typeof final.api === 'string' && typeof final.provider === 'string'
                ? { route: { api: final.api, provider: final.provider } }
                : {}),
        });
    }
    catch {
        // Physical-call observability must never change provider-call behavior.
    }
}
function observeRequestSettlement(source, requestAttempt, observer, signal) {
    if (!observer)
        return source;
    let settled = false;
    const settle = (final, error) => {
        if (settled)
            return;
        settled = true;
        notifyRequestSettled(observer, requestAttempt, final, error, signal);
    };
    const result = settleResult(source, settle);
    observe(result);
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
function failureResult(input) {
    // A 2xx response status only says the stream opened; a gateway that reports
    // the rejection inside the stream (an SSE `error` event after HTTP 200) has
    // no HTTP status for it. Classify such a failure by its own payload, so a
    // wrapped size rejection is not vetoed as "status 200" and resent.
    const responseStatus = input.response?.status;
    const failureStatus = responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300)
        ? responseStatus
        : undefined;
    const normalized = normalizeLLMError({
        ...(input.thrown !== undefined
            ? { raw: input.thrown }
            : input.providerError !== undefined
                ? { raw: { message: input.final?.errorMessage, cause: input.providerError } }
                : {}),
        ...(input.final?.stopReason ? { finishReason: input.final.stopReason } : {}),
        ...(input.final?.errorMessage ? { errorMessage: input.final.errorMessage } : {}),
        ...(failureStatus !== undefined ? { statusCode: failureStatus } : {}),
        explicitAbort: input.final?.stopReason === 'aborted',
    });
    // BYOK retries every pre-output failure because custom gateways report errors
    // inconsistently, but some failures are deterministic: a model safety refusal,
    // or a request the provider rejects as invalid (too many images, or an HTTP
    // 400 `invalid_request_error`). Retrying those only re-sends the same request,
    // repeats (and may re-bill) the rejection and delays the actionable error by
    // the whole backoff window. The deterministic check excludes anything that
    // also looks transient (timeout, network, 408/429/5xx). A context overflow,
    // by tokens or by request bytes, is left to context management as in Pi.
    // 网关 content_error 是确定的审核结论，重发同一请求只会重复结论、重复计费；
    // 要不要带引导词重发由 runner 按 action 决定，这里一律不重试（BYOK 也一样）。
    const contentReviewed = parseContentReviewError(input.final) !== undefined ||
        parseContentReviewError(input.thrown) !== undefined;
    // Retrying everything changes only whether to retry: the reason stays the
    // error's own classification (429 is rate_limited, 529 overloaded, a 5xx
    // server_error), so metrics and the public error do not read every BYOK
    // failure as a network one.
    const shouldRetryHeader = parseShouldRetryHeader(input.response?.headers, [
        input.providerError,
        input.thrown,
    ]);
    const decision = decideAttemptRetry({
        normalized,
        contentReviewed,
        shouldRetryHeader,
        retryAllErrors: input.retryAllErrors === true,
        recoverStreamInterruptions: input.recoverStreamInterruptions === true,
        vetoDeterministicRejections: input.vetoDeterministicRejections === true,
        isOverflow: Boolean(input.final && isContextOverflow(input.final)),
    });
    if (!decision.retryable) {
        return {
            kind: 'terminal',
            failure: {
                normalized,
                error: publicRetryError(normalized, decision.reason),
                stream: input.stream,
                iterator: input.iterator,
                buffered: input.buffered,
                thrown: input.thrown,
                final: input.final,
                response: input.response,
            },
        };
    }
    return {
        kind: 'failure',
        failure: {
            normalized,
            error: publicRetryError(normalized, decision.reason),
            retryReason: decision.reason,
            stream: input.stream,
            iterator: input.iterator,
            buffered: input.buffered,
            thrown: input.thrown,
            final: input.final,
            response: input.response,
            retryAfterMs: failureRetryAfterMs(input.response?.headers, [input.providerError, input.thrown], input.nowMs(), {
                rateLimited: decision.reason === 'rate_limited' || decision.reason === 'tpm_rate_limited',
                messages: [input.final?.errorMessage, normalized.sanitizedMessage],
            }),
            ...refusalWaitFields(input.final?.errorMessage, normalized.sanitizedMessage, input.thrown),
        },
    };
}
//# sourceMappingURL=llm-retry.js.map