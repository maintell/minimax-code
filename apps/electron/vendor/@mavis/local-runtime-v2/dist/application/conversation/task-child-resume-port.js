import { DESKTOP_SUBAGENT_CONCURRENCY_REJECTION, } from '../../service/turn-system/index.js';
import { ApplicationError } from './errors.js';
import { WorkspaceInitialSnapshotGateError, } from './workspace-snapshot-gate.js';
export const SUBAGENT_CONCURRENCY_LIMIT_STREAM_KEY = 'local_subagent_concurrency_limit';
/** Shown in the child Session; `limit` is the owner's configured child-Agent cap. */
export function subagentConcurrencyLimitMessage(limit) {
    return limit === undefined
        ? 'The main session is already at its subagent concurrency limit. Wait for one of them to finish, then continue.'
        : `The main session already has ${String(limit)} subagents running. Wait for one of them to finish, then continue.`;
}
/** The 409 every entry that has a client to answer raises for the owner's cap. */
export function subagentConcurrencyLimitError(limit) {
    return new ApplicationError(409, SUBAGENT_CONCURRENCY_LIMIT_STREAM_KEY, subagentConcurrencyLimitMessage(limit));
}
/** The rejection shape every entry hands its transport; one mapping, three entries. */
export function taskChildResumeRejection(decision) {
    return {
        accepted: false,
        reason: decision.reason,
        active: decision.active,
        limit: decision.limit,
    };
}
/** The same rejection, rebuilt from an admission rejection that carries no decision. */
function taskChildConcurrencyRejection(occupancy) {
    return {
        accepted: false,
        reason: 'subagent-concurrency-limit',
        ...(occupancy ? { active: occupancy.active, limit: occupancy.limit } : {}),
    };
}
/**
 * The provenance sources that carry the user's own input: a composer or
 * `POST /queue` message (`api`), including a slash-triggered review request
 * (`code_review`) and the composer steer fallback, which reuses the send's
 * provenance.
 *
 * Exported for the queue receipts (`sourceMessageId`), which keep this narrower
 * question: they ask only about the queue item's own source, never about the
 * batch members, so a machine message riding along in a requeued batch cannot
 * make an ordinary queue dispatch lose its receipt. Taking a round over as a
 * resumed task is the wider question, and it does read the members.
 */
export function isUserProvenanceSource(source) {
    return source === 'api' || source === 'code_review';
}
/**
 * True when this delivery carries the user's own input, and may therefore open an
 * appended round of its own; every other producer keeps today's behavior, where
 * its round belongs to no task.
 *
 * The batch members decide, not the queue item's own `source`. A steering batch
 * requeued at the Turn's exit boundary is written back as `api` unless every
 * member was a Mini App message (`steering-requeue.ts`), while each member keeps
 * its real producer in `provenance.source`. Without the members, a machine
 * message that merely rode along in such a batch — another Session's
 * `communication` send, a questionnaire answer — would be taken over as the
 * user's own continuation. One member that is not the user's is enough to keep
 * today's behavior. A batch-less item falls back to its own source.
 */
export function isUserTaskChildResumeSource(input) {
    if (!isUserProvenanceSource(input.source))
        return false;
    return (input.batch?.members ?? []).every((member) => isUserProvenanceSource(member.provenance.source));
}
/**
 * An activated delivery owns the round and reports through the binding; anything
 * else joined a running Turn or never started one, so the claim is released. Both
 * steer shapes and the side-message delivery normalize to this one outcome before
 * it is judged, so the rule lives here rather than in each entry.
 */
export async function settleTaskChildRound(binding, outcome) {
    if (!binding)
        return;
    if (outcome.activated) {
        binding.registerCompletion({
            turnId: outcome.activated.turnId,
            completion: outcome.activated.completion,
        });
        return;
    }
    await binding.fail(new Error(`Task child round did not activate a Turn: ${outcome.instead}`));
}
/** The round a steer result activated, if it activated one. */
export function activatedSteer(result) {
    return result.delivered && result.mode === 'activated'
        ? { turnId: result.turnId, completion: result.completion }
        : undefined;
}
/**
 * The product surface for an admission transaction that rejected the round on
 * the owner's child-Agent cap. Every other reason keeps its own mapping, and
 * the occupancy is read while the claim is still held, because a rejection
 * carries none of its own.
 */
export async function taskChildConcurrencyRejectionFor(port, sessionId, reason) {
    if (reason !== DESKTOP_SUBAGENT_CONCURRENCY_REJECTION)
        return undefined;
    return taskChildConcurrencyRejection(await port?.readConcurrencyOccupancy({ childSessionId: sessionId }));
}
/**
 * The pre-delivery accept every entry that can activate a bound round shares:
 * the task row is persisted first, so a row that cannot be written rejects the
 * admission outright, then the stream reservation binds and the workspace
 * snapshot gate runs. A steered delivery joins a running Turn and creates no
 * row, so only the reservation binds.
 */
export function createTaskChildResumePreDelivery(input) {
    return {
        accept: async ({ mode, turnId }) => {
            // Only an activation opens a round of its own; a steered delivery joins
            // the running Turn and must create no task row.
            if (mode === 'activated')
                await input.binding?.accept(turnId);
            input.reservation.bindTurn(turnId);
            if (mode !== 'activated' || !input.workspaceGate)
                return;
            try {
                await input.workspaceGate.prepareForSessionStart(input.sessionId);
            }
            catch (cause) {
                throw new WorkspaceInitialSnapshotGateError({ cause });
            }
        },
    };
}
/**
 * The one rule for which Turn id a submission admits. An appended round owns
 * its identity, so it overrides whatever the caller asked for; without a
 * binding the caller's request stands. Every entry goes through here so the
 * rule can change in one place. The binding's identity already accounts for a
 * client-supplied Turn id, which is why this stays a plain override.
 */
export function taskChildResumeRequestedTurnId(binding, requestedTurnId) {
    if (binding)
        return { requestedTurnId: binding.turnId };
    return requestedTurnId ? { requestedTurnId } : {};
}
//# sourceMappingURL=task-child-resume-port.js.map