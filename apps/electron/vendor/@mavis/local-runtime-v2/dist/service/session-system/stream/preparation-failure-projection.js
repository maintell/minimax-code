const MODEL_CONTEXT_WINDOW_PREPARATION_ERROR_RE = /^\[(MODEL_CONTEXT_WINDOW_TOO_SMALL:\d+)\]\s+([\s\S]+)$/u;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function readPublicPreparationFailure(error) {
    const source = error instanceof AggregateError ? (error.cause ?? error.errors[0]) : error;
    if (!isRecord(source))
        return undefined;
    const value = source.publicFailure;
    if (!isRecord(value))
        return undefined;
    return typeof value.code === 'string' && typeof value.message === 'string'
        ? { code: value.code, message: value.message }
        : undefined;
}
export function parseRuntimePreparationFailure(message) {
    const match = message?.trim().match(MODEL_CONTEXT_WINDOW_PREPARATION_ERROR_RE);
    return match?.[1] && match[2] ? { code: match[1], message: match[2].trim() } : undefined;
}
export function describeError(error) {
    return error instanceof Error ? error.message : String(error);
}
export function describePublicError(error, failure) {
    return failure?.message ?? describeError(error);
}
export async function persistPreparationFailure(options, input, publicFailure, queryKey) {
    const previous = (await options.messages.listTurn(input.sessionId, input.turnId)).find((message) => message.msg_id === `${input.turnId}-preparation-error`);
    const message = {
        msg_id: `${input.turnId}-preparation-error`,
        role: 'assistant',
        turn_id: input.turnId,
        finish_reason: 'error',
        msg_content: '',
        timestamp: previous?.timestamp ?? (options.nowMs ?? Date.now)(),
        preparation_error: publicFailure,
        ...(queryKey ? { query_key: queryKey } : {}),
    };
    await options.messages.upsert({
        sessionId: input.sessionId,
        turnId: input.turnId,
        source: 'turn-preparation',
        message,
    });
    options.stream.write({
        identity: `preparation-error:${input.turnId}`,
        sessionId: input.sessionId,
        turnId: input.turnId,
        kind: 'message-committed',
        data: { messages: [message] },
    });
}
//# sourceMappingURL=preparation-failure-projection.js.map