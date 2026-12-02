/**
 * Pi turn runner boundary types.
 *
 * These are explicit per-turn contracts owned by `pi-turn-runner`. They
 * describe the model, event writer, user message, and tool configuration
 * supplied to `PiTurnRunner.runTurn(...)`; hosts may own event identity when
 * Pi attempts and native tools must share one logical-Turn sequence.
 */
/** Spreads `agentKind` into a turn input only when the host classified it. */
export function agentKindField(agentKind) {
    return agentKind ? { agentKind } : {};
}
/** Spreads `wake` into a turn input only when the host classified it. */
export function wakeField(wake) {
    return wake ? { wake } : {};
}
export function normalizeAbortSource(value) {
    switch (value) {
        case 'user_stop':
        case 'session_leave':
        case 'agent_interrupt':
        case 'immediate_send':
        case 'input_safety':
        case 'output_safety':
        case 'lifecycle':
        case 'abort_requested':
        case 'lease_stale':
            return value;
        default:
            return 'unknown';
    }
}
/**
 * Whether an abort stops a run to yield it: a later run of the same Turn
 * continues it, so it is no cancellation. The host aborts such a run with an
 * Error of this name (`TurnYieldStop` in harness turn-yield-control.ts).
 */
export function isRunYieldAbort(reason) {
    return reason instanceof Error && reason.name === 'TurnYieldStop';
}
//# sourceMappingURL=types.js.map