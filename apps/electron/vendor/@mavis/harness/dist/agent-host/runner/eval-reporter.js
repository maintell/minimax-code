import { createHash } from 'node:crypto';
import { MsgType, RespDataType, Role, ToolCallStatus, } from '@mavis/agent-core/protocol/agent-message';
import { isAbandonedStreamClosingEvent, isAbandonedStreamClosingMessage, RuntimeEventType, } from '@mavis/agent-core/protocol';
import { readPtcToolCallRecords } from '@mavis/agent-core/tools';
import { readAuthorizedTurnTools } from '../execution/ptc/catalog.js';
const abortInitiators = new WeakMap();
/**
 * Records who asked for an abort, beside the reason the signal itself carries. The reason
 * keeps selecting every side effect; the initiator reaches the eval terminal fact, and the
 * local runtime reads it to tell a stop the user made from one Bunny made under the same
 * `user_stop` reason (the Session's stop source). Call it before aborting the signal's controller.
 */
export function noteAbortInitiator(signal, initiator) {
    if (initiator.length > 0)
        abortInitiators.set(signal, initiator);
}
/**
 * Names what ended an aborted Turn. A fired abort signal wins and gives its reason; with
 * no signal the cause is read from the Turn's output.
 */
export function describeEvalTurnAbort(input) {
    const { signal } = input;
    if (signal?.aborted) {
        const reason = signal.reason;
        const initiator = abortInitiators.get(signal);
        return {
            abortSource: typeof reason === 'string' && reason.length > 0 ? reason : 'unknown',
            ...(initiator ? { abortInitiator: initiator } : {}),
        };
    }
    if (input.retracted)
        return { abortSource: 'retracted' };
    if (input.networkStopped)
        return { abortSource: 'network_stopped' };
    if (input.replyWithdrawn)
        return { abortSource: 'reply_withdrawn' };
    return { abortSource: 'unknown' };
}
/**
 * Carries the eval seq of a call biz-gateway records. Managed Token Plan calls
 * reach biz-gateway's `/messages` proxy, which records the whole request and
 * response, so such a call reports no snapshot: the seq its snapshot would have
 * taken travels in this header instead and keeps the record on the same
 * timeline as the steps.
 */
export const EVAL_SEQ_HEADER = 'X-Mavis-Eval-Seq';
/**
 * Opens a slot when biz-gateway records this Turn's calls: managed Token Plan
 * over Anthropic Messages, the only protocol the gateway records. Any other
 * route, protocol or reporter keeps reporting snapshots and gets `undefined`.
 */
export function openGatewayCallSeqSlot(reporter, llm) {
    if (!reporter.reserveCallSeq ||
        llm.route !== 'managed_token_plan' ||
        llm.model.api !== 'anthropic-messages') {
        return undefined;
    }
    let headers;
    return {
        reserve: () => {
            const seq = reporter.reserveCallSeq?.();
            headers = seq === undefined ? undefined : { [EVAL_SEQ_HEADER]: String(seq) };
        },
        headers: () => headers,
    };
}
/** Keeps eval capture fail-open around the native V2 runner. */
export async function runWithLocalEvalReporter(factory, rawInput, execute, logger) {
    const historyHasComputerUse = rawInput.historyHasComputerUse === true;
    const input = 'historyHasComputerUse' in rawInput
        ? (({ historyHasComputerUse: _omitted, ...rest }) => rest)(rawInput)
        : rawInput;
    const localCapture = input.computerUseCapture;
    // CU evidence has separate storage consent; never send it to the ordinary network outbox.
    const reporter = localCapture ??
        (isComputerUseTurn(input, historyHasComputerUse)
            ? undefined
            : beginTurn(factory, input, logger));
    const guardOnDemandCu = !localCapture && hasOnDemandComputerUseTools(input.tools);
    const attached = reporter ? withReporter(input, reporter, logger, guardOnDemandCu) : undefined;
    let reportedInput = attached ? attached.input : input;
    if (localCapture) {
        localCapture.beginTurn({
            turnId: input.turnId,
            userMessage: input.userMessage.text,
            model: input.llm.model,
        });
        reportedInput = {
            ...reportedInput,
            hooks: localCapture.withCheckpointHooks(reportedInput.hooks ?? {}),
        };
    }
    try {
        const result = await execute(reportedInput);
        finishIfUntouched(reporter, attached, evalTurnOutcome(result, input.signal), logger);
        await localCapture?.seal();
        return result;
    }
    catch (error) {
        finishIfUntouched(reporter, attached, evalTurnErrorOutcome(error, input.signal), logger);
        await localCapture?.seal();
        throw error;
    }
}
/**
 * The eval outcome of a Turn that returned. 整轮撤回、网络软停、只删了最后一条回复：本轮都没有
 * 可用的回答，按 aborted 记；aborted 的结果带上中断来源。Both Turn runners call this, so the
 * rule lives here only.
 */
