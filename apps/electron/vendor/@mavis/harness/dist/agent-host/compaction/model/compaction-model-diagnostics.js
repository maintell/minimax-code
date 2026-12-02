/**
 * The decision record of one compaction. Log-only: the counter lives in
 * `runner/observability/compaction-model-metrics.ts`, because a registry name may only be
 * reported through `incrementMetric` and only a concrete adapter may reach `@mavis/shared`.
 */
/** One compaction's model decision; content-free apart from the two model keys. */
export function logCompactionModelSelectedBestEffort(logger, input) {
    try {
        logger?.info?.({
            event: 'context_compaction_model_selected',
            session_id: input.context.sessionId,
            turn_id: input.context.turnId,
            turn_sequence: input.context.turnSequence,
            attempt_id: input.attemptId,
            phase: input.phase,
            mode: input.mode,
            use: input.use,
            reason: input.reason,
            turn_model: input.turnModel,
            ...(input.compactionModel === undefined ? {} : { compaction_model: input.compactionModel }),
            ...(input.idleMs === undefined ? {} : { idle_ms: input.idleMs }),
            ttl_ms: input.ttlMs,
            ttl_source: input.ttlSource,
            request_shape: input.requestShape,
        }, '[local-runtime-v2] context compaction model selected');
    }
    catch {
        // Engineering diagnostics must never change the compaction outcome.
    }
}
//# sourceMappingURL=compaction-model-diagnostics.js.map