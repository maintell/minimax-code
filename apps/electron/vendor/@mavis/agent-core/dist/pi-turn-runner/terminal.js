import { ProtocolErrorCode } from '@mavis/protocol';
import { classifyLLMErrorToCode, toLLMProtocolClassification, } from '@mavis/shared/llm-error-classifier';
export const NON_PLATFORM_TURN_FAILURE_KINDS = [
    'reply_loop',
    'content_filter',
    'content_review',
    'empty_response',
    'length',
];
const NON_PLATFORM_LLM_METRIC_KINDS = new Set([
    'reply_loop',
    'content_filter',
    'empty_response',
    'length',
]);
export function toNonPlatformTurnFailureKind(metricKind) {
    return metricKind !== undefined && NON_PLATFORM_LLM_METRIC_KINDS.has(metricKind)
        ? metricKind
        : undefined;
}
function failureKindDetails(failureKind) {
    return JSON.stringify({ failure_kind: failureKind });
}
export function contentReviewFailureReason(message) {
    return {
        kind: 'failed',
        message,
        error: {
            code: ProtocolErrorCode.INTERNAL_ERROR,
            message,
            details: failureKindDetails('content_review'),
        },
    };
}
/**
 * Exported alias for unit testing — the LLM-error classify branch is
 * significant enough to merit a focused regression test.
 */
export function _computeFailureTerminationReasonForTest(runError) {
    return failureReason(runError);
}
export function failureReason(runError, normalized, failureKind) {
    const message = runError ?? 'pi-turn-runner: unknown failure';
    const projected = normalized ? toLLMProtocolClassification(normalized) : null;
    const classified = projected
        ? { status_code: projected.code, message: projected.message ?? message }
        : classifyLLMErrorToCode(message);
    if (classified !== null) {
        const protocolError = {
            code: classified.status_code,
            message: classified.message,
            ...(failureKind ? { details: failureKindDetails(failureKind) } : {}),
        };
        return { kind: 'failed', message: classified.message, error: protocolError };
    }
    if (failureKind) {
        return {
            kind: 'failed',
            message,
            error: {
                code: ProtocolErrorCode.INTERNAL_ERROR,
                message,
                details: failureKindDetails(failureKind),
            },
        };
    }
    return { kind: 'failed', message };
}
//# sourceMappingURL=terminal.js.map