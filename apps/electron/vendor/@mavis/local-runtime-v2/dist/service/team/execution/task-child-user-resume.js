import { createBackgroundTaskId, isTerminalTaskStatus, } from '../../../infra/legacy-db/background-task-contracts.js';
import { precheckTaskConcurrency, readTaskOccupancy, taskTurnId, } from '../../background-bash/index.js';
import { isDirectTaskChildSession } from './direct-task-child.js';
import { findOwnerSubagentTask, openAppendActivation, requestedAgentNameOf, } from './local-task-append-lifecycle.js';
/**
 * Turns a user action in a finished task child Session into the same appended
 * round `task_append` opens for the owner model, so the round is owned by the
 * main Session, appears in its task list, stops with `task_stop` and reports
 * back through the existing background delivery.
 *
 * It lives next to `local-task-append-lifecycle.ts` because it reuses that
 * activation path rather than restating it; only the caller differs.
 */
export function createTaskChildUserResume(ports) {
    const host = ports.host;
    return {
        prepare: async ({ childSessionId, requestedTurnId }) => {
            // Every precondition, including "this child is idle", resolves here, so
            // no entry has to read the active Turn a second time.
            const sourceTask = await readResumableSourceTask(ports, childSessionId, requestedTurnId);
            if (!sourceTask)
                return { kind: 'skip' };
            const ownerSessionId = sourceTask.ownerSessionId;
            // The same judgement `task` and `task_append` make, including its log line.
            const precheck = await precheckTaskConcurrency({
                conversation: host.runtimeConversation,
                parentSessionId: ownerSessionId,
                requestedAgentName: requestedAgentNameOf(sourceTask),
                entry: 'task-child-user-resume',
            });
            if (precheck) {
                return {
                    kind: 'rejected',
                    reason: 'subagent-concurrency-limit',
                    active: precheck.occupancy.active,
                    limit: precheck.occupancy.limit,
                };
            }
            return {
                kind: 'resume',
                binding: createResumeBinding({
                    ports,
                    sourceTask,
                    ownerSessionId,
                    childSessionId,
                    ...(requestedTurnId ? { requestedTurnId } : {}),
                }),
            };
        },
    };
}
/**
 * The owner's live child-Agent occupancy for a task child Session. An admission
 * transaction that already rejected a round has no occupancy of its own, so the
 * entries read it here to report the cap. Undefined for anything that is not a
 * live direct task child, and when occupancy cannot be read.
 */
export async function readTaskChildOwnerOccupancy(host, childSessionId) {
    const child = await readSession(host, childSessionId);
    const ownerSessionId = resumableChildOwner(child);
    if (!ownerSessionId)
        return undefined;
    return await readTaskOccupancy(host.runtimeConversation, ownerSessionId);
}
/**
 * Every precondition of the appended round, resolved to the task row the round
 * continues from. Undefined means at least one precondition is unmet and the
 * caller must keep today's behavior.
 */
async function readResumableSourceTask(ports, childSessionId, requestedTurnId) {
    const child = await readSession(ports.host, childSessionId);
    const ownerSessionId = resumableChildOwner(child);
    if (!ownerSessionId)
        return undefined;
    if (!(await ownerAcceptsAppends(ports, ownerSessionId)))
        return undefined;
    // A child that still holds a running Turn keeps today's behavior: the user's
    // input joins that Turn instead of opening a round of its own. This is the
    // only read of it — no entry asks a second time — and it is asked before any
    // task row is read, so a message sent into a running child costs no owner
    // scan at all.
    if (await ports.hasActiveTurn(childSessionId))
        return undefined;
    const { source: sourceTask, acceptedRound } = await readChildTaskFacts(ports.host, ownerSessionId, childSessionId, requestedTurnId);
    // This exact Turn was already admitted once, so the send is a retry whose
    // first response was lost. Opening a second round for it would double the
    // work, and reporting the owner's cap instead would answer a request that
    // never needed a slot: the entry's own duplicate check is what has to answer,
    // and it can only do that if this decision stays out of its way.
    if (acceptedRound)
        return undefined;
    if (!sourceTask)
        return undefined;
    if (isTerminalTaskStatus(sourceTask.status))
        return sourceTask;
    // Otherwise the row may only be behind its round, and waiting for it here
    // would deadlock: the queue dispatches from inside the settlement hook that
    // the terminal write itself waits on, because the Turn outcome resolves after
    // `afterSettlement`, which awaits the queue drain. "No active Turn" alone is
    // too weak though — a first round still queued behind a non-immediate
    // admission has none either. The child's own Turn record settles it.
    return (await roundSettled(ports, childSessionId, sourceTask)) ? sourceTask : undefined;
}
/**
 * True when the child's newest Turn is this task's own round and has completed.
 * The repository settlement commits before the settlement hook dispatches the
 * queue, so a completed Turn of this exact `subTurnId` means the round is over
 * and only its terminal row has yet to be written. Anything else — a Turn that
 * never started, a different round, or an inspection that cannot answer — keeps
 * today's behavior.
 */
