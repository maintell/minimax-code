import { effectiveCheckpointModel, smallerRequestBodyBytes } from './compaction-model-plan.js';
export function manualBaseRequestPlan(input) {
    return {
        input: input.input,
        messages: input.messages,
        preparation: input.preparation,
        thinkingLevel: input.thinkingLevel,
        streamFn: input.streamFn,
        payloadTransform: input.payloadTransform,
        systemPrompt: input.providerContext.systemPrompt,
        tools: [...(input.providerContext.tools ?? [])],
        contextUsagePromptRanges: input.providerContext.contextUsagePromptRanges,
    };
}
/**
 * The two manual request plans of one compaction: the conversation model's, and the dedicated
 * model's when the decision picked one. Both keep the shape the Host resolved for this Turn,
 * and the dedicated plan takes the smaller of the two routes' byte caps.
 */
export function manualRequestPlans(input) {
    const turnRequestPlan = {
        ...input.base,
        checkpointRequestShape: input.turnRequestShape,
    };
    if (!input.binding)
        return { turnRequestPlan, dedicatedRequestPlan: undefined };
    const checkpointBytes = smallerRequestBodyBytes(input.turnMaxRequestBodyBytes, input.binding.maxRequestBodyBytes);
    return {
        turnRequestPlan,
        dedicatedRequestPlan: {
            ...input.base,
            checkpointRequestShape: input.turnRequestShape,
            dedicated: input.binding,
            ...(checkpointBytes === undefined
                ? {}
                : { checkpointMaxSerializedInputBytes: checkpointBytes }),
        },
    };
}
/**
 * The request one manual compaction sends. `model` and `maxTokens` always stay the Turn's: the
 * trigger, the reported footprint and the final admission all describe the next main request. A
 * dedicated model replaces the whole call — credentials, retry-wrapped stream, payload transform
 * and thinking level — and adds its own checkpoint facts.
 */
export function createManualCompactionRequest(plan) {
    const { input, messages, preparation } = plan;
    return {
        sessionId: input.lease.sessionId,
        messages,
        model: preparation.llm.model,
        ...(preparation.llm.maxTokens === undefined ? {} : { maxTokens: preparation.llm.maxTokens }),
        maxSerializedInputBytes: preparation.llm.maxRequestBodyBytes,
        signal: input.lease.signal,
        systemPrompt: plan.systemPrompt,
        tools: plan.tools,
        ...manualCallOverrides(plan),
        ...(input.customInstructions ? { customInstructions: input.customInstructions } : {}),
        ...(plan.contextUsagePromptRanges === undefined
            ? {}
            : { contextUsagePromptRanges: plan.contextUsagePromptRanges }),
        ...(plan.checkpointRequestShape === 'isolated'
            ? {}
            : { checkpointRequestShape: plan.checkpointRequestShape }),
        ...manualCheckpointModel(plan),
    };
}
/** The dedicated model's call, or the Turn's own when no dedicated model runs the checkpoint. */
function manualCallOverrides(plan) {
    const dedicated = plan.dedicated;
    if (dedicated)
        return dedicatedCallOverrides(dedicated);
    const llm = plan.preparation.llm;
    return {
        streamFn: plan.streamFn,
        thinkingLevel: plan.thinkingLevel,
        ...(llm.apiKey === undefined ? {} : { apiKey: llm.apiKey }),
        ...(llm.headers === undefined ? {} : { headers: llm.headers }),
        ...(llm.cacheRetention === undefined ? {} : { cacheRetention: llm.cacheRetention }),
        ...(plan.payloadTransform === undefined ? {} : { payloadTransform: plan.payloadTransform }),
    };
}
/** Everything the dedicated route brings to the checkpoint request. */
function dedicatedCallOverrides(dedicated) {
    return {
        streamFn: dedicated.streamFn,
        thinkingLevel: dedicated.thinkingLevel,
        ...(dedicated.apiKey === undefined ? {} : { apiKey: dedicated.apiKey }),
        ...(dedicated.headers === undefined ? {} : { headers: dedicated.headers }),
        ...(dedicated.cacheRetention === undefined ? {} : { cacheRetention: dedicated.cacheRetention }),
        ...(dedicated.payloadTransform === undefined
            ? {}
            : { payloadTransform: dedicated.payloadTransform }),
    };
}
/**
 * The checkpoint's own model facts. Its input has to fit the Turn's route as well, so the
 * window is the smaller of the two and the candidate ladder shrinks exactly as it would there.
 */
function manualCheckpointModel(plan) {
    const dedicated = plan.dedicated;
    if (!dedicated)
        return {};
    return {
        checkpointModel: {
            model: effectiveCheckpointModel(plan.preparation.llm.model, dedicated.model),
            ...(dedicated.maxTokens === undefined ? {} : { maxTokens: dedicated.maxTokens }),
            ...(plan.checkpointMaxSerializedInputBytes === undefined
                ? {}
                : { maxSerializedInputBytes: plan.checkpointMaxSerializedInputBytes }),
        },
    };
}
//# sourceMappingURL=manual-compaction-request.js.map