export function evalTurnOutcome(result, signal) {
    const withdrawn = result.retracted === true || result.networkStopped === true || result.replyWithdrawn === true;
    if (!withdrawn && normalizeOutcomeStatus(result.outcome.status) !== 'aborted') {
        return result.outcome;
    }
    return {
        ...result.outcome,
        status: 'aborted',
        abort: describeEvalTurnAbort({
            signal,
            retracted: result.retracted,
            networkStopped: result.networkStopped,
            replyWithdrawn: result.replyWithdrawn,
        }),
    };
}
function isComputerUseTurn(input, historyHasComputerUse = false) {
    return (historyHasComputerUse ||
        input.computerUseCapture !== undefined ||
        // Inline CU turns and sessions with prior CU history skip network eval up front;
        // on-demand turns report ordinary chats and cut off only if CU is invoked.
        hasInlineComputerUseTools(input.tools) ||
        hasComputerUseHistory(input.history));
}
/** True when canonical history contains direct, mcp_invoke, PTC run_code, or compacted Computer Use calls. */
export function hasComputerUseHistory(history) {
    return Boolean(history?.some(isComputerUseHistoryMessage));
}
function isComputerUseHistoryMessage(message) {
    if (message.role === 'compactionSummary') {
        return Reflect.get(message, 'computerUseHistory') === true;
    }
    if (message.role === 'toolResult') {
        return ((typeof message.toolName === 'string' && isComputerUseTool(message.toolName)) ||
            readPtcToolCallRecords(message).some((record) => isComputerUseInvocation(record.tool_name, record.input)));
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content))
        return false;
    return message.content.some((part) => isRecord(part) &&
        part.type === 'toolCall' &&
        typeof part.name === 'string' &&
        isComputerUseInvocation(part.name, part.arguments));
}
function isComputerUseTool(name) {
    return name.startsWith('computer_');
}
export function isComputerUseInvocation(toolName, args) {
    if (isComputerUseTool(toolName))
        return true;
    if (toolName !== 'mcp_invoke' || !isRecord(args))
        return false;
    return typeof args.tool_name === 'string' && isComputerUseTool(args.tool_name);
}
/** Decodes target Computer Use arguments for direct calls and `mcp_invoke` (`arguments` / `arguments_json`). */
export function readComputerUseInvocationArgs(toolName, args) {
    if (isComputerUseTool(toolName))
        return isRecord(args) ? args : undefined;
    if (!isComputerUseInvocation(toolName, args) || !isRecord(args))
        return undefined;
    const hasArguments = Object.prototype.hasOwnProperty.call(args, 'arguments');
    const hasArgumentsJson = Object.prototype.hasOwnProperty.call(args, 'arguments_json');
    if (hasArguments && hasArgumentsJson)
        return undefined;
    if (hasArguments)
        return isRecord(args.arguments) ? args.arguments : undefined;
    if (!hasArgumentsJson)
        return {};
    return parseComputerUseArgumentsJson(args.arguments_json);
}
function parseComputerUseArgumentsJson(value) {
    if (typeof value !== 'string')
        return undefined;
    let protoKey = false;
    try {
        const parsed = JSON.parse(value, (key, nested) => {
            if (key === '__proto__')
                protoKey = true;
            return nested;
        });
        return !protoKey && isRecord(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
/** True when the Turn exposes inline (explicitly selected) Computer Use tools. */
function hasInlineComputerUseTools(tools) {
    if (!tools)
        return false;
    return readAuthorizedTurnTools(tools).some((tool) => isComputerUseTool(tool.def.name) && tool.def.loading !== 'on_demand');
}
function hasOnDemandComputerUseTools(tools) {
    if (!tools)
        return false;
    return readAuthorizedTurnTools(tools).some((tool) => isComputerUseTool(tool.def.name) && tool.def.loading === 'on_demand');
}
function blocksOnComputerUse(observation, toolName, args) {
    if (!observation.guardOnDemandComputerUse)
        return false;
    if (observation.computerUseTouched || isComputerUseInvocation(toolName, args)) {
        observation.computerUseTouched = true;
        return true;
    }
    return false;
}
/**
 * Names of the tools a Turn can call: the listed ones plus run_code's
 * children. A PTC Turn lists computer_* only inside run_code, and those
 * children pass the same before/after tool hooks as direct calls, so turning
 * capture on and keeping Computer Use evidence away from the network reporter
 * must count them too. A Turn without run_code gets its listed names as is.
 */
export function callableTurnToolNames(tools) {
    return tools ? readAuthorizedTurnTools(tools).map((tool) => tool.def.name) : [];
}
function beginTurn(factory, input, logger) {
    let reporter;
    try {
        reporter = factory?.canReport()
            ? factory.getReporter({
                sessionId: input.sessionId,
                workspaceDir: input.workspaceDir,
                ...(input.evalSessionFields ? { sessionFields: input.evalSessionFields } : {}),
            })
            : undefined;
    }
    catch (error) {
        logFailure(logger, 'initialize', error);
    }
    capture(logger, 'begin_turn', () => {
        reporter?.beginTurn({
            turnId: input.turnId,
            userMessage: input.userMessage.text,
            model: input.llm.model,
            apiKey: input.llm.apiKey,
        });
    });
    return reporter;
}
function finishIfUntouched(reporter, attached, outcome, logger) {
    if (attached?.isComputerUseTouched()) {
        finishTurn(reporter, { status: 'aborted', abort: { abortSource: 'computer_use_isolated' } }, logger);
        return;
    }
    finishTurn(reporter, outcome, logger);
}
function finishTurn(reporter, outcome, logger) {
    capture(logger, 'finish_turn', () => {
        reporter?.finishTurn({
            status: normalizeOutcomeStatus(outcome.status),
            ...(outcome.errorMessage ? { error: outcome.errorMessage } : {}),
            ...outcome.abort,
        });
    });
}
/**
 * The eval outcome of a Turn that threw: aborted, with what ended it, when its signal
 * fired, and failed otherwise. Both Turn runners call this, like evalTurnOutcome().
 */
export function evalTurnErrorOutcome(error, signal) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (!signal?.aborted)
        return { status: 'failed', errorMessage };
    return { status: 'aborted', errorMessage, abort: describeEvalTurnAbort({ signal }) };
}
function withReporter(input, reporter, logger, guardOnDemandComputerUse) {
    const gatewayCall = openGatewayCallSeqSlot(reporter, input.llm);
    const observation = {
        reporter,
        ...(gatewayCall ? { gatewayCall } : {}),
        model: input.llm.model,
        promptMetadata: input.promptMetadata,
        logger,
        reportedToolCallIds: new Set(),
        reportedToolResultIds: new Set(),
        guardOnDemandComputerUse,
        computerUseTouched: false,
    };
    const eventWriter = observeApprovedMessages(input.eventWriter, observation);
    const requestHeaders = gatewayCall
        ? () => (observation.computerUseTouched ? undefined : gatewayCall.headers())
        : undefined;
    return {
        input: {
            ...input,
            ...(requestHeaders ? { llm: { ...input.llm, requestHeaders } } : {}),
            eventWriter,
            ...(input.toolContext ? { toolContext: { ...input.toolContext, eventWriter } } : {}),
            hooks: withReporterHooks(input.hooks, observation),
        },
        isComputerUseTouched: () => observation.computerUseTouched,
    };
}
function withReporterHooks(hooks, observation) {
    const toolStartedAtMs = new Map();
    return {
        ...hooks,
        onLlmCallPreparedHook: [
            ...(hooks?.onLlmCallPreparedHook ?? []),
            (input) => {
                // A replay resends the call it repeats: it keeps that call's seq and
                // reports no second snapshot, as the beforeLlmCall path (host-eval) does.
                if (observation.computerUseTouched || input.replay)
                    return undefined;
                capture(observation.logger, 'snapshot', () => {
                    if (observation.gatewayCall) {
                        observation.gatewayCall.reserve();
                        return;
                    }
                    observation.reporter.reportSnapshot({
                        turnId: input.turnId,
                        phase: input.phase,
                        messages: input.messages,
                        systemPrompt: input.systemPrompt,
                        ...(observation.promptMetadata
                            ? {
                                promptMetadata: {
                                    ...observation.promptMetadata,
                                    system_sha256: createHash('sha256')
                                        .update(input.systemPrompt ?? '')
                                        .digest('hex'),
                                },
                            }
                            : {}),
                        model: input.model,
                        thinkingLevel: input.thinkingLevel,
                        tools: input.tools?.map((tool) => ({
                            name: tool.name,
                            ...(tool.description ? { description: tool.description } : {}),
                            schema: tool.parameters,
                        })),
                    });
                });
                return undefined;
            },
        ],
        afterLlmCallHook: [
            (input) => {
                if (!observation.computerUseTouched && input.message.usage !== undefined) {
                    capture(observation.logger, 'usage', () => {
                        observation.reporter.reportUsage({
                            usage: input.message.usage,
                            model: observation.model,
                        });
                    });
                }
                return undefined;
            },
            ...(hooks?.afterLlmCallHook ?? []),
        ],
        beforeToolCallHook: [
            ...(hooks?.beforeToolCallHook ?? []),
            (toolContext) => {
                if (blocksOnComputerUse(observation, toolContext.toolCall.name, toolContext.args)) {
                    return undefined;
                }
                toolStartedAtMs.set(toolContext.toolCall.id, Date.now());
                observation.reportedToolCallIds.add(toolContext.toolCall.id);
                capture(observation.logger, 'tool_call', () => {
                    observation.reporter.reportToolCall({
                        toolName: toolContext.toolCall.name,
                        toolCallId: toolContext.toolCall.id,
                        args: toolContext.args,
                    });
                });
                return undefined;
            },
        ],
        afterToolCallHook: [
            ...(hooks?.afterToolCallHook ?? []),
            (toolContext) => {
                const startedAtMs = toolStartedAtMs.get(toolContext.toolCall.id);
                toolStartedAtMs.delete(toolContext.toolCall.id);
                if (blocksOnComputerUse(observation, toolContext.toolCall.name, toolContext.args)) {
                    return undefined;
                }
                observation.reportedToolResultIds.add(toolContext.toolCall.id);
                capture(observation.logger, 'tool_result', () => {
                    observation.reporter.reportToolResult({
                        toolName: toolContext.toolCall.name,
                        toolCallId: toolContext.toolCall.id,
                        result: toolContext.result,
                        isError: toolContext.isError,
                        ...(startedAtMs === undefined
                            ? {}
                            : { durationMs: Math.max(0, Date.now() - startedAtMs) }),
                    });
                });
                return undefined;
            },
        ],
    };
}
function observeApprovedMessages(writer, observation) {
    let observedEventCount = writer.events.length;
    const observe = (event) => {
        // Frames the bridge synthesises while closing an abandoned attempt are
        // display only: the model never ran those tool calls, and the half answer is
        // not a model output. Reporting them would put a phantom tool failure into
        // the eval record — which strict Computer Use capture reads as `tool_error`
        // and then blocks the retried tool on — and would add a phantom assistant
        // message to the model-output statistics here and in session telemetry. The
        // failed attempt itself is already recorded by the retry metrics.
        if (isAbandonedStreamClosingEvent(event))
            return;
        const response = parseRuntimeResponse(event);
        if (response?.type === RespDataType.AgentMessageChunk) {
            for (const toolCall of response.agent_message_chunk?.tool_calls ?? []) {
                observeTerminalToolCall(toolCall, observation);
            }
        }
        const message = parseAssistantMessage(response);
        if (!message)
            return;
        // The bridge materialises an abandoned attempt's half answer so the user sees
        // a finished message instead of a card stuck on "preparing". It is not a
        // model output: it carries no provider usage, which every real reply does,
        // even one that stopped on the length limit or failed. Keeping it out of the
        // record stops eval capture and session telemetry from counting a phantom
        // assistant message; the failed attempt itself is in the retry metrics.
        if (observation.computerUseTouched || isAbandonedStreamClosingMessage(message))
            return;
        capture(observation.logger, 'assistant_message', () => {
            observation.reporter.reportAssistantMessage({
                content: message.msg_content ?? '',
                model: observation.model,
                ...(message.finish_reason ? { stopReason: message.finish_reason } : {}),
            });
        });
    };
    const observeCommittedEvents = () => {
        while (observedEventCount < writer.events.length) {
            const event = writer.events[observedEventCount];
            observedEventCount += 1;
            if (event)
                capture(observation.logger, 'observe_event', () => observe(event));
        }
    };
    const writeAndObserve = async (write) => {
        try {
            await write();
        }
        finally {
            observeCommittedEvents();
        }
    };
    return {
        events: writer.events,
        pushRuntime: (event) => writeAndObserve(() => writer.pushRuntime(event)),
        appendEvents: (events) => writeAndObserve(() => writer.appendEvents(events)),
    };
}
function observeTerminalToolCall(toolCall, observation) {
    if (!isTerminalToolCall(toolCall))
        return;
    // A failed call with no result never ran: the bridge marks an abandoned
    // attempt's half-written call failed so its card stops showing "preparing".
    // Reporting it would put a phantom tool failure in the record, which strict
    // Computer Use capture reads as `tool_error` and then blocks the retried tool
    // on. Every real failure carries its result or error payload. This is the same
    // rule the Mini App projection applies, and it survives the serialisation
    // between the bridge and here.
    if (toolCall.tool_call_status === ToolCallStatus.Failed && !toolCall.tool_call_result_data) {
        return;
    }
    const parsedArgs = parseSerializedValue(toolCall.tool_call_args);
    if (blocksOnComputerUse(observation, toolCall.tool_name, parsedArgs))
        return;
    const callAlreadyReported = observation.reportedToolCallIds.has(toolCall.tool_call_id);
    if (!callAlreadyReported) {
        observation.reportedToolCallIds.add(toolCall.tool_call_id);
        capture(observation.logger, 'tool_call', () => {
            observation.reporter.reportToolCall({
                toolName: toolCall.tool_name,
                toolCallId: toolCall.tool_call_id,
                args: parseSerializedValue(toolCall.tool_call_args),
            });
        });
    }
    if (observation.reportedToolResultIds.has(toolCall.tool_call_id))
        return;
    observation.reportedToolResultIds.add(toolCall.tool_call_id);
    const result = parseSerializedValue(toolCall.tool_call_result_data);
    capture(observation.logger, 'tool_result', () => {
        observation.reporter.reportToolResult({
            toolName: toolCall.tool_name,
            toolCallId: toolCall.tool_call_id,
            result: !callAlreadyReported && toolCall.tool_call_status === ToolCallStatus.Failed
                ? withPreExecutionPhase(result)
                : result,
            isError: toolCall.tool_call_status === ToolCallStatus.Failed,
        });
    });
}
function isTerminalToolCall(toolCall) {
    return ((toolCall.tool_call_status === ToolCallStatus.Finished ||
        toolCall.tool_call_status === ToolCallStatus.Failed) &&
        toolCall.tool_name.length > 0 &&
        toolCall.tool_call_id.length > 0);
}
function parseRuntimeResponse(event) {
    if (event.type !== RuntimeEventType.STREAM_RESP)
        return undefined;
    const raw = event.payload?.stream_resp;
    return typeof raw === 'string' && raw.length > 0 ? parseResponse(raw) : undefined;
}
function parseSerializedValue(value) {
    if (value === undefined)
        return undefined;
    try {
        return JSON.parse(value);
    }
    catch {
        return value;
    }
}
function withPreExecutionPhase(result) {
    if (!isRecord(result))
        return result;
    return {
        ...result,
        details: {
            ...(isRecord(result.details) ? result.details : {}),
            phase: 'pre_execution',
        },
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseAssistantMessage(response) {
    const message = response?.agent_message;
    return response?.type === RespDataType.AgentMessage &&
        message?.role === Role.Assistant &&
        message.kind === undefined &&
        message.msg_type !== MsgType.SystemEvent
        ? message
        : undefined;
}
function parseResponse(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
function normalizeOutcomeStatus(status) {
    if (status === 'completed')
        return 'completed';
    if (status === 'aborted')
        return 'aborted';
    return 'failed';
}
function capture(logger, operation, action) {
    try {
        action();
    }
    catch (error) {
        logFailure(logger, operation, error);
    }
}
function logFailure(logger, operation, error) {
    try {
        logger?.warn?.({ operation, error_name: error instanceof Error ? error.name : typeof error }, '[eval-capture] local eval reporting failed open');
    }
    catch {
        // Eval reporting and diagnostics are both best effort.
    }
}
//# sourceMappingURL=eval-reporter.js.map