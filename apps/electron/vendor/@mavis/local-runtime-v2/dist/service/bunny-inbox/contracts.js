/** The event types of phase one (spec 2.7). */
const BUNNY_INBOX_EVENT_TYPES = [
    /** The user sent the main conversation a message. */
    'user_message',
    /** The user answered a questionnaire of the main conversation. */
    'questionnaire_answer',
    /** The user settled an approval request of the main conversation. */
    'approval_result',
    /** A schedule fired into the main conversation. */
    'schedule_fired',
    /** A self-reminder of the main conversation fired. */
    'reminder_fired',
    /** Another Session sent the main conversation a message. */
    'peer_message',
    /** Background tasks for the main conversation ended. */
    'background_task_ended',
    /** A round of a task Session ended: its report to the main conversation. */
    'turn_ended',
    /** A review verdict of a task was recorded. */
    'verdict_recorded',
    /** A Turn of the main conversation ended; the Worker consumes it itself. */
    'main_turn_ended',
    /** A compaction or a context reset of the main conversation ended; the Worker consumes it. */
    'context_settled',
];
/**
 * The idle signals (spec 3.7). The Worker consumes them itself: the events waiting for their
 * Session to go idle become due, then the signal ends done. No model Turn starts for them.
 */
export const BUNNY_IDLE_EVENT_TYPES = [
    'main_turn_ended',
    'context_settled',
];
/** An event the Worker gave up on after its tries ran out; counted once, as an inbox failure. */
export class BunnyInboxGaveUpError extends Error {
    event;
    cause;
    name = 'BunnyInboxGaveUpError';
    code = 'bunny_inbox_gave_up';
    constructor(event, cause) {
        super(`Bunny inbox gave up event ${event.seq} (${event.type}): ${cause instanceof Error ? cause.message : String(cause)}`);
        this.event = event;
        this.cause = cause;
    }
}
//# sourceMappingURL=contracts.js.map