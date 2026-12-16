import { projectCrossModelRequestTrim } from './cross-model-request-trim.js';
import { projectRequestMedia, } from './request-media-projection.js';
export function createMainRequestProjection(filterMessages, turnContext) {
    const filter = (sessionId, messages) => filterMessages?.(sessionId, messages) ?? messages;
    return {
        hooks: [createRequestFilterHook(filter), createRequestMediaGuardHook()],
        project: (input) => {
            const messages = turnContext?.(input.sessionId, input.messages) ?? input.messages;
            const filtered = filter(input.sessionId, messages);
            const trimmed = projectCrossModelRequestTrim({
                model: input.model,
                messages: filtered,
            }).messages;
            return projectRequestMedia({ ...input, messages: trimmed }).messages;
        },
    };
}
function createRequestFilterHook(filter) {
    return (input) => {
        const messages = filter(input.sessionId, input.messages);
        return messages.length === input.messages.length
            ? { type: 'continue' }
            : {
                type: 'replaceRequestMessages',
                messages: [...messages],
                reason: 'internal-context-filter',
            };
    };
}
/**
 * Request-only pre-switch bloat trim followed by the request-only image limit,
 * on models whose thinking is not bound to the request prefix. Running the
 * pre-switch trim before the whole-request media guard keeps the pre-switch
 * trim decision strictly a function of the immutable pre-switch window even
 * when later turns append new images. Prefix-bound models skip both steps so
 * their signed prefixes stay byte-identical until a compaction replaces history.
 */
function createRequestMediaGuardHook() {
    return (input) => {
        const trimmed = projectCrossModelRequestTrim(input);
        const media = projectRequestMedia({ ...input, messages: trimmed.messages });
        if (trimmed.trimmedCount === 0 && media.omittedCount === 0) {
            return { type: 'continue' };
        }
        return {
            type: 'replaceRequestMessages',
            messages: media.messages,
            reason: media.omittedCount > 0 ? 'request-media-guard' : 'cross-model-context-trim',
        };
    };
}
//# sourceMappingURL=request-projection.js.map