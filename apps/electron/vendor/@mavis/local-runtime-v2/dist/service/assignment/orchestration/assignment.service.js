import { taskInstruction, closureReason } from '../task-input.js';
import path from 'node:path';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from '../../peer-runtime/index.js';
import { checkedAssignmentModel, checkComputerUseGrant, checkPreCreateRequirements, compensateClosedQuestions, prepareCloseQuestionsHook, resolveToolOverrideModel, saveComputerUseGrant, takeoverLocalOriginal, takeoverOriginal, } from '../permission/task-preparation.js';
import { isManagedAssignmentSession, resolveAssignmentTaskSession } from '../boundary/index.js';
import { createRuntimeSessionId, isRemoteAssignment } from '../../session-system/index.js';
import { parseSshProjectReference } from '../remote/remote-path.js';
import { AssignmentQueue } from './assignment-queue.js';
import { AssignmentWorkspace } from './assignment-workspace.js';
import { enrichSummaryItem } from './report-assets.adapter.js';
import { heldByBackground, stopHeldRound } from './status.service.js';
import { taskAttachmentPaths, turnUserAttachmentPaths, } from '../../../infra/conversation/dispatch-attachments.js';
import { assertAcceptableConclusion, assertBunnyAssigner, coded, refuseSend, } from '../state/assignment-refusals.js';
import { approvalKeyOf, containingProject, projectDirectoryOf, } from './execution-location.js';
import { assertTaskLimit, assignerSessionOf, cancelSpaceTasksBeforeSoftDelete, listAssignmentPage, listDispatchedTasks, sortTasksByDispatchOrder, } from '../dispatched-tasks.js';
import { readReviewTarget } from '../review-target-reader.js';
import { buildFollowUpAssignment, remoteDispatchAttachments, computeRemoteStatusFields, finishRemoteTakeover, remoteApprovalKeyForSession, requireRemoteCoordinator, requireRemoteSessionView, } from '../remote/remote-assignment-helpers.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { ASSIGNMENT_ERROR } from '../../coordinator-text/index.js';
import { ASSIGNMENT_SEND_REASONS, isAssignedByBunny, } from '../../session-system/index.js';
import { acceptedWith, deliverableCount, deliveredArtifacts, spaceLinkOf, } from '../contracts.js';
import { endedOpenRound, reviewFailed, stalled } from '../state/assignment-status-facts.js';
import { createdAssignment, makeAssignment } from '../state/origin-routing.js';
import { verdictStatus } from '../verdict/verdict-gate.js';
import { prepareConclusion, } from '../state/conclusion-facts.js';
import { AssignmentVerdictWiring } from '../verdict/verdict-wiring.js';
import * as textReview from '../text-review/task-text.js';
function validateSendReason(reason) {
    if (reason !== undefined && !ASSIGNMENT_SEND_REASONS.includes(reason))
        throw new Error('reason must be one of rework, supplement, decision');
}
export class AssignmentService {
    options;
    mark;
    activity;
    reports;
    creates = new Map();
    operation = Promise.resolve();
    /** Only used inside `serialize()`; see {@link AssignmentQueue}. */
    queue;
    workspace;
    constructor(options, mark = () => { }, activity, reports) {
        this.options = options;
        this.mark = mark;
        this.activity = activity;
        this.reports = reports;
        this.workspace = new AssignmentWorkspace(this.options);
        this.queue = new AssignmentQueue(options, {
            require: (id) => this.require(id),
            origin: (caller) => this.origin(caller, 'create'),
            mark: (id) => this.mark(id),
            reportFailed: (signal) => this.reports?.ended(signal, 'failed'),
        });
        this.verdictWiring = new AssignmentVerdictWiring({
            options: this.options,
            serialize: (run) => this.serialize(run),
            require: (id) => this.requireAnyTarget(id),
            requireSummaryAssignment: (task, caller) => this.requireSummaryAssignment(task, caller),
            mark: (id) => this.mark(id),
            verdictRecorded: (id, verdict) => this.reports?.verdictRecorded(id, verdict),
        });
    }
    async serialize(run) {
        const previous = this.operation;
        let release;
        this.operation = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await run();
        }
        finally {
            release();
        }
    }
    /** Every verdict write and every conclusion write; see verdict/verdict-wiring.ts. */
    verdictWiring;
    startVerdictReview(input) {
        return this.verdictWiring.startVerdictReview(input);
    }
    recordVerdict(input) {
        return this.verdictWiring.recordVerdict(input);
    }
    recordReviewerVerdict(input) {
        return this.verdictWiring.recordReviewerVerdict(input);
    }
    abandonVerdictReview(input) {
        return this.verdictWiring.abandonVerdictReview(input);
    }
    claimVerdict(input) {
        return this.verdictWiring.claimVerdict(input);
    }
    /** Explicit user-facing conclusions; reading a report or sending rework never calls this. */
    async summarize(input) {
        const caller = await this.require(input.callerSessionId);
        if (caller.agentName !== BUNNY_AGENT_NAME)
            throw new Error('Only Bunny can summarize tasks');
        if (!input.items.length)
            throw new Error('At least one task conclusion is required');
        const ports = {
            requireTask: (sessionId) => this.requireAnyTarget(sessionId),
            requireAssignment: (task) => this.requireSummaryAssignment(task, caller),
            conclusionBlock: (assignment) => this.verdictWiring.conclusionBlock(assignment),
            stoppedReviewBlock: (assignment, userAskedRecheck) => this.verdictWiring.stoppedReviewBlock(assignment, userAskedRecheck),
            facts: this.options.facts,
        };
        const ids = new Set();
        const prepared = [];
        for (const item of input.items) {
            assertAcceptableConclusion(item, ids);
            ids.add(item.sessionId);
            prepared.push(await prepareConclusion(ports, item));
        }
        // Every item is validated first, so a rejected batch changes nothing.
        const running = prepared
            .filter((entry) => entry.backgroundRunning)
            .map((entry) => entry.result.sessionId);
        if (running.length > 0)
            throw coded(`These tasks still have background work running: ${running.join(', ')}. ` +
                'Wait for it to finish, then conclude them.', 'ASSIGNMENT_BACKGROUND_RUNNING');
        await textReview.withholdRefusedConclusions(this.options.writeReview?.summary, prepared);
        await this.verdictWiring.recordConclusions(prepared.map((entry) => entry.result), new Set(prepared.filter((entry) => entry.gated).map((entry) => entry.result.sessionId)), caller.sessionId);
        if (this.options.remote) {
            for (const entry of prepared) {
                const sid = entry.result.sessionId;
                const assignment = await this.options.tasks.get(sid);
                if (isRemoteAssignment(assignment) && assignment?.completion?.state === 'completed') {
                    await this.options.remote.notifyRemoteCompleted(sid, assignment);
                }
            }
        }
        const items = await Promise.all(prepared.map((entry) => enrichSummaryItem(this.options, entry)));
        // No session messages or delivery receipts are mutated here.
        return { items };
    }
    async requireSummaryAssignment(task, caller) {
        const assignment = await this.options.tasks.get(task.sessionId);
        if (!isAssignedByBunny(assignment) ||
            (assignment.assignerSessionId !== caller.sessionId &&
                (!assignment.assignerWasRoot ||
                    caller.sessionId !== (await this.options.agents.currentRoot(BUNNY_AGENT_NAME)))))
            throw new Error('Only the assigner or its current root can summarize this task');
        return assignment;
    }
    async setCompletion(request) {
        const input = await textReview.withWritableReason(this.options.writeReview, request);
        const existing = await this.options.tasks.get(input.sessionId);
        if (isRemoteAssignment(existing) && this.options.remote) {
            return this.setRemoteCompletion(input);
        }
        return this.serialize(async () => {
            const target = await this.require(input.sessionId);
            const assignment = await this.closable(target.sessionId, input);
            // A queued start never ran; anything else must really stop before it is closed.
            if (input.state === 'cancelled' && !assignment.pendingStart)
                await this.stopForCancel(target.sessionId, `assignment_cancel_by_${input.by}`);
            const closed = await this.options.tasks.close(target.sessionId, {
                state: input.state,
                by: input.by,
                at: this.options.nowMs(),
                reason: closureReason(input),
                ...(input.summary !== undefined ? { summary: input.summary } : {}),
                // A task closed as done keeps what it delivered; a cancelled one is not a result.
                ...(input.state === 'completed'
                    ? await deliveredArtifacts(this.options.assets, target.sessionId)
                    : {}),
            });
            const updated = closed && (await this.options.sessions.get(target.sessionId));
            if (!closed || !updated)
                throw new Error('Assignment target was deleted');
            this.queue.closed(target.sessionId);
            this.mark(target.sessionId);
            await this.queue.startPending();
            return this.status(updated, closed);
        });
    }
    cancelTasksForSpaceSoftDelete(spaceId, actor, abortTimeoutMs = 5_000) {
        return cancelSpaceTasksBeforeSoftDelete({
            options: this.options,
            spaceId,
            closedBy: actor === 'bunny' ? 'assigner' : 'user',
            abortTimeoutMs,
            dropQueued: (id) => this.dropQueued(id),
            stopRound: async (id, initiator) => {
                await this.stopRound(id, initiator);
            },
            serialize: (fn) => this.serialize(fn),
            onTaskClosed: (id) => {
                this.queue.closed(id);
                this.mark(id);
            },
            startPendingQueue: () => this.queue.startPending(),
        });
    }
    notifyTasksMoved(sessionIds) {
        for (const sessionId of sessionIds)
            this.mark(sessionId);
    }
    /** Closes a task whose round went quiet with work still hanging (`reason: 'stalled'`), freeing its slot. */
    closeHung(input) {
        return this.serialize(async () => {
            const assignment = await this.options.tasks.get(input.sessionId);
            if (!assignment || assignment.completion)
                return;
            // Best effort: stop the hung round so it cannot keep working after its slot is reused.
            // A stop that itself hangs or fails must not keep the slot, so the close goes ahead.
            try {
                await this.stopRound(input.sessionId, 'assignment_stalled');
            }
            catch {
                // A failed stop must not keep the slot; the close goes ahead.
            }
            const closed = await this.options.tasks.close(input.sessionId, {
                state: 'completed',
                by: 'assigner',
                at: this.options.nowMs(),
                reason: 'stalled',
                summary: input.detail,
                ...(await deliveredArtifacts(this.options.assets, input.sessionId)),
            });
            if (!closed)
                return;
            this.queue.closed(input.sessionId);
            this.mark(input.sessionId);
            await this.queue.startPending();
        });
    }
    async closable(sessionId, input) {
        const assignment = await this.options.tasks.get(sessionId);
        if (!assignment)
            throw new Error('Session has no assignment');
        if (input.by === 'assigner' &&
            input.callerSessionId !== assignment.assignerSessionId &&
            input.callerSessionId !==
                (await this.options.agents.currentRoot(assignment.assignerAgentName)))
            throw new Error('Only the assigner or its current root can close this assignment');
        return assignment;
    }
    /** Stops a task's round as a user stop does; `initiator` only tells telemetry who asked. */
    stopRound(sessionId, initiator) {
        const { ingress } = this.options.conversation;
        return ingress.interruptTurn({ sessionId, reason: 'user_stop', initiator });
    }
    /** Drops waiting messages and stops the running turn before a cancellation closes the task. */
    async stopForCancel(sessionId, initiator, pending = {
        message: ASSIGNMENT_ERROR.cancelPending,
        code: 'ASSIGNMENT_CANCEL_PENDING',
    }) {
        await this.dropQueued(sessionId);
        const stopped = await this.stopRound(sessionId, initiator);
        if (stopped.status === 'abort-timeout')
            throw coded(pending.message, pending.code);
        // Messages queued while the turn was stopping.
        await this.dropQueued(sessionId);
    }
    /** A successor stays in its original's space unless Bunny names another. */
    successorSpace(named, original) {
        if (named !== undefined || !original)
            return named;
        return this.options.worklines.sessionSpace(original.sessionId);
    }
    /**
     * Stops the original so the two tasks never run at once; a queued one never
     * ran. Caller releases the claimed location on failure.
     */
    async stopTakenOver(original) {
        if (!original)
            return;
        if (!original.assignment.pendingStart)
            await this.stopForCancel(original.sessionId, 'assignment_takeover', {
                message: ASSIGNMENT_ERROR.takeoverPending,
                code: 'ASSIGNMENT_TAKEOVER_PENDING',
            });
        this.queue.closed(original.sessionId);
    }
    async closeTakenOver(original, successorSessionId) {
        if (!original)
            return;
        const closed = await this.options.tasks.close(original.sessionId, {
            state: 'taken_over',
            by: 'assigner',
            at: this.options.nowMs(),
            reason: 'taken_over',
            successorSessionId,
        });
        if (!closed)
            throw new Error(`Assignment target was deleted: ${original.sessionId}`);
        this.mark(original.sessionId);
    }
    /** Stops a task's running round, or the background work alone keeping it running (R5.6). */
    async stop(input) {
        const existing = await this.options.tasks.get(input.sessionId);
        if (isRemoteAssignment(existing) && this.options.remote) {
            await this.requireAssigner(input.callerSessionId);
            if (!isAssignedByBunny(existing))
                throw coded(ASSIGNMENT_ERROR.stopNotOwned, 'ASSIGNMENT_NOT_OWNED');
            if (existing.completion)
                throw coded(ASSIGNMENT_ERROR.stopClosed, 'ASSIGNMENT_CLOSED');
            if (existing.pendingStart)
                throw coded(ASSIGNMENT_ERROR.stopQueued, 'ASSIGNMENT_QUEUED');
            await this.options.remote.stopRemote(input.sessionId, existing);
            const session = await this.options.remote.facts.getSessionView(input.sessionId, existing);
            if (!session)
                throw new Error(`Session is missing or archived: ${input.sessionId}`);
            this.mark(input.sessionId);
            return this.status(session, existing);
        }
        return this.serialize(async () => {
            await this.requireAssigner(input.callerSessionId);
            const target = await this.require(input.sessionId);
            const assignment = await this.options.tasks.get(target.sessionId);
            if (!isAssignedByBunny(assignment))
                throw coded(ASSIGNMENT_ERROR.stopNotOwned, 'ASSIGNMENT_NOT_OWNED');
            if (assignment.completion)
                throw coded(ASSIGNMENT_ERROR.stopClosed, 'ASSIGNMENT_CLOSED');
            if (assignment.pendingStart)
                throw coded(ASSIGNMENT_ERROR.stopQueued, 'ASSIGNMENT_QUEUED');
            const held = await heldByBackground(this.options.facts, target);
            const { status } = await this.stopRound(target.sessionId, 'assignment_stop');
            const ran = status !== 'not-running' && status !== 'turn-mismatch';
            if (!ran && !held)
                throw coded(ASSIGNMENT_ERROR.stopNotRunning, 'ASSIGNMENT_NOT_RUNNING');
            if (!ran)
                await stopHeldRound(this.options, target.sessionId, this.reports);
            this.mark(target.sessionId);
            return this.status((await this.options.sessions.get(target.sessionId)) ?? target);
        });
    }
    async dropQueued(sessionId) {
        const ingress = this.options.conversation.ingress;
        for (const item of await ingress.listQueued(sessionId))
            if (item.status === 'queued')
                await ingress.cancelQueued(sessionId, item.itemId);
    }
    /**
     * The only automatic way back to open work: a real turn started in the task,
     * by the assigner, a queued message or the user typing in it. The task runs
     * again and shows so; a review in progress is superseded by the new round.
     * A closure recorded after this turn started is a later decision and is
     * kept, and a cancelled task stays closed.
     */
    started(sessionId, startedAt = this.options.nowMs(), turnId) {
        return this.serialize(async () => {
            // Inside the lock so a release queued for the previous turn cannot mark
            // the running turn terminal again.
            this.queue.turnStarted(sessionId);
            const target = await resolveAssignmentTaskSession(this.options, sessionId);
            if (!target || target.archived)
                return;
            if (await this.options.tasks.reopen(sessionId, startedAt, turnId))
                this.mark(sessionId);
        });
    }
    /**
     * The terminal event reaches subscribers before the Turn's end is committed,
     * so a state read for it can still see the admitted Turn; read again once
     * the Turn has settled. A coordinator that just settled takes its held reports.
     */
    turnSettled(sessionId, turnId) {
        this.mark(sessionId);
        this.reports?.settled(sessionId, turnId);
    }
    release(sessionId) {
        return this.serialize(async () => {
            const assignment = await this.options.tasks.get(sessionId);
            if (!assignment || !(await resolveAssignmentTaskSession(this.options, sessionId, assignment)))
                return;
            this.queue.ended(sessionId);
            await this.queue.startPending();
        });
    }
    /**
     * The task now waits for the user's approval or answer and gives up its
     * slot. Its turn resumes after the reply without passing admission again.
     */
    waiting(sessionId) {
        return this.serialize(async () => {
            if (!(await this.options.tasks.get(sessionId)))
                return;
            await this.queue.startPending();
        });
    }
    ready() {
        return this.serialize(() => this.queue.startPending());
    }
    /**
     * Auto-resumes a restart-interrupted open task via system-level turn continuation (at most once
     * per assignment `assignedAt`), respecting global concurrency slots. Returns `fallback` when
     * the task is ineligible, out of retry budget, or continuation is rejected so the caller can
     * report the interruption to Bunny instead.
     */
    continueAfterRestart(sessionId) {
        return this.serialize(() => this.queue.continueAfterRestart(sessionId));
    }
    async close() {
        await this.operation;
    }
    /**
     * A create from `assignment_create`. Resolves an explicit temporary `model` / `effort` against
     * the enabled catalog before pre-write review and Session creation. A takeover follows
     * the same selection rules as a new task, without inheriting the previous task's model.
     */
    async createFromTool(input) {
        const { model: namedModel, effort: namedEffort, ...rest } = input;
        if (namedModel === undefined && namedEffort === undefined)
            return this.create(rest);
        const caller = await this.requireAssigner(rest.callerSessionId);
        const replayed = await this.workspace.replay(rest);
        if (replayed)
            return replayed;
        const resolved = await resolveToolOverrideModel(this.options, caller, {
            model: namedModel,
            effort: namedEffort,
        });
        return this.create({ ...rest, ...resolved });
    }
    /** The project an assignment tool dispatches into, by its own name and arguments. */
    async resolveAssignmentProject(callerSessionId, toolName, args) {
        if (toolName === 'assignment_create') {
            const project = Reflect.get(args, 'project');
            if (project !== undefined && typeof project !== 'string')
                throw new Error('Invalid project');
            if (parseSshProjectReference(project)) {
                return requireRemoteCoordinator(this.options.remote).resolveApprovalProject(project);
            }
            const target = await this.workspace.executionProject(project);
            return target?.projectDir ?? 'default';
        }
        return toolName === 'assignment_send' ? this.sendProject(callerSessionId, args) : undefined;
    }
    async sendProject(callerSessionId, args) {
        const id = Reflect.get(args, 'session_id');
        if (id === 'me' || id === callerSessionId)
            return undefined;
        if (typeof id !== 'string')
            throw new Error('session_id is required');
        const remoteKey = await remoteApprovalKeyForSession(this.options, id);
        if (remoteKey)
            return remoteKey;
        const target = await this.require(id);
        if (target.isDefaultWorkspace)
            return 'default';
        if (target.projectWorkspaceDir)
            return approvalKeyOf(target.projectWorkspaceDir, await this.candidateProjectDirs());
        const dir = target.runLocation?.parentRepoDir ?? target.workspaceDir;
        // The same scope its create was approved under: the project containing the task.
        return (await containingProject(await this.candidateProjectDirs(), dir))?.projectDir ?? dir;
    }
    async prepareSend(input) {
        const target = await this.requireAnyTarget(input.sessionId);
        await this.requireAssigner(input.callerSessionId);
        const task = await this.options.tasks.get(target.sessionId);
        if (!isAssignedByBunny(task))
            throw new Error('Bunny can only send to its own assignments');
        validateSendReason(input.reason);
        // Saved before the message is admitted, so the round it starts already has the tools. A
        // send that is then rejected keeps the selection: the user granted it either way.
        if (input.computerUse) {
            if (isRemoteAssignment(task))
                throw new Error('Computer Use is unavailable for SSH assignments');
            await checkComputerUseGrant(this.options.computerUseGrants, input.computerUse, target.title ?? '', target.agentName);
            await saveComputerUseGrant(this.options.computerUseGrants, target.sessionId);
        }
        const { assignment, origin, previous } = await this.assign(input.callerSessionId, input.sessionId, {
            reportBack: true,
            reason: input.reason,
            ...(input.callerTurnId ? { callerTurnId: input.callerTurnId } : {}),
            ...(input.originChannel ? { originChannel: input.originChannel } : {}),
        });
        return {
            origin,
            reportBack: true,
            title: target.title ?? '',
            projectName: target.isDefaultWorkspace
                ? 'default'
                : path.basename(projectDirectoryOf(target)),
            /** Undo this send's assignment when its message was never admitted. */
            rollback: () => this.restoreAssignment(input.sessionId, previous, assignment),
        };
    }
    /**
     * The assignment is written before delivery so a fast start and finish
     * already report to the new assigner. When delivery is then rejected, the
     * previous assignment comes back (with any report it was still owed),
     * unless something newer replaced this one in between. A closure recorded
     * meanwhile is kept.
     */
    restoreAssignment(sessionId, previous, applied) {
        return this.serialize(async () => {
            if (await this.options.tasks.restore(sessionId, applied, previous))
                this.mark(sessionId);
        });
    }
    async create(input) {
        await this.requireAssigner(input.callerSessionId); // before any review or read of a reply
        const replayed = await this.workspace.replay(input); // a retried dispatch gets its task back unreviewed
        if (replayed)
            return replayed;
        return textReview.assertCreateInputWritable(this.options.writeReview, input, async () => {
            const key = input.requestId && JSON.stringify([input.callerSessionId, input.requestId]);
            const current = key ? this.creates.get(key) : undefined;
            if (current)
                return { ...(await current), reused: true };
            const operation = this.queuedCreate(input);
            if (key)
                this.creates.set(key, operation);
            try {
                return await operation;
            }
            finally {
                if (key)
                    this.creates.delete(key);
            }
        });
    }
    /** The checked task's reply is reviewed outside the write queue, as the create's fields are. */
    async queuedCreate(input) {
        const { reviewOf } = input;
        if (reviewOf && this.options.worklines.isDeletedSpaceTask?.(reviewOf.sessionId)) {
            throw new Error(`Session is missing or archived: ${reviewOf.sessionId}`);
        }
        const target = reviewOf && (await readReviewTarget(this.options, { ...input, reviewOf }));
        const project = parseSshProjectReference(input.project);
        return project
            ? this.createRemoteSession(input, target || undefined, project.runtimeId)
            : this.serialize(() => this.createSession(input, target));
    }
    projects() {
        return this.workspace.projects();
    }
    candidateProjectDirs() {
        return this.workspace.candidateProjectDirs();
    }
    project(project) {
        return this.workspace.project(project);
    }
    /** A follow-up round for one of Bunny's tasks, written before its message is delivered. */
    async assign(callerSessionId, targetId, send) {
        return this.serialize(async () => {
            const caller = await this.requireAssigner(callerSessionId);
            await this.requireAnyTarget(targetId);
            const current = await this.options.tasks.get(targetId);
            refuseSend(current);
            // Follow-up sends bypass admission. Preparing a send does not resume work:
            // keep its closure until the message is consumed and session.start is published.
            const assignment = buildFollowUpAssignment(makeAssignment(this.options.nowMs, caller, { via: 'send', reportBack: send.reportBack }), current, send.originChannel);
            if (!(await this.options.tasks.reassign(targetId, assignment, {
                ...(send.reason ? { reason: send.reason } : {}),
                ...(send.callerTurnId ? { dispatchTurnId: send.callerTurnId } : {}),
            })))
                throw new Error('Assignment target was deleted');
            this.mark(targetId);
            return { assignment, origin: await this.origin(caller, 'send'), previous: current };
        });
    }
    /**
     * Open tasks come first, newest assigned first, then closed tasks by the same order, so a
     * bounded list never drops an open task for a newer closed one.
     */
    async list(agentName, limit = 50) {
        assertTaskLimit(limit);
        const assigned = sortTasksByDispatchOrder(await this.options.tasks.list({ archived: false, assignerAgentName: agentName })).slice(0, limit);
        const statuses = await Promise.all(assigned.map(async ({ sessionId, assignment }) => {
            const session = (await this.options.sessions.get(sessionId)) ??
                (isRemoteAssignment(assignment)
                    ? await this.options.remote?.facts.getSessionView(sessionId, assignment)
                    : undefined);
            return session && !session.archived ? this.status(session, assignment) : undefined;
        }));
        return statuses.filter((status) => status !== undefined);
    }
    page(agentName, input) {
        return listAssignmentPage(this.options, agentName, input, (session, assignment) => this.status(session, assignment));
    }
    /**
     * Review counts for `turnId`: total tasks reviewed (live `assignment.review` plus
     * `review.finished` history cleared by `closeReviewed`), and still-open reviews that
     * `finishReview` would close if this Turn finished now.
     */
    async reviewRoundCounts(sessionId, turnId) {
        const reviewed = new Set();
        let openReviewCount = 0;
        for (const task of await this.options.tasks.list({ reviewSessionId: sessionId })) {
            if (task.assignment.review?.turnId !== turnId)
                continue;
            reviewed.add(task.sessionId);
            if (task.assignment.completion)
                continue;
            if (await this.closesOnTurnEnd(task.sessionId))
                openReviewCount += 1;
        }
        for (const id of await this.options.tasks.reviewedTaskIds(turnId))
            reviewed.add(id);
        return { reviewedTaskCount: reviewed.size, openReviewCount };
    }
    /**
     * Whether `finishReview` would close this task's review when its reviewer's Turn ends.
     * It declines a task whose own round no longer reads as completed, and a Session that is
     * gone from the main database closes nothing.
     */
    async closesOnTurnEnd(taskSessionId) {
        const session = await resolveAssignmentTaskSession(this.options, taskSessionId);
        if (!session)
            return false;
        return (await this.options.facts.status(session)).state === 'completed';
    }
    async reviewedTaskCount(sessionId, turnId) {
        return (await this.reviewRoundCounts(sessionId, turnId)).reviewedTaskCount;
    }
    /** Marks a coordinator Turn as having consumed a mid-turn steered user message. */
    noteUserSteering(turn) {
        this.reports?.noteUserSteering?.(turn);
    }
    /** Tasks linked by the authoritative assignment graph, including parentless Sessions. */
    async assignerSessionOf(sessionId) {
        return assignerSessionOf(this.options.tasks, sessionId);
    }
    /** @see listDispatchedTasks — the read itself lives beside the other pure graph reads. */
    async listDispatched(assignerSessionIds, limit = 200) {
        return listDispatchedTasks(this.options, assignerSessionIds, limit);
    }
    /** Pass `assignment` when the caller already read it from the task graph. */
    async status(session, known) {
        const assignment = known === undefined ? await this.options.tasks.get(session.sessionId) : (known ?? undefined);
        const status = await this.options.facts.status(session);
        const remoteFields = computeRemoteStatusFields(this.options.remote, session, assignment);
        return {
            ...status,
            session,
            ...(assignment ? { assignment } : {}),
            worklineId: this.options.worklines.sessionSpace(session.sessionId),
            artifactCount: await deliverableCount(this.options.assets, session.sessionId, assignment, session.workspaceDir),
            ...remoteFields,
            ...(assignment?.pendingStart ? { state: 'queued' } : {}),
            ...reviewFailed(status.state, assignment),
            ...this.reportPending(session.sessionId, status.state, assignment),
            ...this.reviewing(session.sessionId, status.state, assignment),
            ...verdictStatus(assignment),
            ...(!assignment?.pendingStart && status.state === 'running'
                ? {
                    activity: await this.activity?.current(session.sessionId),
                    // A question waiting for the user is never a stall.
                    ...(status.pendingQuestionCount
                        ? {}
                        : stalled(this.activity?.stallReason(session.sessionId))),
                }
                : {}),
        };
    }
    /** The round is over but its report has not reached the assigner yet. */
    reportPending(sessionId, state, assignment) {
        const failedBunnyRound = state === 'failed' && isAssignedByBunny(assignment) && !assignment.pendingStart;
        if (assignment?.completion || (state !== 'completed' && !failedBunnyRound))
            return {};
        return this.reports?.awaiting(sessionId) ? { reportPending: true } : {};
    }
    /**
     * Bunny is still checking the round that finished or failed (the status
     * table's 核对中): its report is on the way, a review of the finished round is
     * open, or Bunny's Turn handles the failed round's error. Never once the task
     * is closed, queued, or its review gave up.
     */
    reviewing(sessionId, state, assignment) {
        if (!endedOpenRound(state, assignment))
            return {};
        // A finished round's review is on the task; one that gave up reads as review_failed.
        if (state === 'completed' && (assignment.review || assignment.reviewError))
            return assignment.review ? { reviewing: true } : {};
        return this.reports?.reviewing(sessionId) ? { reviewing: true } : {};
    }
    /**
     * The gate link this dispatch would install, with every check that can refuse it already
     * run, or nothing when the gate is off or this is not a review dispatch.
     *
     * Called before the create touches the disk: a refusal after `stopTakenOver` would leave the
     * task a `takes_over` dispatch named stopped and closed, with nothing to show for it.
     */
    async verdictLinkOf(input, caller, gateOn) {
        if (!input.reviewOf || !gateOn)
            return undefined;
        return {
            reviewOf: input.reviewOf,
            reportKey: await this.verdictWiring.checkVerdictReview(caller, input.reviewOf),
        };
    }
    async createSession(input, target) {
        // Checked before any session or workspace side effect.
        const caller = await this.requireAssigner(input.callerSessionId);
        await checkPreCreateRequirements(this.options, input);
        const existing = await this.workspace.replay(input);
        if (existing)
            return existing;
        const original = await takeoverLocalOriginal(this.options, input.takesOver);
        const sessionId = createRuntimeSessionId();
        const spaceId = await this.workspace.routeSpace(this.successorSpace(input.space, original));
        const model = await checkedAssignmentModel(this.options, input, caller, sessionId);
        // Read once: the gate link and the first message's contract must agree across the awaits.
        const verdictGate = this.verdictWiring.verdictGateOn();
        const verdictLink = await this.verdictLinkOf(input, caller, verdictGate);
        const attachments = await taskAttachmentPaths(input.attachments, input.callerTurnId, (turnId) => this.options.facts.messages(input.callerSessionId, turnId));
        const closeHook = await prepareCloseQuestionsHook(this.options, input, sessionId);
        // Every check that can refuse the create has run: only now touch the disk.
        const location = await this.workspace.executionLocation(input, spaceId, sessionId);
        let session;
        let locationHint;
        let assignment;
        try {
            await this.stopTakenOver(original);
            const queued = await this.queue.isFull();
            const instruction = taskInstruction(input, target, verdictGate);
            assignment = createdAssignment(this.options.nowMs, input, queued, {
                caller,
                attachments,
                instruction,
                takenOver: original?.assignment,
            });
            const created = await this.workspace.recordSession(input, sessionId, location, model);
            session = created;
            ({ session, hint: locationHint } = await this.workspace.enterSubPath(created, location.subPath));
            await this.admitCreatedTaskSession({
                input,
                session,
                assignment,
                spaceId,
                hasProject: Boolean(location.project),
                queued,
                verdictLink,
                original,
                closeHook,
            });
            if (!queued) {
                await this.queue.submit(session, instruction, caller, attachments);
            }
        }
        catch (error) {
            await compensateClosedQuestions(this.options, sessionId, closeHook.receipt());
            await this.workspace.cleanupFailedCreate(session?.sessionId, location.claim);
            throw error;
        }
        this.mark(session.sessionId);
        return acceptedWith(await this.workspace.accepted(session, assignment, false), locationHint, attachments);
    }
    async admitCreatedTaskSession(params) {
        const { input, session, assignment, spaceId, hasProject, queued, verdictLink, original, closeHook, } = params;
        if (input.computerUse) {
            await saveComputerUseGrant(this.options.computerUseGrants, session.sessionId);
        }
        if (this.options.worklines.isActive?.(spaceId) === false)
            await this.workspace.routeSpace(spaceId);
        const queuePosition = queued ? await this.queue.position() : undefined;
        const link = spaceLinkOf(input, spaceId, hasProject, queuePosition);
        await this.options.tasks.openInSpace(session.sessionId, assignment, spaceId, {
            ...link,
            ...(closeHook.inTransaction ? { inTransaction: closeHook.inTransaction } : {}),
        });
        if (verdictLink) {
            await this.verdictWiring.linkVerdictReview(verdictLink.reviewOf, session.sessionId, verdictLink.reportKey);
        }
        await this.closeTakenOver(original, session.sessionId);
    }
    /**
     * Only Bunny's own conversations assign tasks; every task row is written for
     * one of them. Bunny's task tree has two levels: a task, even one run by the
     * Bunny agent, never assigns further work; its own sub-agents stay available.
     */
    async requireAssigner(callerSessionId) {
        const caller = await this.require(callerSessionId);
        const isTask = await isManagedAssignmentSession(this.options, caller.sessionId);
        assertBunnyAssigner(caller, isTask, BUNNY_AGENT_NAME);
        return caller;
    }
    async origin(caller, via) {
        return {
            assignment: {
                assignerSessionId: caller.sessionId,
                assignerAgentName: caller.agentName,
                assignerDisplayName: await this.options.agents.displayName(caller.agentName),
                via,
            },
        };
    }
    /** Sends a follow-up message to an open remote SSH task; rolls back the ledger on failure. */
    async sendRemote(input) {
        const remote = requireRemoteCoordinator(this.options.remote);
        const prepared = await this.prepareSend({
            ...(input.computerUse ? { computerUse: input.computerUse } : {}),
            callerSessionId: input.callerSessionId,
            sessionId: input.sessionId,
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.callerTurnId ? { callerTurnId: input.callerTurnId } : {}),
            ...(input.originChannel ? { originChannel: input.originChannel } : {}),
        });
        const assignment = await this.options.tasks.get(input.sessionId);
        if (!assignment) {
            await prepared.rollback();
            throw new Error(`Assignment missing: ${input.sessionId}`);
        }
        try {
            const sent = await remote.sendRemote({
                sessionId: input.sessionId,
                assignment,
                content: input.content,
                delivery: input.delivery,
                idempotencyKey: input.idempotencyKey,
                signal: input.signal,
                ...(input.attachmentPaths?.length
                    ? {
                        attachmentPaths: input.attachmentPaths,
                        userAttached: await turnUserAttachmentPaths(input.callerTurnId, (turnId) => this.options.facts.messages(input.callerSessionId, turnId)),
                    }
                    : {}),
            });
            return { ...sent, title: prepared.title };
        }
        catch (error) {
            if (error instanceof PeerRuntimeError && error.code === PEER_RUNTIME_ERROR_CODES.DISPATCH_UNCONFIRMED)
                throw error;
            await prepared.rollback();
            throw error;
        }
    }
    async createRemoteSession(input, target, runtimeId) {
        if (input.computerUse)
            throw new Error('Computer Use is unavailable for SSH assignments');
        const remote = requireRemoteCoordinator(this.options.remote);
        // 建连可能等待 SSH 授权。期间本机任务仍要能停止、取消和出队。
        await remote.connectForDispatch(runtimeId);
        const phase1 = await this.serialize(async () => {
            const caller = await this.requireAssigner(input.callerSessionId);
            const replayed = await this.workspace.replay(input);
            if (replayed)
                return { replayed };
            const original = await takeoverOriginal(this.options, input.takesOver);
            const spaceId = await this.workspace.routeSpace(this.successorSpace(input.space, original));
            const spaces = await this.options.worklines.list();
            const spaceName = spaces.find((s) => s.id === spaceId)?.name;
            const queued = await this.queue.isFull();
            const verdictGate = this.verdictWiring.verdictGateOn();
            const verdictLink = await this.verdictLinkOf(input, caller, verdictGate);
            const instruction = taskInstruction(input, target, verdictGate);
            const files = await remoteDispatchAttachments(this.options.facts, input);
            const model = await checkedAssignmentModel(this.options, input, caller);
            const reserved = await remote.prepareDispatch({
                caller,
                input,
                spaceId,
                ...(spaceName ? { spaceName } : {}),
                instruction,
                ...files,
                queued,
                queuePosition: queued ? await this.queue.position() : undefined,
                ...(model ? { model } : {}),
                ...(original ? { takenOver: original } : {}),
            });
            if (verdictLink) {
                await this.verdictWiring.linkVerdictReview(verdictLink.reviewOf, reserved.sessionId, verdictLink.reportKey);
            }
            if (original?.assignment.pendingStart) {
                await this.closeTakenOver(original, reserved.sessionId);
                return { reserved };
            }
            return { reserved, original };
        });
        if (phase1.replayed)
            return phase1.replayed;
        const { reserved, original } = phase1;
        if (original) {
            await finishRemoteTakeover(remote, original, reserved, () => this.serialize(async () => {
                await this.closeTakenOver(original, reserved.sessionId);
                this.queue.closed(original.sessionId);
                await this.queue.startPending();
            }));
        }
        return reserved.dispatch();
    }
    async setRemoteCompletion(input) {
        const remote = this.options.remote;
        const existing = await this.closable(input.sessionId, input);
        if (input.state === 'cancelled' && !existing.pendingStart) {
            // Online stop/cancel on SSH host must succeed before writing cancelled to local ledger.
            await remote.closeRemoteBeforeLedger(input.sessionId, existing, 'cancelled');
        }
        const closed = await this.serialize(async () => {
            const current = await this.closable(input.sessionId, input);
            if (current.assignerSessionId !== existing.assignerSessionId ||
                current.assignedAt !== existing.assignedAt ||
                current.executorRuntimeId !== existing.executorRuntimeId ||
                (existing.pendingStart && !current.pendingStart))
                throw new Error('SSH assignment changed while closing');
            const updated = await this.options.tasks.close(input.sessionId, {
                state: input.state,
                by: input.by,
                at: this.options.nowMs(),
                reason: closureReason(input),
                ...(input.summary !== undefined ? { summary: input.summary } : {}),
                ...(input.state === 'completed'
                    ? await deliveredArtifacts(this.options.assets, input.sessionId)
                    : {}),
            });
            if (!updated)
                throw new Error('Assignment target was deleted');
            this.queue.closed(input.sessionId);
            this.mark(input.sessionId);
            await this.queue.startPending();
            return updated;
        });
        if (input.state === 'completed') {
            await remote.notifyRemoteCompleted(input.sessionId, closed);
        }
        const session = await requireRemoteSessionView(this.options.remote, input.sessionId, closed);
        return this.status(session, closed);
    }
    async requireAnyTarget(sessionId) {
        const existing = await this.options.tasks.get(sessionId);
        if (isRemoteAssignment(existing) && this.options.remote) {
            return requireRemoteSessionView(this.options.remote, sessionId, existing);
        }
        return this.require(sessionId);
    }
    async require(id) {
        if (this.options.worklines.isDeletedSpaceTask?.(id)) {
            throw new Error(`Session is missing or archived: ${id}`);
        }
        const session = await this.options.sessions.get(id);
        if (!session || session.archived)
            throw new Error(`Session is missing or archived: ${id}`);
        return session;
    }
}
//# sourceMappingURL=assignment.service.js.map