import { isMiniAppAgentFailureRetryable, isMiniAppAgentFailureCode, toMiniAppAgentFailureCode, isMiniAppAgentBusyReason } from "@mavis/shared/miniapp-surface";
import { getCategoryLogger } from "../utils/logger";
/**
 * Every failure Main answers carries `retryable`: the runtime's flag when the error had one, else
 * the shared default (only `runtime_unavailable` is retryable).
 */
export const failure = (code, detail = {}) => ({
    ok: false,
    code,
    ...(code === 'busy' && detail.reason ? { reason: detail.reason } : {}),
    retryable: isMiniAppAgentFailureRetryable({ code, retryable: detail.retryable }),
});

export function captureTabCaller(manager, event) {
    const source = manager.captureMiniAppComposerSource(event.sender, event.senderFrame);
    if (!source)
        return null;
    return {
        pluginId: source.pluginId,
        runId: source.runId,
        ...(source.sessionId ? { hostSessionId: source.sessionId } : {}),
    };
}
/**
 * Runs a short page request that may wait for the user, aborting it when its page closes,
 * sleeps or navigates away; nothing is left waiting for a page that is gone.
 */
export async function untilPageEnds(manager, page, call) {
    const controller = new AbortController();
    const stopWatching = manager.observeMiniAppPageEnd(page, () => controller.abort());
    try {
        return await call(controller.signal);
    }
    finally {
        stopWatching();
    }
}
/**
 * Recognised codes are expected outcomes. Anything else (a Main or broker bug, a lost port) is
 * still reported as `result_unknown`, since the request may have applied, but is logged.
 */
export function toFailureCode(error, context) {
    if (error instanceof Error && error.name === 'AbortError')
        return 'cancelled';
    const code = error && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
    if (isMiniAppAgentFailureCode(code))
        return code;
    const mapped = toMiniAppAgentFailureCode(code);
    if (mapped)
        return mapped;
    getCategoryLogger('main').warn('miniapp_agent_unexpected_failure', {
        pluginId: context.pluginId,
        method: context.method,
        errorName: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : undefined,
    });
    return 'result_unknown';
}
/**
 * The failure a broker error settles as. A `busy` keeps the runtime's reason (carried by the
 * broker error as `busyReason`); `retryable` is the runtime `MiniAppAgentError.retryable` the
 * broker carried.
 */
export function toFailure(error, context) {
    const code = toFailureCode(error, context);
    if (!error || typeof error !== 'object')
        return (0, failure)(code);
    const { busyReason, retryable } = error;
    return (0, failure)(code, {
        ...(isMiniAppAgentBusyReason(busyReason) ? { reason: busyReason } : {}),
        ...(typeof retryable === 'boolean' ? { retryable } : {}),
    });
}
