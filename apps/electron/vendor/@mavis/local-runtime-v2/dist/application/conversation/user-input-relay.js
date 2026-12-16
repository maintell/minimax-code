/**
 * The user's own message handed to the host's user-input inbox, which runs the rest of a
 * conversation entry (event-driven spec 5), and the identity each kind of submission is written
 * down under.
 */
import { randomUUID } from 'node:crypto';
import { acceptsUserInput, runUserInput, submittedRequest, } from '../../service/session-system/index.js';
/**
 * Runs the rest of an entry for one user message: through the host's user-input inbox when the
 * Session is one it takes (a coordinator's main conversation), else at once. The request goes
 * down as submitted, every field (spec 2.4); the entry's answer or error comes back unchanged.
 */
export function runUserMessage(inbox, submission, entry) {
    const { sessionId, dedupeKey, request } = submission;
    if (!acceptsUserInput(inbox, sessionId))
        return entry();
    return runUserInput(inbox, [
        {
            kind: 'user_message',
            targetSessionId: sessionId,
            dedupeKey,
            payload: submittedRequest(request),
        },
    ], entry);
}
/**
 * The identity of one submitted message (spec 5.1): the Turn the client asked for is the only
 * handle it repeats a submission with, so a resubmission of the same text and Turn writes no
 * second event. Without one, the submission is its own identity.
 */
export function userMessageDedupeKey(req) {
    return `user_message:${req.id}:turn:${req.turnId ?? randomUUID()}`;
}
/** A queued message's identity is the client request id the queue API takes (spec 5.1). */
export function queuedDedupeKey(req) {
    return `user_message:${req.id}:queue:${req.clientRequestId ?? randomUUID()}`;
}
/**
 * Sending a queued message now: the queue item is what the user sent, so sending the same item
 * again is a repeat. Sending the queue head names no item, and each such send is its own.
 */
export function queuedSendDedupeKey(req) {
    return `user_message:${req.id}:now:${req.queueItemId ?? randomUUID()}`;
}
//# sourceMappingURL=user-input-relay.js.map