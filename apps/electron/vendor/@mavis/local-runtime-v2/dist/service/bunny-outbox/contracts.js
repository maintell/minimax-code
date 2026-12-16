/**
 * The outlets the outbox dispatches to (spec 6.3), named once: the outlets register under these,
 * and the telemetry labels them from the same names.
 */
export const IM_FINAL_REPLY_OUTLET = 'im.final_reply';
export const DESKTOP_STREAM_OUTLET = 'desktop.stream';
/** Dedupe key of a main-conversation `send_to_user` call record in the outbox (spec 6.1). */
export function outboxMessageKey(call) {
    return `message:${call.sessionId}:${call.turnId}:${call.messageId}:${call.toolCallId}`;
}
/** Dedupe key of a main-conversation Turn's end record in the outbox (spec 6.1, 6.6). */
export function mainTurnEndedKey(turn) {
    return `main_turn_ended:${turn.sessionId}:${turn.turnId}`;
}
/** An outlet failed on a record; counted once, as a dispatch failure. */
export class BunnyOutboxDeliveryError extends Error {
    outlet;
    record;
    cause;
    name = 'BunnyOutboxDeliveryError';
    code = 'bunny_outbox_outlet_failed';
    constructor(outlet, record, cause) {
        super(`Bunny outbox outlet ${outlet} failed record ${record.seq} (${record.kind}): ${cause instanceof Error ? cause.message : String(cause)}`);
        this.outlet = outlet;
        this.record = record;
        this.cause = cause;
    }
}
//# sourceMappingURL=contracts.js.map