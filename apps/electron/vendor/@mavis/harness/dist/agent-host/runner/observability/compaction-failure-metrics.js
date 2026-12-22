import { incrementMetric, } from '@mavis/shared/local-runtime-logging/metric-registry';
const FAILURE_ERROR_CODE_LABELS = {
    INVALID_HISTORY: 'invalid_history',
    INVALID_CHECKPOINT: 'invalid_checkpoint',
    CHECKPOINT_PROVIDER_FAILED: 'checkpoint_provider_failed',
    COMPACTION_INPUT_TOO_LARGE: 'compaction_input_too_large',
    COMPACTION_MODEL_UNAVAILABLE: 'compaction_model_unavailable',
    POST_ADMISSION_FAILED: 'post_admission_failed',
    COMPACTION_ABORTED: 'compaction_aborted',
    UNKNOWN_ERROR: 'unknown_error',
};
/**
 * `compact_failure_total{trigger,outcome,error_code}`: failed and aborted compactions by
 * stable failure code, counted beside `compact_outcome_total`. It lives in a concrete
 * adapter because the engine kernel and compaction orchestration core may not reach the
 * metric registry, which owns the definition.
 */
export function reportCompactionFailureBestEffort(metrics, input) {
    incrementMetric(metrics, 'compact_failure_total', 1, {
        trigger: input.trigger,
        outcome: input.outcome,
        error_code: FAILURE_ERROR_CODE_LABELS[input.errorCode],
    });
}
//# sourceMappingURL=compaction-failure-metrics.js.map