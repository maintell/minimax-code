import { resolveCompactionTokenBudget } from '@mavis/context-manager';
import { createAutomaticFootprintMeasurer } from '../../../compaction/automatic-context-compactor.js';
import { createMainRequestProjection } from '../../../compaction/execution/request-projection/request-projection.js';
const projectFinalRequest = createMainRequestProjection().project;
export function fitsReminderInFinalRequest(input, marker, usageAnchor) {
    // Some reminders and Tool Search admission hooks run ahead of request-media-guard;
    // project the candidate request copy so already-omitted historical images do not
    // falsely reject reminders when the final outgoing request fits.
    const requestMessages = projectFinalRequest({
        sessionId: input.sessionId,
        messages: [...input.messages, marker],
        model: input.model,
        ...(input.maxSerializedInputBytes === undefined
            ? {}
            : { maxSerializedInputBytes: input.maxSerializedInputBytes }),
    });
    const footprint = createAutomaticFootprintMeasurer(input, usageAnchor).measure(requestMessages);
    const { providerInputLimit } = resolveCompactionTokenBudget({
        contextWindow: input.model.contextWindow,
        configuredMaxOutputTokens: input.maxTokens ?? input.model.maxTokens,
    });
    return (footprint.inputTokens <= providerInputLimit &&
        (input.maxSerializedInputBytes === undefined ||
            footprint.serializedBytes <= input.maxSerializedInputBytes));
}
//# sourceMappingURL=reminder-admission.js.map