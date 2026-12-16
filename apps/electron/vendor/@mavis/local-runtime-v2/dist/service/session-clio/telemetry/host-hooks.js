import { RespDataType, MsgType, Role, } from '@mavis/agent-core/protocol/agent-message';
import { PI_TURN_RUNNER_LOGGER } from '../../../infra/observability/pi-turn-logger.js';
function logLocalEvalCaptureFailure(operation, error) {
    PI_TURN_RUNNER_LOGGER.warn?.({
        operation,
        error_name: error instanceof Error ? error.name : typeof error,
    }, '[eval-capture] local eval reporting failed open');
}
function runLocalEvalCapture(operation, action) {
    try {
        action();
    }
    catch (error) {
        logLocalEvalCaptureFailure(operation, error);
    }
}
function parseRespData(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Observe the canonical sink downstream of LocalOutputSafetyEventWriter.
 * Pre-review Pi messages and synthetic display frames must not cross this boundary.
 */
export function observeApprovedLocalEvalAssistantMessages(eventWriter, reporter, model) {
    return eventWriter.subscribe((frame) => {
        if (frame.kind !== 'stream.resp')
            return;
        const response = parseRespData(frame.data);
        if (response?.type !== RespDataType.AgentMessage ||
            response.agent_message?.role !== Role.Assistant ||
            response.agent_message.kind !== undefined ||
            response.agent_message.msg_type === MsgType.SystemEvent) {
            return;
        }
        const message = response.agent_message;
        runLocalEvalCapture('assistant_message', () => {
            reporter.reportAssistantMessage({
                content: message.msg_content ?? '',
                model,
                ...(message.finish_reason ? { stopReason: message.finish_reason } : {}),
            });
        });
    });
}
export function beginLocalEvalTurn(factory, input) {
    let reporter;
    try {
        reporter = factory?.canReport()
            ? factory.getReporter({
                sessionId: input.sessionId,
                workspaceDir: input.workspaceDir,
                ...(input.sessionFields ? { sessionFields: input.sessionFields } : {}),
            })
            : undefined;
    }
    catch (error) {
        logLocalEvalCaptureFailure('initialize', error);
    }
    runLocalEvalCapture('begin_turn', () => {
        reporter?.beginTurn({
            turnId: input.turnId,
            userMessage: input.userMessage,
            model: input.model,
            apiKey: input.apiKey,
        });
    });
    return reporter;
}
function evalTurnStatus(status) {
    if (status === 'completed')
        return 'completed';
    if (status === 'aborted')
        return 'aborted';
    return 'failed';
}
/** Writes the Turn's terminal fact; the outcome comes from evalTurnOutcome() or evalTurnErrorOutcome(). */
export function finishLocalEvalTurn(reporter, outcome) {
    runLocalEvalCapture('finish_turn', () => {
        const status = evalTurnStatus(outcome.status);
        reporter?.finishTurn({
            status,
            ...(outcome.errorMessage ? { error: outcome.errorMessage } : {}),
            ...(status === 'aborted' ? outcome.abort : {}),
        });
    });
}
export function withLocalEvalReporting(hooks, reporter, model, gatewayCall) {
    const toolStartedAtMs = new Map();
    return {
        ...hooks,
        beforeLlmCallHook: [
            ...(hooks?.beforeLlmCallHook ?? []),
            (input) => {
                runLocalEvalCapture('snapshot', () => {
                    if (gatewayCall) {
                        gatewayCall.reserve();
                        return;
                    }
                    reporter.reportSnapshot({
                        turnId: input.turnId,
                        phase: input.phase,
                        messages: input.messages,
                        systemPrompt: input.systemPrompt,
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
                if (input.message.usage !== undefined) {
                    runLocalEvalCapture('usage', () => {
                        reporter.reportUsage({
                            usage: input.message.usage,
                            model,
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
                toolStartedAtMs.set(toolContext.toolCall.id, Date.now());
                runLocalEvalCapture('tool_call', () => {
                    reporter.reportToolCall({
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
                runLocalEvalCapture('tool_result', () => {
                    reporter.reportToolResult({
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
//# sourceMappingURL=host-hooks.js.map