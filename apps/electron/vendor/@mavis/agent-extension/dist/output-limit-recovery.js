import { decideOutputLimitRecovery, isOutputLimitCutOff, OUTPUT_LIMIT_COMPACTED_PROMPT, OUTPUT_LIMIT_EXHAUSTED_REASON, OUTPUT_LIMIT_RETRY_REASON, } from '@mavis/context-manager';
/**
 * Wires the context-manager output-limit recovery decision into
 * `after_llm_call`. A response cut off by the output limit while reasoning is
 * kept and followed by a hint to continue from it; one cut off inside a tool
 * call is dropped and retried with a hint. The recovery requests of a step are
 * counted per Turn, so the limit holds although each kept response sits
 * between the hints and a compaction may replace the transcript. Once the
 * requests are spent the Turn fails visibly. Observers only report; they never
 * change the decision.
 */
export function createOutputLimitRecovery(options = {}) {
    const steps = new Map();
    const afterLlmCall = async (event) => {
        // Keyed by the event's own Turn, as the after-compaction hook reads it.
        const ctx = { sessionId: event.sessionId, turnId: event.turnId };
        const key = runKey(ctx);
        const state = steps.get(key);
        const decision = decideOutputLimitRecovery(event.message, state?.attempts ?? 0, options.maxRetries);
        const model = typeof event.message.model === 'string' ? event.message.model : undefined;
        switch (decision.kind) {
            case 'none':
                return { type: 'continue' };
            case 'recovered':
                steps.delete(key);
                await notify(options.onRecovered, observation(ctx, decision.attempts, model));
                return { type: 'continue' };
            case 'continue':
                steps.set(key, { attempts: decision.attempts, continuing: true });
                await notify(options.onContinue, observation(ctx, decision.attempts, model, false));
                return { type: 'followUp', reason: OUTPUT_LIMIT_RETRY_REASON, prompt: decision.prompt };
            case 'retry':
                steps.set(key, { attempts: decision.attempts, continuing: false });
                await notify(options.onRetry, observation(ctx, decision.attempts, model, decision.truncatedToolCall));
                return { type: 'retry', reason: OUTPUT_LIMIT_RETRY_REASON, prompt: decision.prompt };
            case 'exhausted':
                steps.delete(key);
                await notify(options.onExhausted, observation(ctx, decision.attempts, model, decision.truncatedToolCall));
                return { type: 'fail', reason: OUTPUT_LIMIT_EXHAUSTED_REASON };
        }
    };
    const afterCompactionHook = (input) => {
        if (steps.get(runKey(input))?.continuing !== true)
            return { type: 'continue' };
        if (input.messages.some(isOutputLimitCutOff))
            return { type: 'continue' };
        return {
            type: 'replaceRequestMessages',
            reason: 'output-limit-continuation-after-compaction',
            messages: [
                ...input.messages,
                {
                    role: 'user',
                    content: [{ type: 'text', text: OUTPUT_LIMIT_COMPACTED_PROMPT }],
                    timestamp: Date.now(),
                },
            ],
        };
    };
    const extension = {
        id: options.id ?? 'output-limit-recovery',
        description: options.description ??
            'Continue a response cut off by the output limit while reasoning, or retry one cut off inside a tool call, then fail visibly.',
        init(pi) {
            pi.on('after_llm_call', afterLlmCall);
            pi.on('turn_end', (event) => {
                steps.delete(runKey(event));
            });
        },
    };
    return { extension, afterCompactionHook };
}
/** The recovery extension alone, for hosts that do not run automatic compaction. */
export function outputLimitRecoveryExtension(options = {}) {
    return createOutputLimitRecovery(options).extension;
}
function runKey(ctx) {
    return `${ctx.sessionId}\u0000${ctx.turnId}`;
}
function observation(ctx, attempts, model, truncatedToolCall) {
    return {
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        attempts,
        ...(truncatedToolCall === undefined ? {} : { truncatedToolCall }),
        ...(model === undefined ? {} : { model }),
    };
}
async function notify(observer, value) {
    if (!observer)
        return;
    try {
        await observer(value);
    }
    catch {
        // Observability must not change recovery semantics.
    }
}
//# sourceMappingURL=output-limit-recovery.js.map