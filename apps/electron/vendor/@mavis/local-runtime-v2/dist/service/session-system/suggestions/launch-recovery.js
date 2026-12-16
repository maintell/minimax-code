import { and, eq } from 'drizzle-orm';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { queueItems } from '../../../infra/db/schema/queue.js';
import { turnIngressClientRequests } from '../../../infra/db/schema/turn.js';
/** The session an earlier attempt created for this card, if its response was lost. */
export function findSuggestionSession(db, purpose) {
    return db
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.purpose, purpose))
        .get()?.id;
}
/**
 * Which of these sessions already admitted the card's message. A queue row may have been consumed,
 * so durable ingress is checked too. Only committed facts count; this never creates work.
 */
export function findAdmittedSuggestionTarget(db, requestId, sessionIds) {
    return sessionIds.find((sessionId) => db
        .select({ id: queueItems.itemId })
        .from(queueItems)
        .where(and(eq(queueItems.sessionId, sessionId), eq(queueItems.clientRequestId, requestId)))
        .get() ||
        db
            .select({ id: turnIngressClientRequests.turnId })
            .from(turnIngressClientRequests)
            .where(and(eq(turnIngressClientRequests.sessionId, sessionId), eq(turnIngressClientRequests.clientRequestId, requestId)))
            .get());
}
//# sourceMappingURL=launch-recovery.js.map