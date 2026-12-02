import { lastModelRequestFacts } from '../../execution/turn-state-layer/turn-state.js';
import { effectiveCheckpointModel, resolveCompactionModelBinding, selectCompactionModelPlan, smallerRequestBodyBytes, } from './compaction-model-plan.js';
/**
 * The dedicated model's own automatic-compaction input, or `undefined` when the Turn's model
 * takes this compaction. The decision itself is synchronous: an install with no dedicated
 * model configured never gains an await before its compactor is reached.
 */
export function planAutomaticCompactionModel(input) {
    const { dependencies, options, context, attemptId, phase, turnModel } = input;
    const lastRequest = lastModelRequestFacts(input.messages);
    return selectCompactionModelPlan({
        source: dependencies.compactionModel,
        context,
        attemptId,
        phase,
        turnModel,
        ...(options.turnManagedProvider === undefined
            ? {}
            : { turnManagedProvider: options.turnManagedProvider }),
        ...(input.cacheRetention === undefined ? {} : { turnCacheRetention: input.cacheRetention }),
        requestShape: options.checkpointRequestShape ?? 'isolated',
        ...(lastRequest === undefined ? {} : { lastModelRequestAtMs: lastRequest.atMs }),
        ...(lastRequest?.modelKey === undefined
            ? {}
            : { lastModelRequestModelKey: lastRequest.modelKey }),
        nowMs: Date.now(),
        logger: options.logger,
        metrics: dependencies.metricsClient,
    });
}
/**
 * The input one automatic attempt runs on: the dedicated model's when the decision picked one,
 * as a promise only then. `onModelSelected` names the configured key before the binding is
 * resolved, so a failure that happens there still says which model this compaction wanted.
 */
export function automaticAttemptInput(input) {
    const plan = input.plan;
    if (!plan?.needsBinding)
        return input.turnInput;
    input.onModelSelected(plan.compactionModelKey ?? '');
    return prepareDedicatedAutomaticInput({
        dependencies: input.dependencies,
        options: input.options,
        context: input.context,
        turnInput: input.turnInput,
        plan,
    });
}
async function prepareDedicatedAutomaticInput(input) {
    const { dependencies, options, context, turnInput } = input;
    const binding = await resolveCompactionModelBinding({
        source: dependencies.compactionModel,
        plan: input.plan,
        request: {
            sessionId: context.sessionId,
            turnId: context.turnId,
            modelKey: input.plan.compactionModelKey ?? '',
            ...(turnInput.signal === undefined ? {} : { signal: turnInput.signal }),
            ...(options.buildRequestPayloadTransform
                ? { buildPayloadTransform: options.buildRequestPayloadTransform }
                : {}),
        },
    });
    return dedicatedAutomaticInput(turnInput, binding);
}
/**
 * The same automatic compaction, run by a dedicated model.
 *
 * The trigger already ran on the Turn's own input, and `model`, `maxTokens` and
 * `maxSerializedInputBytes` stay the Turn's so the reported footprint and the final
 * admission keep describing the next main request. Everything the checkpoint request itself
 * needs comes from the binding, and the request keeps the shape this Turn already resolved:
 * a dedicated model follows the shared-prefix switch exactly as the Turn's model does.
 */
function dedicatedAutomaticInput(turn, binding) {
    const checkpointBytes = smallerRequestBodyBytes(turn.maxSerializedInputBytes, binding.maxRequestBodyBytes);
    return {
        sessionId: turn.sessionId,
        phase: turn.phase,
        ...(turn.recovery === undefined ? {} : { recovery: turn.recovery }),
        messages: turn.messages,
        model: turn.model,
        ...turnRequestLimits(turn),
        streamFn: binding.streamFn,
        ...(binding.apiKey === undefined ? {} : { apiKey: binding.apiKey }),
        ...(binding.headers === undefined ? {} : { headers: binding.headers }),
        ...(binding.cacheRetention === undefined ? {} : { cacheRetention: binding.cacheRetention }),
        ...(binding.payloadTransform === undefined
            ? {}
            : { payloadTransform: binding.payloadTransform }),
        systemPrompt: turn.systemPrompt,
        tools: turn.tools,
        ...dedicatedCheckpointRequestShape(turn),
        thinkingLevel: binding.thinkingLevel,
        ...(turn.signal === undefined ? {} : { signal: turn.signal }),
        checkpointModel: {
            // The checkpoint's input has to fit the Turn's route as well, so its window is the
            // smaller of the two and the candidate ladder shrinks exactly as it would there.
            model: effectiveCheckpointModel(turn.model, binding.model),
            ...(binding.maxTokens === undefined ? {} : { maxTokens: binding.maxTokens }),
            ...(checkpointBytes === undefined ? {} : { maxSerializedInputBytes: checkpointBytes }),
        },
    };
}
/** The Turn's own output and byte limits, which keep describing the next main request. */
function turnRequestLimits(turn) {
    return {
        ...(turn.maxSerializedInputBytes === undefined
            ? {}
            : { maxSerializedInputBytes: turn.maxSerializedInputBytes }),
        ...(turn.maxTokens === undefined ? {} : { maxTokens: turn.maxTokens }),
    };
}
/**
 * The request shape the Host resolved for this Turn, which a dedicated model follows exactly
 * as the Turn's own model does. Absent stays absent: it already means the isolated request.
 */
function dedicatedCheckpointRequestShape(turn) {
    return turn.checkpointRequestShape === undefined
        ? {}
        : { checkpointRequestShape: turn.checkpointRequestShape };
}
//# sourceMappingURL=automatic-compaction-model.js.map