/**
 * The user's own input as a coordinator's inbox sees it (event-driven phase one, spec 5): a
 * message, a questionnaire answer or an approval result to a coordinator's main conversation is
 * written down first, and the inbox's Worker runs the rest of the entry that received it, in that
 * Session's order, handing back what it answered.
 *
 * A neutral port: the generic entries below never name a coordinator and never read its store. A
 * host without one binds nothing, and every input keeps the path it had before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
/** The three inputs that stop at the inbox first (spec 5.1). */
export const USER_INPUT_KINDS = [
    'user_message',
    'questionnaire_answer',
    'approval_result',
];
/** A transport token a chat context carries: never written down with the request. */
const TOKEN_FIELDS = new Set(['contextToken']);
/**
 * The request an entry received, every field as submitted (spec 2.4), as plain data: a field that
 * holds no data (a function, a signal) and a chat context's transport token stay out.
 */
export function submittedRequest(request) {
    const copied = JSON.parse(JSON.stringify(request, (field, value) => TOKEN_FIELDS.has(field) ? undefined : value));
    return typeof copied === 'object' && copied !== null && !Array.isArray(copied)
        ? copied
        : {};
}
/**
 * Whether the inbox takes a Session's input. A judgement that fails takes nothing: the entry runs
 * as before there was an inbox, so no other Session's input can fail because of it (spec 9.1).
 */
export function acceptsUserInput(inbox, sessionId) {
    if (!inbox)
        return false;
    try {
        return inbox.accepts(sessionId);
    }
    catch {
        return false;
    }
}
/** Where the entry running for a user input now reports the Turn that input starts. */
const startedTurns = new AsyncLocalStorage();
/**
 * Runs an entry for a user input, hearing each Turn it starts with that input or queues it to run
 * as (event-driven spec 8.2). Only what the entry reports before it returns counts: work it leaves
 * running afterwards reports nothing.
 */
export async function hearStartedTurns(report, entry) {
    let open = true;
    try {
        return await startedTurns.run((sessionId, turnId) => {
            if (open)
                report(sessionId, turnId);
        }, entry);
    }
    finally {
        open = false;
    }
}
/**
 * The entry running for a user input started a Turn with it, or queued it to run as this Turn
 * (spec 8.2); joining a running Turn is neither. Outside such an entry nothing happens, and a
 * report never changes what the entry does.
 */
export function reportStartedTurn(sessionId, turnId) {
    try {
        if (turnId)
            startedTurns.getStore()?.(sessionId, turnId);
    }
    catch {
        // Reporting never changes the entry.
    }
}
/** Tells the inbox a Session was stopped; a stop never fails because of it. */
export function stopUserInput(inbox, sessionId) {
    try {
        inbox?.stop?.(sessionId);
    }
    catch {
        // The stop itself stands either way.
    }
}
/**
 * Runs the rest of an entry (`entry`) for its submissions: through the inbox when one of them
 * goes to a Session it accepts, else at once, in the same tick, as before there was an inbox. A
 * host without an inbox, or a Session it does not accept, gets no write, no wait and no read.
 */
export function runUserInput(inbox, submissions, entry) {
    const mine = submissions.filter((submission) => acceptsUserInput(inbox, submission.targetSessionId));
    return !inbox || mine.length === 0 ? entry() : inbox.run(mine, entry);
}
//# sourceMappingURL=user-input-inbox.js.map