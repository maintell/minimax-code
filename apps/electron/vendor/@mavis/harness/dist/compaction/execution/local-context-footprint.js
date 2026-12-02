import { Buffer } from 'node:buffer';
import { projectAgentMessagesForModel } from '@mavis/agent-core/pi-turn-runner';
import { countProjectedReplayMessages, createDefaultTokenEstimator } from '@mavis/context-manager';
/**
 * `measurePair()` measures both sides with `measureFresh()` and never consults a usage
 * anchor, so a paired footprint is a local estimate by construction - even for a measurer
 * whose `measure()` is anchored.
 *
 * Reported results carry this constant instead of a repeated literal so the claim has one
 * owner: if `measurePair` ever gains an anchor, this is the single line that has to change.
 */
export const PAIRED_FOOTPRINT_SOURCE = 'local_estimate';
export function createLocalContextFootprintMeasurer(options) {
    const tools = options.tools ?? [];
    const estimator = createDefaultTokenEstimator();
    // The fixed context is serialized once per measurer: here it fails closed on an
    // unserializable tool, and the same text is priced and wrapped around every measurement.
    const serializedTools = strictStringify(tools);
    // `JSON.stringify({ systemPrompt, tools, messages })` is exactly this envelope around the
    // serialized messages. JSON.stringify never emits a lone surrogate, so the UTF-8 lengths
    // of the parts add up to the length of the whole.
    const envelopeBytes = Buffer.byteLength(`{"systemPrompt":${strictStringify(options.systemPrompt ?? '')},"tools":${serializedTools},"messages":}`, 'utf8');
    let fixedTokens;
    /** Only a local estimate prices the fixed context; an anchored prompt already contains it. */
    const countFixedTokens = () => {
        fixedTokens ??= estimator.estimateMessages([
            ...(options.systemPrompt ? [textMessage(options.systemPrompt)] : []),
            ...(tools.length > 0 ? [textMessage(serializedTools)] : []),
        ]);
        return fixedTokens;
    };
    const projectForModel = (messages) => projectAgentMessagesForModel(messages, options.model).messages;
    /**
     * The single token-counting path, shared with checkpoint candidate selection. The full
     * local estimate and the anchored suffix both go through it, so a visual block is priced
     * by its real dimensions on either branch. Keeping a second copy of this arithmetic on the
     * anchored branch is exactly how the trigger and the donut drifted apart.
     */
    const countProjected = (projected) => countProjectedReplayMessages(projected, options.model);
    const serializedBytesOf = (projected) => envelopeBytes + Buffer.byteLength(strictStringify(projected), 'utf8');
    const estimateLocally = (projected, serializedBytes) => {
        const inputTokens = countFixedTokens() + countProjected(projected);
        validateFootprint(inputTokens, serializedBytes);
        return { inputTokens, serializedBytes };
    };
    const measureFresh = (messages) => {
        const projected = projectForModel(messages);
        return estimateLocally(projected, serializedBytesOf(projected));
    };
    /** Only the prompt baseline is provider-measured; the entire new suffix is estimated. */
    const measureDetailed = (messages) => {
        const projected = projectForModel(messages);
        const serializedBytes = serializedBytesOf(projected);
        const match = options.usageAnchor?.state.resolve({
            key: options.usageAnchor.key,
            historyEpoch: options.usageAnchor.historyEpoch,
            messages,
        });
        if (!match)
            return { ...estimateLocally(projected, serializedBytes), source: 'local_estimate' };
        // The anchored prompt already contains the fixed context and every message before the
        // anchor, so neither is priced again. Keep the assistant with its tool results while
        // projecting, otherwise results are filtered as orphans. Output billing is not an input
        // measure: hidden reasoning may never be replayed. Count the actual replay text of this
        // entire suffix instead.
        const suffix = projectForModel([match.anchoredMessage, ...match.trailingMessages]);
        const estimatedSuffixTokens = countProjected(suffix);
        const inputTokens = match.absoluteTokens + estimatedSuffixTokens;
        validateFootprint(inputTokens, serializedBytes);
        return {
            inputTokens,
            serializedBytes,
            source: 'provider_anchor',
            anchoredPromptTokens: match.absoluteTokens,
            estimatedSuffixTokens,
        };
    };
    const measure = (messages) => {
        const detailed = measureDetailed(messages);
        return { inputTokens: detailed.inputTokens, serializedBytes: detailed.serializedBytes };
    };
    return {
        measure,
        measureDetailed,
        measurePair: ({ beforeMessages, afterMessages }) => ({
            before: measureFresh(beforeMessages),
            after: measureFresh(afterMessages),
        }),
    };
}
function textMessage(text) {
    return { role: 'user', content: [{ type: 'text', text }], timestamp: 0 };
}
function strictStringify(value) {
    try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined)
            throw new TypeError('value is undefined');
        return serialized;
    }
    catch (cause) {
        throw new TypeError('Context footprint input must be JSON serializable.', { cause });
    }
}
function validateFootprint(inputTokens, serializedBytes) {
    if (!Number.isSafeInteger(inputTokens) ||
        inputTokens < 0 ||
        !Number.isSafeInteger(serializedBytes) ||
        serializedBytes < 0) {
        throw new TypeError('Context footprint must contain non-negative safe integers.');
    }
}
//# sourceMappingURL=local-context-footprint.js.map