async function roundSettled(ports, childSessionId, sourceTask) {
    const subTurnId = sourceTask.metadata?.subTurnId;
    if (typeof subTurnId !== 'string' || !subTurnId)
        return false;
    let latest;
    try {
        latest = await ports.readLatestTurnActivity?.(childSessionId);
    }
    catch {
        return false;
    }
    if (!latest)
        return false;
    return latest.turnId === subTurnId && latest.completedAtMs !== undefined;
}
/** The owner Session of a child that is a live direct task child; undefined for anything else. */
function resumableChildOwner(child) {
    if (!child || child.archived)
        return undefined;
    if (!isDirectTaskChildSession(child))
        return undefined;
    return child.parentSessionId ?? undefined;
}
async function ownerAcceptsAppends(ports, ownerSessionId) {
    const owner = await readSession(ports.host, ownerSessionId);
    if (!owner || owner.archived)
        return false;
    return ports.isSessionDeleting?.(ownerSessionId) !== true;
}
async function readSession(host, sessionId) {
    try {
        return await host.getSessionById(sessionId);
    }
    catch {
        // An unreadable Session is not a resumable one; today's behavior still applies.
        return undefined;
    }
}
/**
 * One descending pass over this child's rows, answering both questions the
 * decision asks of them: which row the next round continues from, and whether
 * this exact Turn was already accepted. Both are properties of the same row —
 * the child's newest one — so the predicate reports its match as soon as it
 * reaches it and the pass ends there, normally inside the first page.
 *
 * The resend test deliberately looks at that newest row only. A retry whose
 * response was lost happens right after its round was accepted, so the row that
 * recorded `requestedTurnId` is still the child's newest one. Matching older
 * rows instead would make the predicate scan every page of the owner's subagent
 * rows on every idle send, and each page re-reads and re-sorts them all. Once
 * later rounds have run, an older match no longer proves this send is that
 * retry: the worst case is that it falls through to the concurrency precheck,
 * and submit / steer still reject the duplicate themselves — `accept` only runs
 * after admission passed — so no second row can be created.
 *
 * A row the admission transaction rejected is skipped for both: it never held a
 * round, so chaining the next one onto it would point `parentTaskId` and
 * `resumed_from` at an empty task, and it is no proof that a round was accepted.
 */
async function readChildTaskFacts(host, ownerSessionId, childSessionId, requestedTurnId) {
    const facts = {};
    await findOwnerSubagentTask(host, ownerSessionId, (task) => {
        if (task.metadata?.childSessionId !== childSessionId)
            return false;
        if (task.metadata?.admissionRejected === true)
            return false;
        facts.source ??= task;
        if (requestedTurnId !== undefined && task.metadata?.subTurnId === requestedTurnId) {
            facts.acceptedRound = task;
        }
        return true;
    });
    return facts;
}
function createResumeBinding(input) {
    const { ports, sourceTask, ownerSessionId, childSessionId, requestedTurnId } = input;
    const taskId = createBackgroundTaskId();
    // The client already registered browser context, replay receipts and UI state
    // under its own Turn id, so that id is the one this round admits; only an entry
    // without one (the continue button) gets the server-owned `turn_task_bg_` form.
    const turnId = requestedTurnId ?? taskTurnId(taskId);
    // Claim, row and terminal write are the shared append activation; this binding
    // only maps the activated Turn back to it and projects the Turn result.
    const activation = openAppendActivation({
        host: ports.host,
        taskId,
        turnId,
        sourceTask,
        childSessionId,
        ownerSessionId,
        appendInitiator: 'user',
    });
    return {
        taskId,
        turnId,
        childSessionId,
        ownerSessionId,
        sourceTaskId: sourceTask.taskId,
        accept: async (acceptedTurnId) => {
            // Only the exact Turn this binding owns; a client-supplied id carries no
            // `turn_task_bg_` prefix to decode, so nothing is reverse-mapped here.
            if (acceptedTurnId !== turnId) {
                throw new Error(`Task child resume could not map the activated Turn back to a task: ${acceptedTurnId}`);
            }
            await activation.accept();
        },
        registerCompletion: ({ turnId: settledTurnId, completion }) => {
            activation.registerCompletion({
                turnId: settledTurnId,
                completion: projectTurnResult({
                    ports,
                    childSessionId,
                    turnId: settledTurnId,
                    completion,
                }),
            });
        },
        fail: (error, options) => activation.fail(error, {
            ...(options?.delivery ? { delivery: options.delivery } : {}),
            ...(options?.admissionRejected ? { admissionRejected: true } : {}),
        }),
    };
}
/**
 * The same `ConversationTurnResult` an ingress steer resolves, rebuilt from the
 * Turn outcome plus the child's committed messages, so the shared append
 * completion writer stays the only place that projects a task result.
 */
function projectTurnResult(input) {
    return (async () => {
        const outcome = await input.completion;
        let messages = [];
        try {
            messages = await input.ports.listTurnMessages({
                sessionId: input.childSessionId,
                turnId: input.turnId,
            });
        }
        catch {
            // The Turn outcome still decides the task status; only its text is lost.
            messages = [];
        }
        const savedPtcScripts = outcome.committedFacts?.savedPtcScripts?.map((script) => ({
            path: script.path,
            scope: script.scope,
            ...(script.description ? { description: script.description } : {}),
            overwritten: script.overwritten,
        }));
        const error = outcomeError(outcome);
        return {
            turnId: input.turnId,
            status: outcome.status,
            messages,
            ...(error === undefined ? {} : { error }),
            ...(savedPtcScripts?.length ? { committedFacts: { savedPtcScripts } } : {}),
        };
    })();
}
function outcomeError(outcome) {
    if (outcome.status === 'failed') {
        return outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    }
    if (outcome.status === 'aborted')
        return outcome.reason;
    return undefined;
}
//# sourceMappingURL=task-child-user-resume.js.map