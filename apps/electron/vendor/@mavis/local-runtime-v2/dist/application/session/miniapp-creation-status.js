import { RuntimeEventStatus, RuntimeEventType } from '@mavis/agent-core/protocol';
import { SessionStatusView } from '@mavis/thrift-gen/generated/desktop-service/types';
export function observeEvent(event, outcome) {
    // ConversationApplication emits SessionStreamFrameView, including v2 session_status frames.
    const status = event.type === 'session_status'
        ? event.session_status?.type
        : (event.payload?.status ?? event.status);
    const wasWaiting = outcome.waiting;
    // Legacy SSE agent_message frames also use type 2; only Runtime events carry payload.
    if ((event.type === RuntimeEventType.ACTION_REQUIRED && event.payload !== undefined) ||
        [RuntimeEventStatus.WAITING_ACTION, 'waiting_action'].includes(status))
        outcome.waiting = true;
    if ([RuntimeEventStatus.RUNNING, 'running', 'started'].includes(status))
        outcome.waiting = false;
    if ([RuntimeEventStatus.COMPLETED, 'completed', 'finished'].includes(status))
        outcome.completed = true;
    if ([RuntimeEventStatus.FAILED, 'failed', 'error'].includes(status))
        outcome.failed = true;
    if ([RuntimeEventStatus.ABORTED, 'aborted', 'interrupted'].includes(status))
        outcome.aborted = true;
    return wasWaiting !== outcome.waiting;
}
/** The status the stream alone decided; `undefined` when plugin state or the pending question still matter. */
export function settledStatus(outcome) {
    if (outcome.failed)
        return 'failed';
    if (outcome.aborted)
        return 'interrupted';
    return undefined;
}
/**
 * The status a finished turn leaves on the record, and whether the stream told us how it ended.
 * A settled stream (failure, abort) decides on its own; otherwise the plugin state and the
 * pending question decide. An iterator that exhausted without a terminal frame leaves
 * `interrupted` as a repair of the record: a guess about a session whose real state is unknown,
 * not an event. Status and observedness come from one reading of the outcome so they cannot
 * drift apart.
 */
export function buildStatus(installed, outcome) {
    const settled = settledStatus(outcome);
    if (settled)
        return { status: settled, observed: true };
    if (outcome.waiting)
        return { status: 'waiting', observed: true };
    if (installed && outcome.completed)
        return { status: 'ready', observed: true };
    if (outcome.completed)
        return { status: 'waiting', observed: true };
    return { status: 'interrupted', observed: false };
}
export function stoppedCreationStatus(status) {
    if (status === SessionStatusView.Error)
        return 'failed';
    if (status === SessionStatusView.Abort)
        return 'interrupted';
    return undefined;
}
//# sourceMappingURL=miniapp-creation-status.js.map