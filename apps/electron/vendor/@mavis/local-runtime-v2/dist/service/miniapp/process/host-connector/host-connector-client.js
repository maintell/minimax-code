import { format } from 'node:util';
import { MiniAppAgentError, } from '../../agent/contracts.js';
import { MINIAPP_TOOL_ERROR_MESSAGES, } from '../../contracts.js';
import { bindMiniAppIpcChannel, encodeMiniAppIpcMessage, sendMiniAppIpcMessage, } from '../node-runtime/ipc-transport.js';
import { createMiniAppDeprecationReporter, } from './host-connector-deprecation.js';
import { agentClientError, decodeAgentResult, decodeAgentWireError, encodeAgentAnswerParams, encodeAgentCreateParams, encodeAgentObserveParams, encodeAgentReplyParams, encodeAgentRunParams, encodeAgentSessionRunParams, } from './agent/agent-codec.js';
import { decodeAgentRunEvent } from './agent/agent-events.js';
import { decodeToolResult, encodeToolCallParams, encodeToolRequestParams, toolClientError, toolRequestOutcome, } from './host-connector-tool.js';
import { HostConnectorError, HostConnectorProtocolError, isSafeHostConnectorDiagnosticConstraint, isSafeHostConnectorDiagnosticPath, } from './host-connector-errors.js';
import { hasExactKeys, hasHostConnectorRequestCapacity, isAgentMethod, isAgentSessionReadMethod, isAgentStreamMethod, isBoundedIdentifier, isRecord, isRequestId, isToolMethod, REQUEST_MAX_BYTES, RESPONSE_MAX_BYTES, } from './host-connector-wire.js';
/** Child-side implementation injected into `start(context)`. */
export function createMiniAppHostConnectorRuntimeClient(options) {
    const pending = new Map();
    let nextRequestId = 1n;
    let closed = false;
    let writeTail = Promise.resolve();
    const detach = bindMiniAppIpcChannel(options.transport, {
        type: 'miniapp:connector',
        maxBytes: RESPONSE_MAX_BYTES,
        onMessage: handleResponse,
        onFatal: fatal,
    });
    function fatal(error) {
        if (closed)
            return;
        closed = true;
        const normalized = error instanceof Error ? error : new HostConnectorProtocolError('Host Connector failed');
        for (const [id, entry] of pending) {
            entry.abortCleanup?.();
            entry.reject(familyOf(entry.method).disconnected(entry, id));
        }
        pending.clear();
        detach();
        options.onFatal?.(normalized);
    }
    function handleResponse(value) {
        if (!isRecord(value) || value.v !== 1 || !isRequestId(value.id)) {
            throw new HostConnectorProtocolError('Host Connector response envelope is invalid');
        }
        const entry = pending.get(value.id);
        if (!entry)
            throw new HostConnectorProtocolError('Host Connector response id is unknown');
        if (value.receipt === 'admitted') {
            recordAdmissionReceipt(value, entry);
            return;
        }
        if (value.receipt === 'waiting') {
            recordWaitingReceipt(value, entry);
            return;
        }
        if ('event' in value) {
            deliverAgentEvent(value, entry);
            return;
        }
        const outcome = decodeChildOutcome(entry, value);
        settle(value.id, entry, outcome.error, outcome.result);
    }
    function settle(id, entry, error, result) {
        pending.delete(id);
        entry.abortCleanup?.();
        if (error)
            entry.reject(error);
        else
            entry.resolve(result);
    }
    function send(method, params, signal, events) {
        if (closed)
            return Promise.reject(familyOf(method).unavailable(false));
        if (signal?.aborted)
            return Promise.reject(familyOf(method).cancelled());
        if (!hasHostConnectorRequestCapacity(method, pending.values())) {
            return Promise.reject(method === 'agent.observe'
                ? new MiniAppAgentError('BUSY', 'Mini App Agent is busy', true, 'observer_limit')
                : familyOf(method).unavailable(true));
        }
        const id = allocateRequestId();
        let frame;
        try {
            frame = encodeMiniAppIpcMessage('miniapp:connector', { v: 1, id, method, params }, REQUEST_MAX_BYTES);
        }
        catch {
            return Promise.reject(familyOf(method).invalidArguments(method));
        }
        return new Promise((resolve, reject) => {
            const entry = {
                method,
                resolve,
                reject,
                written: false,
                waiting: false,
                ...(events ? { events } : {}),
                ...(signal ? { signal } : {}),
            };
            pending.set(id, entry);
            const onAbort = () => {
                if (!entry.written) {
                    settle(id, entry, familyOf(method).cancelled());
                    return;
                }
                enqueueWrite(async () => {
                    if (pending.has(id)) {
                        await sendMiniAppIpcMessage(options.transport, encodeMiniAppIpcMessage('miniapp:connector', { v: 1, id, method: familyOf(method).cancelMethod }, REQUEST_MAX_BYTES));
                    }
                });
            };
            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
                entry.abortCleanup = () => signal.removeEventListener('abort', onAbort);
            }
            enqueueWrite(async () => {
                if (!pending.has(id))
                    return;
                await sendMiniAppIpcMessage(options.transport, frame, () => {
                    entry.written = true;
                });
                if (signal?.aborted)
                    onAbort();
            });
        });
    }
    function enqueueWrite(operation) {
        writeTail = runChildWrite(writeTail, operation, fatal);
    }
    function allocateRequestId() {
        if (nextRequestId > 18446744073709551615n) {
            throw new HostConnectorProtocolError('Host Connector request ids exhausted');
        }
        const value = nextRequestId.toString();
        nextRequestId += 1n;
        return value;
    }
    const client = Object.freeze({
        async list(callOptions) {
            return (await send('connector.list', {}, callOptions?.signal));
        },
        async call(toolRef, arguments_, callOptions) {
            if (!isBoundedIdentifier(toolRef) || !isRecord(arguments_)) {
                throw invalidArgumentsError();
            }
            return (await send('connector.call', { toolRef, arguments: arguments_ }, callOptions?.signal));
        },
    });
    const { agent, session } = createChildAgentClients(send, options.deprecation ?? createMiniAppDeprecationReporter(undefined));
    const tool = createToolClient(send);
    return {
        client,
        agent,
        session,
        tool,
        close() {
            fatal(new HostConnectorProtocolError('Host Connector client closed'));
        },
    };
}
/** Child-side `context.agent` and `context.session` over one connector channel's `send`. */
function createChildAgentClients(send, deprecation) {
    const deprecated = deprecation.once.bind(deprecation);
    async function sendAgentTurn(method, params, turnOptions) {
        const onEvent = typeof turnOptions?.onEvent === 'function' ? turnOptions.onEvent : undefined;
        // Without `observe` the Host runs the turn with no listener, so its approvals are denied.
        const wireParams = onEvent ? { ...params, observe: true } : params;
        return (await send(method, wireParams, turnOptions?.signal, onEvent ? { observed: false, onEvent } : undefined));
    }
    async function listAgents() {
        return (await send('agent.agents', {}));
    }
    const session = Object.freeze({
        async run(input, runOptions) {
            const params = encodeAgentSessionRunParams(input);
            const onEvent = typeof runOptions?.onEvent === 'function' ? runOptions.onEvent : undefined;
            return (await send('agent.sessionRun', onEvent ? { ...params, observe: true } : params, runOptions?.signal, onEvent ? { observed: 'session-run', onEvent } : undefined));
        },
        async list() {
            return (await send('agent.sessions', {}));
        },
        async get(sessionId) {
            if (!isBoundedIdentifier(sessionId))
                throw agentClientError('INVALID_ARGUMENTS');
            return (await send('agent.session', { sessionId }));
        },
        async observe(target, observeOptions) {
            const params = encodeAgentObserveParams(target, observeOptions);
            const { onEvent, signal } = observeOptions;
            return endObservation(send('agent.observe', params, signal, { observed: true, onEvent }), signal);
        },
    });
    const agent = Object.freeze({
        async run(input, runOptions) {
            return sendAgentTurn('agent.run', encodeAgentRunParams(input), runOptions);
        },
        async reply(input) {
            await send('agent.reply', encodeAgentReplyParams(input));
        },
        async answer(input, answerOptions) {
            return sendAgentTurn('agent.answer', encodeAgentAnswerParams(input), answerOptions);
        },
        async models() {
            return (await send('agent.models', {}));
        },
        list: listAgents,
        agents: deprecated('MINIAPP-DEP-001', listAgents),
        async create(input) {
            return (await send('agent.create', encodeAgentCreateParams(input)));
        },
        observe: deprecated('MINIAPP-DEP-004', session.observe),
        sessions: deprecated('MINIAPP-DEP-002', session.list),
        session: deprecated('MINIAPP-DEP-003', session.get),
    });
    return { agent, session };
}
/** A subscription the author cancelled ended normally, even if it never reached the Host. */
async function endObservation(sending, cancelled) {
    try {
        await sending;
    }
    catch (error) {
        if (cancelled?.aborted &&
            error instanceof MiniAppAgentError &&
            error.code === 'REQUEST_CANCELLED') {
            return;
        }
        throw error;
    }
}
function createToolClient(send) {
    return Object.freeze({
        async list(listOptions) {
            return (await send('tool.list', {}, listOptions?.signal));
        },
        async call(name, arguments_, callOptions) {
            const params = encodeToolCallParams(name, arguments_);
            return (await send('tool.call', params, callOptions?.signal));
        },
        async request(names, requestOptions) {
            const params = encodeToolRequestParams(names);
            return toolRequestOutcome(await send('tool.request', params, requestOptions?.signal));
        },
    });
}
async function runChildWrite(previous, operation, fatal) {
    try {
        await previous;
        await operation();
    }
    catch (error) {
        fatal(error);
    }
}
function decodeChildOutcome(entry, value) {
    const success = value.ok === true;
    const keys = success ? ['v', 'id', 'ok', 'result'] : ['v', 'id', 'ok', 'error'];
    if (!hasExactKeys(value, keys)) {
        throw new HostConnectorProtocolError('Host Connector response shape is invalid');
    }
    const family = familyOf(entry.method);
    if (success) {
        const result = family.decodeResult(entry.method, value.result);
        assertInvocationIdentity(entry, result);
        return { result };
    }
    const error = family.decodeError(value.error);
    assertInvocationIdentity(entry, error);
    return { error };
}
function deliverAgentEvent(value, entry) {
    if (!hasExactKeys(value, ['v', 'id', 'event'])) {
        throw new HostConnectorProtocolError('Host Connector notification shape is invalid');
    }
    if (!isAgentStreamMethod(entry.method))
        return;
    // Decoded before the handler runs: a malformed frame is a protocol error, a handler failure not.
    const deliver = agentEventDelivery(entry, value.event);
    if (entry.signal?.aborted)
        return;
    try {
        deliver?.();
    }
    catch (error) {
        // A Mini App callback failure must not tear down the shared connector channel or end the
        // run, but the author still needs to see it; child stderr is collected into runtime logs.
        reportAgentEventHandlerError(error);
    }
}
function agentEventDelivery(entry, event) {
    if (entry.method === 'agent.observe') {
        return observedEventDelivery(decodeAgentRunEvent(event, 'observed'), entry.events);
    }
    if (entry.method === 'agent.sessionRun') {
        return sessionRunEventDelivery(decodeAgentRunEvent(event, 'session-run'), entry.events);
    }
    return runEventDelivery(decodeAgentRunEvent(event), entry.events);
}
function runEventDelivery(event, events) {
    return event && events?.observed === false ? () => events.onEvent(event) : undefined;
}
function sessionRunEventDelivery(event, events) {
    return event && events?.observed === 'session-run' ? () => events.onEvent(event) : undefined;
}
function observedEventDelivery(event, events) {
    return event && events?.observed === true ? () => events.onEvent(event) : undefined;
}
function reportAgentEventHandlerError(error) {
    try {
        process.stderr.write(`${format('[miniapp] agent onEvent handler threw', error)}\n`);
    }
    catch {
        // Diagnostics are best-effort; a broken stderr must not fail the run either.
    }
}
function decodeConnectorResult(method, value) {
    if (!isRecord(value))
        throw new HostConnectorProtocolError('Host Connector result is invalid');
    if (method === 'connector.list') {
        if (!hasExactKeys(value, ['tools', 'partial']) ||
            !Array.isArray(value.tools) ||
            typeof value.partial !== 'boolean') {
            throw new HostConnectorProtocolError('Host Connector inventory is invalid');
        }
        return value;
    }
    if (!hasExactKeys(value, ['invocationId', 'value']) || !isBoundedIdentifier(value.invocationId)) {
        throw new HostConnectorProtocolError('Host Connector call result is invalid');
    }
    return value;
}
function decodeWireError(value) {
    if (!isWireErrorEnvelope(value)) {
        throw new HostConnectorProtocolError('Host Connector error is invalid');
    }
    const diagnostic = 'diagnostic' in value ? decodeWireDiagnostic(value.diagnostic) : undefined;
    if ((value.code === 'INVALID_ARGUMENTS' || diagnostic) && !isInvalidArgumentsWireError(value)) {
        throw new HostConnectorProtocolError('Host Connector error is invalid');
    }
    return new HostConnectorError(value.code, value.message, value.disposition, {
        retryable: value.retryable,
        ...(typeof value.invocationId === 'string' ? { invocationId: value.invocationId } : {}),
        ...(diagnostic ? { diagnostic } : {}),
    });
}
function isWireErrorEnvelope(value) {
    if (!isRecord(value))
        return false;
    return (hasExactKeys(value, [
        'code',
        'message',
        'disposition',
        'retryable',
        ...('invocationId' in value ? ['invocationId'] : []),
        ...('diagnostic' in value ? ['diagnostic'] : []),
    ]) &&
        typeof value.code === 'string' &&
        typeof value.message === 'string' &&
        isHostConnectorDisposition(value.disposition) &&
        typeof value.retryable === 'boolean' &&
        (!('invocationId' in value) || isBoundedIdentifier(value.invocationId)));
}
function isHostConnectorDisposition(value) {
    return ['not_dispatched', 'provider_reported', 'unknown_after_dispatch'].includes(String(value));
}
function isInvalidArgumentsWireError(value) {
    return (value.code === 'INVALID_ARGUMENTS' &&
        (value.message === 'Connector arguments are invalid' ||
            value.message === MINIAPP_TOOL_ERROR_MESSAGES.INVALID_ARGUMENTS) &&
        value.disposition === 'not_dispatched' &&
        !value.retryable);
}
function decodeWireDiagnostic(value) {
    if (!isRecord(value) ||
        !hasExactKeys(value, ['issues']) ||
        !Array.isArray(value.issues) ||
        value.issues.length === 0 ||
        value.issues.length > 4) {
        throw new HostConnectorProtocolError('Host Connector error diagnostic is invalid');
    }
    return { issues: value.issues.map(decodeWireDiagnosticIssue) };
}
function decodeWireDiagnosticIssue(value) {
    if (!isRecord(value) ||
        !hasExactKeys(value, ['path', 'constraint', ...('limit' in value ? ['limit'] : [])]) ||
        !isSafeHostConnectorDiagnosticPath(value.path) ||
        !isSafeHostConnectorDiagnosticConstraint(value.constraint) ||
        ('limit' in value && (typeof value.limit !== 'number' || !Number.isFinite(value.limit)))) {
        throw new HostConnectorProtocolError('Host Connector error diagnostic is invalid');
    }
    return {
        path: value.path,
        constraint: value.constraint,
        ...('limit' in value ? { limit: value.limit } : {}),
    };
}
function recordAdmissionReceipt(value, entry) {
    if (!familyOf(entry.method).receiptMethods.has(entry.method) ||
        entry.invocationId ||
        !hasExactKeys(value, ['v', 'id', 'receipt', 'invocationId']) ||
        !isBoundedIdentifier(value.invocationId)) {
        throw new HostConnectorProtocolError('Host Connector admission receipt is invalid');
    }
    entry.invocationId = value.invocationId;
}
/** At most one per request; afterwards the request no longer counts against its lane. */
function recordWaitingReceipt(value, entry) {
    if (entry.waiting || !hasExactKeys(value, ['v', 'id', 'receipt'])) {
        throw new HostConnectorProtocolError('Host Connector waiting receipt is invalid');
    }
    entry.waiting = true;
}
function assertInvocationIdentity(entry, value) {
    const family = familyOf(entry.method);
    if (!family.pinsInvocation || !family.receiptMethods.has(entry.method))
        return;
    let actual;
    if (value instanceof HostConnectorError)
        actual = value.invocationId;
    else if (isRecord(value) && typeof value.invocationId === 'string') {
        actual = value.invocationId;
    }
    if (entry.invocationId === actual)
        return;
    throw new HostConnectorProtocolError('Host Connector invocation identity is invalid');
}
const CONNECTOR_FAMILY = {
    cancelMethod: 'connector.cancel',
    receiptMethods: new Set(['connector.call']),
    pinsInvocation: true,
    decodeResult: decodeConnectorResult,
    decodeError: decodeWireError,
    unavailable: (retryable) => unavailableError(retryable),
    cancelled: cancelledError,
    invalidArguments: (method) => method === 'connector.call'
        ? invalidArgumentsError()
        : new HostConnectorProtocolError('Host Connector list request is invalid'),
    disconnected: (request, id) => request.method === 'connector.call' && request.written
        ? new HostConnectorError('CONNECTOR_OUTCOME_UNKNOWN', 'Host Connector transport ended after dispatch became possible', 'unknown_after_dispatch', { retryable: false, invocationId: request.invocationId ?? id })
        : unavailableError(true),
};
const AGENT_FAMILY = {
    cancelMethod: 'agent.cancel',
    receiptMethods: new Set(['agent.run', 'agent.answer', 'agent.sessionRun']),
    pinsInvocation: false,
    decodeResult: (method, value) => decodeAgentResult(method, value),
    decodeError: decodeAgentWireError,
    unavailable: (retryable) => agentClientError('AGENT_UNAVAILABLE', retryable),
    cancelled: () => agentClientError('REQUEST_CANCELLED'),
    invalidArguments: () => agentClientError('INVALID_ARGUMENTS'),
    // Reads and observers change nothing, so losing them is never an unknown outcome.
    disconnected: (request) => request.written && !isAgentSessionReadMethod(request.method)
        ? agentClientError('AGENT_OUTCOME_UNKNOWN')
        : agentClientError('AGENT_UNAVAILABLE', true),
};
const TOOL_FAMILY = {
    cancelMethod: 'tool.cancel',
    receiptMethods: new Set(['tool.call']),
    pinsInvocation: true,
    decodeResult: (method, value) => decodeToolResult(method, value),
    decodeError: decodeWireError,
    unavailable: (retryable) => toolClientError('TOOL_UNAVAILABLE', { retryable }),
    cancelled: () => toolClientError('REQUEST_CANCELLED'),
    invalidArguments: (method) => method === 'tool.list'
        ? new HostConnectorProtocolError('Host Connector list request is invalid')
        : toolClientError('INVALID_ARGUMENTS'),
    disconnected: (request, id) => request.method === 'tool.call' && request.written
        ? toolClientError('TOOL_OUTCOME_UNKNOWN', {
            disposition: 'unknown_after_dispatch',
            invocationId: request.invocationId ?? id,
        })
        : toolClientError('TOOL_UNAVAILABLE', { retryable: true }),
};
function familyOf(method) {
    if (isAgentMethod(method))
        return AGENT_FAMILY;
    return isToolMethod(method) ? TOOL_FAMILY : CONNECTOR_FAMILY;
}
function unavailableError(retryable = false) {
    return new HostConnectorError('CONNECTOR_UNAVAILABLE', 'Host Connector is unavailable', 'not_dispatched', { retryable });
}
function cancelledError() {
    return new HostConnectorError('REQUEST_CANCELLED', 'Host Connector request was cancelled', 'not_dispatched', { retryable: false });
}
function invalidArgumentsError() {
    return new HostConnectorError('INVALID_ARGUMENTS', 'Host Connector arguments must fit one JSON frame', 'not_dispatched', { retryable: false });
}
//# sourceMappingURL=host-connector-client.js.map