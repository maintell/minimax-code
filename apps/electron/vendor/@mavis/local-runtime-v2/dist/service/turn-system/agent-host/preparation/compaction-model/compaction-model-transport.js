import { composeStreamFn, recordPiLLMCallMetrics, withLLMRetry, withTurnRequestPhase, } from '@mavis/agent-core/pi-turn-runner';
/** The compaction-scoped transport for the dedicated model's requests. */
export function compactionStreamFn(metricsClient, request, resolved) {
    return withTurnRequestPhase(withLLMRetry(composeStreamFn(resolved), {
        sessionId: request.sessionId,
        turnId: request.turnId,
        scope: 'compaction',
        ...(resolved.callLifecycle ? { lifecycle: resolved.callLifecycle } : {}),
        onCallSettled: (event) => recordPiLLMCallMetrics(metricsClient, 'compact', event, resolved.route),
    }), () => 'compaction', resolved.turnPhaseHeader);
}
//# sourceMappingURL=compaction-model-transport.js.map