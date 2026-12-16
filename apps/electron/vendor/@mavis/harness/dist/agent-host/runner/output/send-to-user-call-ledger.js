/**
 * Which `send_to_user` calls a projected runtime event shows (event-driven spec 6.1).
 *
 * The display projection rewrites a `send_to_user` call into plain assistant text, so the frame
 * that reaches the Session stream names no tool call. The projection notes the calls here under
 * the event's Session and ID, which survive every copy of the event on its way; the Session
 * stream's projection writer takes them as the event's frame passes it. Nothing here changes an
 * event or a frame. Entries no one takes (a blocked event, an ordinary Session) fall out oldest
 * first.
 */
/** Events whose facts are kept until taken. */
const LIMIT = 1_024;
/** @internal Exported only for focused tests. */
export class SendToUserCallLedger {
    facts = new Map();
    note(sessionId, eventId, facts) {
        if (!facts.length)
            return;
        const key = keyOf(sessionId, eventId);
        this.facts.delete(key);
        this.facts.set(key, facts);
        if (this.facts.size > LIMIT)
            this.facts.delete(this.facts.keys().next().value);
    }
    /** The facts noted for an event, once; empty when none were. */
    take(sessionId, eventId) {
        const key = keyOf(sessionId, eventId);
        const facts = this.facts.get(key);
        if (!facts)
            return [];
        this.facts.delete(key);
        return facts;
    }
}
/** The process's ledger: the projection notes into it, the Session stream takes from it. */
export const sendToUserCalls = new SendToUserCallLedger();
function keyOf(sessionId, eventId) {
    return `${sessionId}\0${eventId}`;
}
//# sourceMappingURL=send-to-user-call-ledger.js.map