import { describeUnknownError } from '../turn-execution-policy.js';
import { isOutputLimitCutOffResponse } from './output-limit-cut-off.js';
const NO_PRODUCT_HOOKS = {
    beforeLlmCall: [],
    afterLlmCall: [],
    onHistoryChanged: [],
    onLlmCallPrepared: [],
};
/**
 * The product's hooks for one Turn, each held to its contract: of a request hook only a tail
 * `appendMessage` (or `before-current-user` on `phase === 'initial'`) that fits the final request
 * is kept, of a response hook only a `followUp` on a final response, and history / prepared
 * observers and close callbacks isolate errors. Without the final-request admission none is installed.
 */
export function createProductRequestHooks(options, turn) {
    const factory = options.productRequestHooks;
    const canAppend = options.canAppendExecutionBudgetReminder;
    if (!factory || !canAppend)
        return NO_PRODUCT_HOOKS;
    const fields = { session_id: turn.sessionId, turn_id: turn.turnId };
    let hooks;
    try {
        hooks = factory({ ...turn, canAppend });
    }
    catch (error) {
        log(options.logger, 'warn', 'product request hooks unavailable', {
            ...fields,
            error: describeUnknownError(error),
        });
        return NO_PRODUCT_HOOKS;
    }
    const close = hooks.close
        ? () => {
            try {
                hooks.close?.();
            }
            catch (error) {
                log(options.logger, 'warn', 'product hook cleanup failed', {
                    ...fields,
                    error: describeUnknownError(error),
                });
            }
        }
        : undefined;
    return {
        beforeLlmCall: (hooks.beforeLlmCall ?? []).map((hook) => guardRequestHook(options, fields, canAppend, hook)),
        afterLlmCall: (hooks.afterLlmCall ?? []).map((hook) => guardResponseHook(options, fields, hook)),
        onHistoryChanged: (hooks.onHistoryChanged ?? []).map((hook) => guardHistoryHook(options, fields, hook)),
        onLlmCallPrepared: (hooks.onLlmCallPrepared ?? []).map((hook) => guardPreparedHook(options, fields, hook)),
        ...(close ? { close } : {}),
    };
}
function guardPreparedHook(options, fields, hook) {
    return async (input) => {
        try {
            return await hook(input);
        }
        catch (error) {
            log(options.logger, 'warn', 'product prepared hook failed', {
                ...fields,
                error: describeUnknownError(error),
            });
            return undefined;
        }
    };
}
function guardRequestHook(options, fields, canAppend, hook) {
    return async (input) => {
        try {
            const decision = await hook(input);
            const validPlacement = decision?.type === 'appendMessage' &&
                (decision.placement === undefined ||
                    (decision.placement === 'before-current-user' && input.phase === 'initial'));
            if (!decision || decision.type !== 'appendMessage' || !validPlacement) {
                return undefined;
            }
            if (!canAppend(input, decision.message)) {
                log(options.logger, 'info', 'product request message skipped', {
                    ...fields,
                    reason: 'does_not_fit',
                    custom_type: decision.message.customType,
                });
                return undefined;
            }
            return decision;
        }
        catch (error) {
            log(options.logger, 'warn', 'product request hook failed', {
                ...fields,
                error: describeUnknownError(error),
            });
            return undefined;
        }
    };
}
function guardHistoryHook(options, fields, hook) {
    return async (change) => {
        try {
            await hook(change);
        }
        catch (error) {
            log(options.logger, 'warn', 'product history hook failed', {
                ...fields,
                error: describeUnknownError(error),
            });
        }
    };
}
/**
 * A response that ends the work: no tool call, not a failed or stopped response, and not
 * reasoning the output limit cut off before any visible text (output-limit recovery continues
 * it). Product response hooks run only on it, and a product that counts steps from history uses
 * the same test for where a stretch of work ended (the proactive advisor's review before delivery).
 */
export function isFinalResponse(message) {
    if (message.stopReason === 'error' || message.stopReason === 'aborted')
        return false;
    if (isOutputLimitCutOffResponse(message))
        return false;
    return !message.content.some((block) => block.type === 'toolCall');
}
/** Only a `followUp` on a final response (no tool calls, no error) keeps the Turn going. */
function guardResponseHook(options, fields, hook) {
    return async (input) => {
        if (!isFinalResponse(input.message))
            return undefined;
        try {
            const decision = await hook(input);
            return decision?.type === 'followUp' ? decision : undefined;
        }
        catch (error) {
            log(options.logger, 'warn', 'product response hook failed', {
                ...fields,
                error: describeUnknownError(error),
            });
            return undefined;
        }
    };
}
function log(logger, level, message, fields) {
    try {
        logger?.[level]?.(fields, message);
    }
    catch {
        // A failing logger cannot report itself; the request must not depend on it.
    }
}
//# sourceMappingURL=product-request-hooks.js.map