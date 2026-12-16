import { DEFAULT_COMPACTION_SETTINGS } from '@earendil-works/pi-coding-agent/compaction';
import { resolveCompactionTokenBudget } from '@mavis/context-manager';
import { checkpointMaxOutputTokens } from './checkpoint-prompt.js';
/**
 * The checkpoint request's own model facts.
 *
 * Without a dedicated model every value is the caller's, so the request stays exactly the
 * one the Turn's model would send. With one, the checkpoint follows the dedicated model —
 * its window is already the effective (smaller) one — while the caller keeps its own
 * trigger, footprint measurement and final admission.
 */
function resolveCheckpointRequestFacts(input) {
    const dedicated = input.checkpointModel;
    if (!dedicated) {
        return {
            model: input.model,
            providerInputLimit: input.providerInputLimit,
            maxOutputTokens: checkpointMaxOutputTokens(DEFAULT_COMPACTION_SETTINGS.reserveTokens, input.maxTokens ?? input.model.maxTokens, input.model.contextWindow),
            ...(input.maxSerializedInputBytes === undefined
                ? {}
                : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
        };
    }
    const model = dedicated.model;
    const maxTokens = dedicated.maxTokens ?? model.maxTokens;
    const maxSerializedInputBytes = dedicated.maxSerializedInputBytes ?? input.maxSerializedInputBytes;
    return {
        model,
        providerInputLimit: resolveCompactionTokenBudget({
            contextWindow: model.contextWindow,
            configuredMaxOutputTokens: maxTokens,
        }).providerInputLimit,
        maxOutputTokens: checkpointMaxOutputTokens(DEFAULT_COMPACTION_SETTINGS.reserveTokens, maxTokens, model.contextWindow),
        ...(maxSerializedInputBytes === undefined ? {} : { maxSerializedInputBytes }),
    };
}
/**
 * The same facts read straight off a compaction input, for the two compactors that open a
 * checkpoint session from one.
 */
export function checkpointFactsFromCompactionInput(input, providerInputLimit) {
    return resolveCheckpointRequestFacts({
        model: input.model,
        ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
        ...(input.maxSerializedInputBytes === undefined
            ? {}
            : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
        ...(input.checkpointModel === undefined ? {} : { checkpointModel: input.checkpointModel }),
        providerInputLimit,
    });
}
//# sourceMappingURL=checkpoint-model-facts.js.map