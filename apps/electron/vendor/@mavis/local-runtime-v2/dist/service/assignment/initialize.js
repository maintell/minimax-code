import { resolveAssignmentTaskSession } from './boundary/index.js';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import { settleInBackground } from '../../infra/async/settle.js';
import { usesSshDefaultModel } from './permission/task-preparation.js';
import { AssignmentService } from './orchestration/assignment.service.js';
import { AssignmentReportService } from './orchestration/report.service.js';
import { AssignmentUpdateService } from './orchestration/update.service.js';
import { AssignmentActivityService } from './orchestration/activity.service.js';
import { AssignmentStateView } from './state/assignment-state-view.js';
import { findOwningTaskSessionId } from './boundary/session-ancestry.js';
import { AssignmentAttentionWakeService } from './report-inbox/attention-wake.service.js';
import { ClosedTaskBackgroundService } from './closed-task-background.service.js';
import { rememberingAssignmentReviews } from './text-review/memo-gate.js';
import { passedReads, withheldTaskMessages } from './text-review/task-read.js';
import { reviewTaskWrites } from './text-review/guarded-tasks.js';
import { isByokOutboundPair, resolveInDispatchScope } from './text-review/task-text.js';
export function initializeAssignments(input, publishUpdate) {
    // Every assignment service sees only coordinator-owned work, and writes its tasks through the
    // write review: one gate per kind of write, each shared so a text reviewed by a service is not
    // reviewed again.
    const reviews = input.writeReview && rememberingAssignmentReviews(input.writeReview);
    const writeReview = reviews?.writes && withAssignmentByokContext(reviews.writes, input);
    const readReview = reviews && { ...reviews.taskRead, passed: passedReads() };
    const options = {
        ...input,
        events: coordinatorEvents(input),
        ...(writeReview ? { writeReview, tasks: reviewTaskWrites(input.tasks, writeReview) } : {}),
    };
    let updates;
    let service;
    const attentionWake = new AssignmentAttentionWakeService(options);
    const closedTaskBackground = new ClosedTaskBackgroundService(options);
    // Every task change refreshes its live status.
    const changed = (id) => {
        updates.mark(id);
    };
    const reports = new AssignmentReportService(options, changed);
    // `service` is built below; the callback only runs once a round is observed hanging.
    const activity = new AssignmentActivityService(options, changed, (close) => service.closeHung(close));
    // Bunny's materialized task state (spec 9.6), fed by the same projections `assignment.updated` carries.
    const stateView = new AssignmentStateView({
        sessions: { get: (id, assignment) => resolveAssignmentTaskSession(options, id, assignment) },
        tasks: options.tasks,
        status: (session, assignment) => service.status(session, assignment),
        nowMs: options.nowMs,
    });
    service = new AssignmentService(options, changed, activity, reports);
    // The verdict writes live on the assignment service; the report service only reports rounds.
    reports.bindVerdictPort({
        record: (review) => service.recordReviewerVerdict(review),
        abandon: (release) => service.abandonVerdictReview(release),
    });
    reports.bindRestartContinuation((id) => service.continueAfterRestart(id));
    updates = new AssignmentUpdateService({
        sessions: options.sessions,
        tasks: options.tasks,
        ...(options.remote ? { remote: options.remote } : {}),
        status: (session, assignment) => service.status(session, assignment),
        events: options.events,
        publish: (status) => {
            if (options.worklines.isDeletedSpaceTask?.(status.session.sessionId))
                return;
            stateView.observe(status);
            publishUpdate(status);
        },
        logger: options.logger,
    });
    let releasing;
    const release = (id, run) => {
        releasing = (async () => {
            try {
                await run(id);
            }
            catch (error) {
                options.logger.warn({ error }, 'Assignment queue release failed');
            }
        })();
    };
    const extractQuestionDetail = (request) => {
        const req = request;
        return req?.title ?? req?.steps?.[0]?.question;
    };
    const unsubscribe = options.events.subscribe({
        next: (event) => {
            if (event.type === 'session.start')
                settleInBackground((async () => {
                    try {
                        await service.started(event.payload.sessionId, event.timestamp, event.payload.turnId);
                    }
                    catch (error) {
                        options.logger.warn({ error, sessionId: event.payload.sessionId }, 'Assignment resume failed');
                    }
                })());
            if (event.type === 'session.finish' ||
                event.type === 'session.error' ||
                event.type === 'session.abort')
                release(event.payload.sessionId, (id) => service.release(id));
            if (event.type === 'questionnaire.ask') {
                release(event.payload.sessionId, async (id) => {
                    const owner = await findOwningTaskSessionId(options, id);
                    if (!owner)
                        return;
                    await service.waiting(owner);
                    if (event.payload.deliveryReason !== 'recovery') {
                        const detail = extractQuestionDetail(event.payload.request);
                        await attentionWake.notifyWaiting({
                            taskSessionId: owner,
                            requesterSessionId: id,
                            requestId: event.payload.requestId,
                            waitKind: 'answer',
                            ...(detail ? { detail } : {}),
                        });
                    }
                });
            }
            // A subagent waiting for approval blocks the task above it, which then gives up its slot.
            if (event.type === 'permission.ask')
                release(event.payload.sessionId, async (id) => {
                    const owner = await findOwningTaskSessionId(options, id);
                    if (owner) {
                        await service.waiting(owner);
                        const detail = [event.payload.toolName, event.payload.reason]
                            .filter(Boolean)
                            .join(': ');
                        await attentionWake.notifyWaiting({
                            taskSessionId: owner,
                            requesterSessionId: id,
                            requestId: event.payload.requestId,
                            waitKind: 'approval',
                            ...(detail ? { detail } : {}),
                        });
                    }
                });
        },
    });
    return {
        service,
        stateView,
        ingestRemote: (signal) => reports.ingestRemote(signal),
        remoteSlotReleased: (sessionId, state) => state === 'waiting' ? service.waiting(sessionId) : service.release(sessionId),
        remoteTurnStarted: (sessionId, startedAtMs, turnId) => service.started(sessionId, startedAtMs, turnId),
        mark: changed,
        /** Where background results of a closed Bunny task go instead of its Session (6.1). */
        closedTaskBackground,
        /**
         * A page of a task Session, or of a Session under it, as the coordinator reads it: every
         * message whose returned fields the write review refuses is withheld, and one an earlier read
         * let through unchanged is not reviewed again.
         */
        screenTaskMessages: async (taskId, messages, view, callerSessionId) => {
            let byokCaller = false;
            if (callerSessionId !== undefined) {
                try {
                    byokCaller = (await writeReview?.isByokSession?.(callerSessionId)) === true;
                }
                catch {
                    byokCaller = false;
                }
            }
            if (byokCaller)
                return messages;
            return withheldTaskMessages(readReview, taskId, messages, view);
        },
        /**
         * Startup recovery, never readiness: submits work queued before the last
         * shutdown, then recovers Bunny's inbox, which redelivers the wakes the previous
         * process left undelivered.
         */
        recover: async (signal) => {
            if (signal?.aborted)
                return;
            stateView.rebuild();
            await service.ready();
            if (signal?.aborted)
                return;
            await reports.ready();
            if (signal?.aborted)
                return;
            // The inbox's one startup scan: claims of the last process go back, the wakes it left
            // unwritten are written, and every event left open is taken up (event-driven spec 2.15).
            await options.inbox.recover(signal);
        },
        close: async () => {
            unsubscribe();
            await Promise.all([
                activity.close(),
                reports.close(),
                updates.close(),
                service.close(),
                await closedTaskBackground.close(),
                await attentionWake.close(),
                await releasing,
            ]);
        },
    };
}
function withAssignmentByokContext(writes, input) {
    const customDispatch = writes.isByokDispatch;
    let isByokDispatch;
    if (customDispatch) {
        isByokDispatch = async (dispatch) => (await resolveInDispatchScope(async () => {
            try {
                return {
                    modelResolved: false,
                    byok: (await customDispatch(dispatch)) === true,
                };
            }
            catch {
                return { modelResolved: false, byok: false };
            }
        })).byok;
    }
    else if (writes.isByokSession && writes.isByokModel) {
        isByokDispatch = async (dispatch) => (await resolveInDispatchScope(async () => {
            let model = dispatch.model;
            let modelResolved = false;
            const byok = await isByokOutboundPair(writes, dispatch.callerSessionId, async () => {
                try {
                    const caller = dispatch.callerSessionId && (await input.sessions.get(dispatch.callerSessionId));
                    if (!caller)
                        return false;
                    model = input.taskModel
                        ? await input.taskModel(caller.agentName, dispatch.model)
                        : dispatch.model;
                    modelResolved = true;
                    if (usesSshDefaultModel(dispatch, model)) {
                        model = undefined;
                        return false;
                    }
                    return (await writes.isByokModel?.(model)) === true;
                }
                catch {
                    modelResolved = false;
                    return false;
                }
            });
            return { model, modelResolved, byok };
        })).byok;
    }
    return {
        ...writes,
        currentRoot: writes.currentRoot ?? ((agentName) => input.agents.currentRoot(agentName)),
        ...(isByokDispatch ? { isByokDispatch } : {}),
    };
}
/** Approval and question events: a subagent's request belongs to the task above it. */
const REQUEST_EVENTS = new Set([
    'permission.ask',
    'permission.resolved',
    'questionnaire.ask',
    'questionnaire.dismiss',
    'questionnaire.superseded',
    // A v2 skip publishes only this (`dismissedAt` set); it moves held reports on.
    'questionnaire.state',
]);
/**
 * The events of coordinator-owned work, judged without a read: a coordinator
 * Agent's own Sessions (by the roster) and the Sessions holding a task (by the
 * task index). Approval and question events pass for every Session; their
 * handlers find the task in the index before they read the store.
 */
function coordinatorEvents(options) {
    const owned = (event) => {
        if (REQUEST_EVENTS.has(event.type))
            return true;
        const sessionId = Reflect.get(event.payload, 'sessionId');
        if (typeof sessionId !== 'string')
            return false;
        if (options.tasks.assignerOf(sessionId) !== undefined)
            return true;
        const agentName = Reflect.get(event.payload, 'agentName');
        return (typeof agentName === 'string' &&
            isCoordinatorAgent(options.coordinators.coordinationOf(agentName)));
    };
    return {
        subscribe: (subscriber) => options.events.subscribe({
            next: (event) => {
                if (owned(event))
                    subscriber.next(event);
            },
        }),
    };
}
//# sourceMappingURL=initialize.js.map