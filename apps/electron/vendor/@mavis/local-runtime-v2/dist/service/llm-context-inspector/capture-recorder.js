import { AsyncLocalStorage } from 'node:async_hooks';
import { createProviderResponseAssembler, } from './provider-response-reassembler.js';
const CAPTURED_SCOPE = 'agent';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_READ_BYTES = 64 * 1024 * 1024;
const ACTIVE_LOGICAL_CALL = new AsyncLocalStorage();
export function wrapResolvedFetchForCapture(baseFetch) {
    return async (input, init) => {
        const active = ACTIVE_LOGICAL_CALL.getStore();
        if (active) {
            active.response = createProviderResponseAssembler(active.apiId, MAX_PAYLOAD_BYTES);
            active.acceptRequest(readRequestPayload(init?.body));
        }
        return baseFetch(input, init);
    };
}
/**
 * Captures one logical Call with the request of its final attempt. A Call that
 * failed is kept too (marked `outcome: 'error'`) so the rejected request body
 * can be inspected; earlier retried attempts are never kept.
 */
export function createLlmCaptureRecorder(options) {
    let candidate;
    const persistedCallIds = new Set();
    const pending = new Set();
    const toolOwners = new Map();
    let agentEventSource;
    let unsubscribeAgent;
    return {
        wrapLogicalStreamFn(inner, settings) {
            if (settings.scope !== CAPTURED_SCOPE)
                return inner;
            return (async (model, context, streamOptions) => {
                await safePrepare(options.prepare);
                const capture = safeCaptureState(options.captureState);
                if (!capture.enabled)
                    return inner(model, context, streamOptions);
                ensureToolEventSubscription();
                const startedAtMs = options.nowMs();
                const apiId = String(model.api);
                const active = {
                    startedAtMs,
                    captureEpoch: capture.epoch,
                    apiId,
                    response: createProviderResponseAssembler(apiId, MAX_PAYLOAD_BYTES),
                    acceptRequest(request) {
                        active.attemptStartedAtMs = options.nowMs();
                        active.firstEventAtMs = undefined;
                        candidate = {
                            startedAtMs,
                            captureEpoch: capture.epoch,
                            apiId,
                            request,
                            active,
                        };
                    },
                };
                candidate = {
                    startedAtMs,
                    captureEpoch: capture.epoch,
                    apiId,
                    request: { state: 'CAPTURE_FAILED' },
                    active,
                };
                const callerObserver = streamOptions?.onProviderStreamEvent;
                const observedOptions = {
                    ...(streamOptions ?? {}),
                    onProviderStreamEvent: (event, eventModel) => {
                        if (active.firstEventAtMs === undefined)
                            active.firstEventAtMs = options.nowMs();
                        active.response.observe(event);
                        callProviderEventObserver(callerObserver, event, eventModel);
                    },
                };
                const source = await ACTIVE_LOGICAL_CALL.run(active, () => inner(model, context, observedOptions));
                return withActiveContext(source, active);
            });
        },
        wrapFetch(baseFetch) {
            return wrapResolvedFetchForCapture(baseFetch);
        },
        observeCallSettled(event) {
            const settled = candidate;
            candidate = undefined;
            if (!shouldPersist(event, settled))
                return;
            persistedCallIds.add(event.callId);
            const failed = event.final.outcome === 'error';
            const expectedTools = failed ? [] : (event.expectedTools ?? []);
            bindExpectedTools(toolOwners, event.callId, expectedTools);
            const persist = persistSettledCallIgnoringFailure(options.sink, {
                sessionId: options.sessionId,
                turnId: options.turnId,
                callId: event.callId,
                providerId: event.provider,
                modelId: event.model,
                apiId: settled.apiId,
                startedAtMs: settled.startedAtMs,
                durationMs: Math.max(0, options.nowMs() - settled.startedAtMs),
                attemptCount: Math.max(1, event.requestAttempts),
                ...attemptTiming(settled.active),
                request: settled.request,
                response: settled.active.response.snapshot(),
                ...(event.usage ? { usage: event.usage } : {}),
                expectedTools,
                captureEpoch: settled.captureEpoch,
                ...(failed ? { outcome: 'error' } : {}),
            });
            pending.add(persist);
        },
        observeAgentEvents(source) {
            agentEventSource = source;
        },
        async drain() {
            unsubscribeAgent?.();
            unsubscribeAgent = undefined;
            await Promise.all([...pending]);
        },
    };
    function shouldPersist(event, settled) {
        if (event.scope !== CAPTURED_SCOPE || event.final.outcome === 'abort')
            return false;
        if (!settled || persistedCallIds.has(event.callId))
            return false;
        const current = safeCaptureState(options.captureState);
        return current.enabled && current.epoch === settled.captureEpoch;
    }
    function observeToolEvent(event) {
        if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end')
            return;
        if (event.type === 'tool_execution_start')
            bindChildTool(event);
        const owner = toolOwners.get(event.toolCallId);
        if (!owner || owner.toolName !== event.toolName)
            return;
        const observedAtMs = options.nowMs();
        if (event.type === 'tool_execution_end')
            toolOwners.delete(event.toolCallId);
        const persist = event.type === 'tool_execution_start'
            ? persistIgnoringFailure(() => options.sink.recordToolStarted({
                sessionId: options.sessionId,
                callId: owner.callId,
                toolCallId: event.toolCallId,
                startedAtMs: observedAtMs,
                ...(owner.parentToolCallId
                    ? { child: { parentToolCallId: owner.parentToolCallId, toolName: owner.toolName } }
                    : {}),
            }))
            : persistIgnoringFailure(() => options.sink.recordToolCompleted({
                sessionId: options.sessionId,
                callId: owner.callId,
                toolCallId: event.toolCallId,
                endedAtMs: observedAtMs,
                isError: event.isError,
            }));
        pending.add(persist);
    }
    /**
     * A PTC child has a host-assigned ID that no Response declares. It belongs to
     * the Call that owns its parent while that parent is still running; a child
     * of an unknown parent stays unobserved like any other orphan event.
     */
    function bindChildTool(event) {
        const parentToolCallId = event.parentToolCallId;
        if (!parentToolCallId || toolOwners.has(event.toolCallId))
            return;
        const parent = toolOwners.get(parentToolCallId);
        if (!parent || parent.parentToolCallId)
            return;
        toolOwners.set(event.toolCallId, {
            callId: parent.callId,
            toolName: event.toolName,
            parentToolCallId,
        });
    }
    function ensureToolEventSubscription() {
        if (unsubscribeAgent || !agentEventSource)
            return;
        try {
            unsubscribeAgent = agentEventSource.subscribe(observeToolEvent);
        }
        catch {
            // Capture observation is best-effort and cannot change provider behavior.
        }
    }
}
function attemptTiming(active) {
    return {
        ...(active.attemptStartedAtMs === undefined
            ? {}
            : { attemptStartedAtMs: active.attemptStartedAtMs }),
        ...(active.firstEventAtMs === undefined ? {} : { firstEventAtMs: active.firstEventAtMs }),
    };
}
function withActiveContext(source, active) {
    return {
        [Symbol.asyncIterator]() {
            const iterator = ACTIVE_LOGICAL_CALL.run(active, () => source[Symbol.asyncIterator]());
            const wrapped = {
                next: (...args) => ACTIVE_LOGICAL_CALL.run(active, () => iterator.next(...args)),
            };
            const returnFromIterator = iterator.return?.bind(iterator);
            if (returnFromIterator) {
                wrapped.return = (...args) => ACTIVE_LOGICAL_CALL.run(active, () => returnFromIterator(...args));
            }
            const throwIntoIterator = iterator.throw?.bind(iterator);
            if (throwIntoIterator) {
                wrapped.throw = (...args) => ACTIVE_LOGICAL_CALL.run(active, () => throwIntoIterator(...args));
            }
            return wrapped;
        },
        result: () => ACTIVE_LOGICAL_CALL.run(active, () => source.result()),
    };
}
async function persistSettledCallIgnoringFailure(sink, record) {
    try {
        await sink.persistSettledCall(record);
    }
    catch {
        // Capture persistence is best-effort and cannot change Call settlement.
    }
}
async function persistIgnoringFailure(operation) {
    try {
        await operation();
    }
    catch {
        // Tool timing is best-effort and cannot change Agent behavior.
    }
}
function bindExpectedTools(owners, callId, tools) {
    owners.clear();
    for (const tool of tools) {
        if (owners.has(tool.toolCallId)) {
            owners.set(tool.toolCallId, null);
            continue;
        }
        owners.set(tool.toolCallId, { callId, toolName: tool.toolName });
    }
}
function readRequestPayload(body) {
    if (typeof body !== 'string')
        return { state: 'CAPTURE_FAILED' };
    const byteLength = byteLengthOf(body);
    if (byteLength > MAX_REQUEST_READ_BYTES || byteLength > MAX_PAYLOAD_BYTES) {
        return { state: 'OMITTED_TOO_LARGE', byteLength };
    }
    return { state: 'AVAILABLE', json: body, byteLength };
}
function byteLengthOf(value) {
    try {
        return Buffer.byteLength(value, 'utf8');
    }
    catch {
        return value.length;
    }
}
async function safePrepare(prepare) {
    try {
        await prepare?.();
    }
    catch {
        // Capture must never block or fail the provider call.
    }
}
function safeCaptureState(read) {
    try {
        const state = read();
        return {
            enabled: state.enabled === true,
            epoch: Number.isFinite(state.epoch) ? state.epoch : Number.NaN,
        };
    }
    catch {
        return { enabled: false, epoch: Number.NaN };
    }
}
function callProviderEventObserver(observer, event, model) {
    try {
        observer?.(event, model);
    }
    catch {
        // Capture and caller observation are isolated from provider behavior.
    }
}
//# sourceMappingURL=capture-recorder.js.map