import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import { settleInBackground } from '../../../infra/async/settle.js';
import { describeDispatchAttachmentRefusals, dispatchAttachments, refusedDispatchAttachments, } from '../../../infra/conversation/dispatch-attachments.js';
import { stoppedByRestart } from '../../session-system/index.js';
import { git } from '../../workspace/index.js';
import { isDirectory, projectStart, releaseExecutionLocation, } from '../orchestration/execution-location.js';
import { findOwningTaskSessionId } from '../boundary/session-ancestry.js';
import { verifiedUserUploads } from '../../../infra/conversation/ssh-user-upload.js';
import { admittedPermissionMode } from '../permission/remote-mode.js';
import { AssignmentExecutorError, createExternalAssignmentPurpose, } from './contract.js';
import { ExternalAssignmentTasksRepository, } from './external-tasks.repo.js';
import { deletePeerMeta, ensureExecutorId, readPeerMeta, writePeerMeta } from './identity.js';
import { AssignmentExecutorOutbox } from './outbox.js';
const CONTINUE_DEDUPE_META_PREFIX = 'continue_dedupe:';
const RESTART_REPORTED_META_PREFIX = 'restart_reported:';
const OUTBOX_TRACKED_EVENTS = new Set([
    'session.start',
    'session.finish',
    'session.error',
    'session.abort',
    'permission.ask',
    'permission.resolved',
    'questionnaire.ask',
    'questionnaire.dismiss',
    'questionnaire.superseded',
    'questionnaire.state',
]);
const CONTINUABLE_STATES = new Set(['running', 'completed']);
/**
 * SSH-host execution endpoint for remote Bunny assignments (plan §4.5, §5.1–5.3).
 *
 * - Does not check this machine's own Bunny enable toggle; opens `bunny.sqlite` lazily on first
 *   incoming `ExecuteAssignment`.
 * - Persists external tasks in `assignment_executor_tasks` (isolated from this machine's Bunny
 *   ledger) and emits reliable, per-coordinator outbox events to `assignment_executor_outbox`.
 * - Generates and persists a stable `executor_id` in `assignment_peer_meta`.
 */
export class ExternalAssignmentExecutor {
    options;
    tasks;
    outbox;
    nowMs;
    unsubscribeEvents;
    inflightContinues = new Map();
    inflightExecutes = new Map();
    closed = false;
    constructor(options) {
        this.options = options;
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.tasks =
            options.externalTasks ??
                new ExternalAssignmentTasksRepository(options.bunnyDb, options.storeGate);
        this.outbox = new AssignmentExecutorOutbox(options.bunnyDb, {
            nowMs: this.nowMs,
            ...options.outboxOptions,
        });
        this.unsubscribeEvents = options.events.subscribe({
            next: (event) => {
                if (this.closed)
                    return;
                if (!OUTBOX_TRACKED_EVENTS.has(event.type))
                    return;
                settleInBackground(this.handleEvent(event));
            },
        });
    }
    /** Ensures the Bunny store can be opened and returns this host's stable executor_id. */
    ensureReadyExecutorId() {
        if (this.options.storeGate) {
            try {
                this.options.storeGate.open();
            }
            catch (error) {
                throw new AssignmentExecutorError('ASSIGNMENT_EXECUTOR_UNAVAILABLE', error instanceof Error ? error.message : 'Bunny store could not be opened', 503);
            }
            if (this.options.storeGate.unavailable !== undefined) {
                throw new AssignmentExecutorError('ASSIGNMENT_EXECUTOR_UNAVAILABLE', this.options.storeGate.unavailable, 503);
            }
        }
        this.tasks.initializeIndex();
        return ensureExecutorId(this.options.bunnyDb);
    }
    async execute(input) {
        const executorId = this.ensureReadyExecutorId();
        const sessionId = input.sessionId.trim();
        if (!sessionId) {
            throw new AssignmentExecutorError('ASSIGNMENT_INVALID_ARGUMENT', 'session_id is required', 400);
        }
        const inflight = this.inflightExecutes.get(sessionId);
        if (inflight) {
            await inflight;
            return this.execute(input);
        }
        // Register before the first read yields so concurrent creates cannot both pass it.
        const run = this.executeOrReplay(input, sessionId, executorId);
        this.inflightExecutes.set(sessionId, run);
        try {
            return await run;
        }
        finally {
            if (this.inflightExecutes.get(sessionId) === run)
                this.inflightExecutes.delete(sessionId);
        }
    }
    async executeOrReplay(input, sessionId, executorId) {
        const existing = await this.tasks.get(sessionId);
        if (!existing)
            return this.executeNew(input, sessionId, executorId);
        if (existing.coordinatorId !== input.coordinator.coordinatorId ||
            existing.coordinator.sessionId !== input.coordinator.sessionId) {
            throw new AssignmentExecutorError('ASSIGNMENT_INVALID_ARGUMENT', 'Session belongs to another coordinator', 409);
        }
        if (existing.state === 'running')
            await this.submitInitial(sessionId);
        return {
            sessionId,
            workspaceDir: existing.workspaceDir,
            runLocation: existing.runLocation,
            reused: true,
            executorId,
        };
    }
    async submitInitial(sessionId) {
        const pending = this.tasks.pendingInitialSubmission(sessionId);
        if (!pending)
            return;
        try {
            await this.options.conversation.ingress.submit(pending);
        }
        catch (error) {
            if (!(error instanceof ConversationTurnRejectedError) ||
                error.sessionId !== sessionId ||
                error.reason !== 'duplicate')
                throw error;
        }
        this.tasks.confirmInitialSubmission(sessionId);
    }
    async continue(input) {
        this.ensureReadyExecutorId();
        const key = continueDedupeKey(input.sessionId, input.idempotencyKey);
        const pending = this.inflightContinues.get(key);
        if (pending) {
            const { turnId } = await pending;
            return { mode: 'duplicate', ...(turnId ? { turnId } : {}) };
        }
        const run = this.continueOnce(input, key);
        this.inflightContinues.set(key, run);
        try {
            return await run;
        }
        finally {
            this.inflightContinues.delete(key);
        }
    }
    async continueOnce(input, dedupeKey) {
        const task = await this.tasks.get(input.sessionId);
        if (!task) {
            throw new AssignmentExecutorError('ASSIGNMENT_NOT_FOUND', `External assignment not found: ${input.sessionId}`, 404);
        }
        if (!CONTINUABLE_STATES.has(task.state)) {
            throw new AssignmentExecutorError('ASSIGNMENT_CLOSED', `External assignment is already closed: ${input.sessionId}`, 409);
        }
        const seen = readPeerMeta(this.options.bunnyDb, dedupeKey);
        if (seen !== undefined) {
            return { mode: 'duplicate', ...(seen ? { turnId: seen } : {}) };
        }
        const session = await this.options.sessions.get(input.sessionId);
        if (!session || session.archived) {
            throw new AssignmentExecutorError('ASSIGNMENT_NOT_FOUND', `External assignment session is missing or archived: ${input.sessionId}`, 404);
        }
        if (input.reminder) {
            this.tasks.updateReminder(input.sessionId, input.reminder);
        }
        const { files: filePaths, directories: dirPaths } = await partitionRemoteAttachments(input.attachmentPaths ?? [], input.userUploadReceipts);
        const attachments = dispatchAttachments(filePaths);
        const content = appendDirectoryAttachmentBlock(input.content, dirPaths);
        const origin = coordinatorOrigin(task.coordinator, 'send');
        const result = await this.deliverContinuation(session, { ...input, content }, attachments, origin);
        writePeerMeta(this.options.bunnyDb, dedupeKey, result.turnId ?? '');
        return result;
    }
    async close(input) {
        this.ensureReadyExecutorId();
        const task = await this.tasks.get(input.sessionId);
        if (!task) {
            throw new AssignmentExecutorError('ASSIGNMENT_NOT_FOUND', `External assignment not found: ${input.sessionId}`, 404);
        }
        if (input.state === 'completed' && !input.interrupt) {
            const session = await this.options.sessions.get(input.sessionId);
            if (session?.status === 'started')
                return { closed: false, interrupted: false };
        }
        let interrupted = false;
        if (input.interrupt) {
            interrupted = await this.interruptSession(input.sessionId, input.state);
        }
        if (task.state === 'running' || (task.state === 'completed' && input.state !== 'completed')) {
            this.tasks.markClosed(input.sessionId, input.state, this.nowMs());
        }
        return { closed: true, interrupted };
    }
    async execution(sessionIds) {
        const executorId = this.ensureReadyExecutorId();
        const executions = [];
        for (const sessionId of sessionIds) {
            const task = await this.tasks.get(sessionId);
            if (!task)
                continue;
            const view = await this.buildExecutionSnapshot(task);
            executions.push(view);
        }
        return { executions, executorId };
    }
    pullEvents(input) {
        const executorId = this.ensureReadyExecutorId();
        const pulled = this.outbox.pull(input.coordinatorId, input.afterSeq, input.limit);
        return { ...pulled, executorId };
    }
    ackEvents(input) {
        this.ensureReadyExecutorId();
        this.outbox.ack(input.coordinatorId, input.upToSeq);
        return { ok: true };
    }
    /** Records background tasks that finished after an external assignment was closed. */
    async recordClosedBackgroundTasks(sessionId, tasks) {
        const task = await this.tasks.get(sessionId);
        if (!task || task.state === 'running')
            return false;
        this.outbox.append({
            coordinatorId: task.coordinatorId,
            sessionId: task.sessionId,
            kind: 'background_finished_after_close',
            payload: { tasks },
        });
        return true;
    }
    /**
     * Startup recovery on the SSH host: scans running external tasks (only when bunny.sqlite already
     * exists), emitting `interrupted_by_restart` when a previous turn was cut off by restart, or
     * `session_gone` when the task session was deleted or archived.
     */
    async recover() {
        this.tasks.initializeIndex();
        const running = this.tasks.listRunning();
        for (const task of running) {
            await this.recoverTask(task);
        }
    }
    closeService() {
        if (this.closed)
            return;
        this.closed = true;
        this.unsubscribeEvents();
    }
    async executeNew(input, sessionId, executorId) {
        await this.validateSkills(input.projectDir, input.skills ?? []);
        await this.validateModel(input.model);
        if (!(await isDirectory(input.projectDir))) {
            throw new AssignmentExecutorError('ASSIGNMENT_INVALID_ARGUMENT', `Project directory does not exist: ${input.projectDir}`, 400);
        }
        const sessionBeforeRetry = await this.options.sessions.get(sessionId);
        if (sessionBeforeRetry)
            return this.resumeCreation(sessionBeforeRetry, input, executorId);
        const reusedDir = input.reuseWorkspaceDir?.trim();
        let start;
        if (reusedDir) {
            if (!(await isDirectory(reusedDir))) {
                throw new AssignmentExecutorError('ASSIGNMENT_INVALID_ARGUMENT', `Reuse workspace directory does not exist: ${reusedDir}`, 400);
            }
            start = {
                workspaceDir: reusedDir,
                runLocation: { mode: 'existing-worktree', parentRepoDir: input.projectDir },
                claim: { createdDirs: [] },
            };
        }
        else {
            const wantWorktree = input.runLocation === 'new-worktree';
            start = await projectStart(input.projectDir, wantWorktree, this.nowMs());
        }
        const agentName = await this.options.agents.taskAgent(input.agentName);
        const runLocationMode = start.runLocation?.mode ?? 'current';
        const createdSession = await this.createTaskSession(input, sessionId, agentName, start);
        const session = await this.persistAndSubmitNewTask(createdSession, input, runLocationMode, start);
        return {
            sessionId: session.sessionId,
            workspaceDir: session.workspaceDir,
            runLocation: runLocationMode,
            reused: false,
            executorId,
        };
    }
    async resumeCreation(session, input, executorId) {
        const { sessionId } = session;
        const pending = readPeerMeta(this.options.bunnyDb, `create_pending:${sessionId}`);
        const intent = pending ? JSON.parse(pending) : undefined;
        if (session.purpose !== createExternalAssignmentPurpose(input.coordinator) ||
            intent?.fingerprint !== creationFingerprint(input)) {
            throw new AssignmentExecutorError('ASSIGNMENT_INVALID_ARGUMENT', 'Session already exists', 409);
        }
        const restored = await this.persistAndSubmitNewTask(session, input, intent.runLocation, {
            subPath: intent.subPath,
            claim: { createdDirs: [] },
            resuming: true,
        });
        return {
            sessionId,
            workspaceDir: restored.workspaceDir,
            runLocation: intent.runLocation,
            reused: true,
            executorId,
        };
    }
    async createTaskSession(input, sessionId, agentName, start) {
        try {
            // Session 和外派账本在不同数据库。中途退出时只允许原请求补齐这次创建。
            writePeerMeta(this.options.bunnyDb, `create_pending:${sessionId}`, JSON.stringify({
                fingerprint: creationFingerprint(input),
                runLocation: start.runLocation?.mode ?? 'current',
                subPath: start.subPath,
            }));
            return await this.options.records.createSession({
                sessionId,
                agentName,
                workspaceDir: start.workspaceDir,
                projectWorkspaceDir: input.projectDir,
                ...(start.runLocation
                    ? { runLocation: start.runLocation, appMode: 'coding' }
                    : {}),
                title: input.title,
                sessionKind: 'conversation',
                parentSessionId: null,
                purpose: createExternalAssignmentPurpose(input.coordinator),
                visibility: 'visible',
                ...(input.model ? { model: input.model } : {}),
            });
        }
        catch (error) {
            deletePeerMeta(this.options.bunnyDb, `create_pending:${sessionId}`);
            await releaseExecutionLocation(start.claim, this.options.logger);
            throw error;
        }
    }
    async persistAndSubmitNewTask(createdSession, input, runLocationMode, start) {
        let session = createdSession;
        try {
            session = await this.applySubPath(createdSession, start.subPath);
            const permissionMode = admittedPermissionMode(input, this.options.acceptPermissionSnapshot === true);
            const { files: filePaths, directories: dirPaths } = await partitionRemoteAttachments(input.attachmentPaths ?? [], input.userUploadReceipts);
            this.tasks.insert(buildExternalTaskRecord(session, input, runLocationMode, {
                createdAtMs: this.nowMs(),
                permissionMode,
            }), {
                sessionId: session.sessionId,
                source: 'communication',
                // Queue dedupe ends when its row is consumed. Direct admission retains a Turn receipt.
                allowQueue: false,
                requestedTurnId: `turn_${randomUUID()}`,
                clientRequestId: `external-assignment:initial:${session.sessionId}`,
                message: {
                    content: appendDirectoryAttachmentBlock(input.content, dirPaths),
                    attachments: dispatchAttachments(filePaths),
                    origin: coordinatorOrigin(input.coordinator, 'create'),
                },
            });
        }
        catch (error) {
            if (!start.resuming) {
                await this.rollbackCreate(session.sessionId, start.claim);
                deletePeerMeta(this.options.bunnyDb, `create_pending:${session.sessionId}`);
            }
            throw error;
        }
        deletePeerMeta(this.options.bunnyDb, `create_pending:${session.sessionId}`);
        // After persistence, failures may follow admission. Preserve the exact request and workspace.
        await this.submitInitial(session.sessionId);
        return session;
    }
    async validateSkills(projectDir, skills) {
        const requested = skills.map((s) => s.trim()).filter(Boolean);
        if (requested.length === 0 || !this.options.listAvailableSkills)
            return;
        const available = [...new Set(await this.options.listAvailableSkills(projectDir))];
        const availableSet = new Set(available);
        const missing = requested.filter((skill) => !availableSet.has(skill));
        if (missing.length > 0) {
            throw new AssignmentExecutorError('RUNTIME_CAPABILITY_MISSING', `Missing required skills on SSH host: ${missing.join(', ')}`, 422, { missing, available });
        }
    }
    async validateModel(model) {
        if (!model || !this.options.checkModel)
            return;
        try {
            await this.options.checkModel(model);
        }
        catch (error) {
            throw new AssignmentExecutorError('MODEL_UNAVAILABLE', error instanceof Error ? error.message : 'Requested model is unavailable on this SSH host.', 422);
        }
    }
    async applySubPath(session, subPath) {
        if (!subPath)
            return session;
        const candidate = path.join(session.workspaceDir, subPath);
        if (!(await isDirectory(candidate)))
            return session;
        const updated = await this.options.sessions.update(session.sessionId, {
            workspaceDir: candidate,
        });
        return updated ?? session;
    }
    async rollbackCreate(sessionId, claim) {
        this.tasks.delete(sessionId);
        try {
            await this.options.conversation.lifecycle.deleteSession(sessionId);
        }
        finally {
            await releaseExecutionLocation(claim, this.options.logger);
        }
    }
    async deliverContinuation(session, input, attachments, origin) {
        if (input.delivery === 'steer') {
            const steered = await this.options.conversation.ingress.steer({
                sessionId: session.sessionId,
                source: 'communication',
                producerId: 'external-assignment',
                idempotencyKey: input.idempotencyKey,
                raceFallback: 'queue',
                message: { content: input.content, attachments, origin },
            });
            if (steered.mode === 'duplicate') {
                return { mode: 'duplicate', ...(steered.turnId ? { turnId: steered.turnId } : {}) };
            }
            const mode = steered.mode === 'activated' ? 'started' : steered.mode;
            return { mode, ...(steered.turnId ? { turnId: steered.turnId } : {}) };
        }
        return this.enqueueContinuation(session, input, attachments, origin);
    }
    async enqueueContinuation(session, input, attachments, origin) {
        // 入队与写入回执之间可能重启，队列和已开始的轮次都要能识别同一请求。
        const requestId = continueDedupeKey(session.sessionId, input.idempotencyKey);
        const requestedTurnId = `turn_${createHash('sha256').update(requestId).digest('hex')}`;
        let submitted;
        try {
            submitted = await this.options.conversation.ingress.submit({
                sessionId: session.sessionId,
                source: 'communication',
                allowQueue: true,
                clientRequestId: requestId,
                requestedTurnId,
                message: { content: input.content, attachments, origin },
            });
        }
        catch (error) {
            if (error instanceof ConversationTurnRejectedError &&
                error.sessionId === session.sessionId &&
                error.reason === 'duplicate') {
                return { mode: 'duplicate', turnId: requestedTurnId };
            }
            throw error;
        }
        const mode = submitted.queue ? 'queued' : 'started';
        const turnId = typeof submitted.turnId === 'string' && submitted.turnId.length > 0
            ? submitted.turnId
            : undefined;
        return { mode, ...(turnId ? { turnId } : {}) };
    }
    async interruptSession(sessionId, state) {
        const ingress = this.options.conversation.ingress;
        for (const item of await ingress.listQueued(sessionId)) {
            if (item.status === 'queued') {
                await ingress.cancelQueued(sessionId, item.itemId);
            }
        }
        const stopped = await ingress.interruptTurn({
            sessionId,
            reason: 'user_stop',
            initiator: `external_assignment_${state}`,
        });
        if (stopped.status === 'abort-timeout' || stopped.status === 'turn-mismatch') {
            throw new AssignmentExecutorError('ASSIGNMENT_CLOSE_UNCONFIRMED', `Could not stop this SSH task: ${stopped.status}`, 409);
        }
        return stopped.status !== 'not-running';
    }
    async buildExecutionSnapshot(task) {
        const session = await this.options.sessions.get(task.sessionId);
        if (!session) {
            return {
                sessionId: task.sessionId,
                sessionStatus: 'missing',
                archived: true,
                title: task.reminder.title,
                workspaceDir: task.workspaceDir,
                state: 'stopped',
                pendingPermissionCount: 0,
                pendingQuestionCount: 0,
                runningBackgroundTask: false,
                closed: task.state !== 'running',
            };
        }
        const status = await this.options.facts.status(session);
        const runningBackgroundTask = this.options.facts.hasRunningBackgroundTask
            ? await this.options.facts.hasRunningBackgroundTask(session.sessionId)
            : false;
        const gitSummary = await readWorkspaceGitSummary(session.workspaceDir);
        return {
            sessionId: session.sessionId,
            sessionStatus: session.status,
            archived: session.archived === true,
            title: session.title ?? task.reminder.title,
            workspaceDir: session.workspaceDir,
            state: status.state,
            pendingPermissionCount: status.pendingPermissionCount,
            pendingQuestionCount: status.pendingQuestionCount,
            ...(status.waitingDetail ? { waitingDetail: status.waitingDetail } : {}),
            ...(status.turnStartedAt !== undefined ? { turnStartedAt: status.turnStartedAt } : {}),
            ...(status.turnEndedAt !== undefined ? { turnEndedAt: status.turnEndedAt } : {}),
            ...(status.errorMessage ? { error: status.errorMessage } : {}),
            runningBackgroundTask,
            closed: task.state !== 'running',
            ...gitSummary,
        };
    }
    async recoverTask(task) {
        const session = await this.options.sessions.get(task.sessionId);
        if (!session || session.archived) {
            const reason = session ? 'archived' : 'deleted';
            const key = `${RESTART_REPORTED_META_PREFIX}gone:${task.sessionId}:${reason}`;
            if (readPeerMeta(this.options.bunnyDb, key))
                return;
            this.outbox.append({
                coordinatorId: task.coordinatorId,
                sessionId: task.sessionId,
                kind: 'session_gone',
                payload: { reason },
            });
            writePeerMeta(this.options.bunnyDb, key, '1');
            return;
        }
        if (!stoppedByRestart(session))
            return;
        const last = await this.options.facts.lastTurn(session.sessionId);
        const turnId = last?.turnId ?? 'unknown';
        const key = `${RESTART_REPORTED_META_PREFIX}${task.sessionId}:${turnId}`;
        if (readPeerMeta(this.options.bunnyDb, key))
            return;
        this.outbox.append({
            coordinatorId: task.coordinatorId,
            sessionId: task.sessionId,
            ...(last?.turnId ? { turnId: last.turnId } : {}),
            kind: 'interrupted_by_restart',
            payload: { turnId },
        });
        writePeerMeta(this.options.bunnyDb, key, '1');
    }
    async handleEvent(event) {
        try {
            const rawSessionId = readPayloadString(event.payload, 'sessionId');
            if (!rawSessionId)
                return;
            const task = await this.resolveOwningExternalTask(rawSessionId);
            if (!task)
                return;
            if (rawSessionId !== task.sessionId) {
                // A subagent can ask for user input, but its turn is not the task's report round.
                this.recordInteractionEvent(task, event, readPayloadString(event.payload, 'turnId'));
                return;
            }
            await this.recordEventForTask(task, event);
        }
        catch (error) {
            this.options.logger.warn({ error: error instanceof Error ? error.message : String(error), eventType: event.type }, 'External assignment outbox capture failed');
        }
    }
    async resolveOwningExternalTask(sessionId) {
        if (this.tasks.hasSync(sessionId)) {
            return this.tasks.get(sessionId);
        }
        // Subagents spawned under an external task session belong to that external task.
        const ownerId = await findOwningTaskSessionId({
            sessions: this.options.sessions,
            tasks: {
                assignerOf: (id) => (this.tasks.hasSync(id) ? 'external' : undefined),
            },
        }, sessionId);
        return ownerId ? this.tasks.get(ownerId) : undefined;
    }
    async recordEventForTask(task, event) {
        const turnId = readPayloadString(event.payload, 'turnId');
        if (event.type === 'session.start') {
            if (event.payload.sessionId === task.sessionId && task.state === 'completed') {
                this.tasks.reopenCompleted(task.sessionId, event.timestamp);
            }
            const [startedByUser, acceptedAtMs] = await Promise.all([
                this.isTurnStartedByUser(task.sessionId, turnId),
                this.acceptedAtForTurn(task.sessionId, turnId),
            ]);
            this.emitOutbox({
                task,
                kind: 'turn_started',
                turnId,
                payload: { startedByUser, acceptedAtMs },
                atMs: event.timestamp,
            });
            return;
        }
        if (event.type === 'session.finish' ||
            event.type === 'session.error' ||
            event.type === 'session.abort') {
            const state = finishStateOf(event.type);
            const startedByUser = await this.isTurnStartedByUser(task.sessionId, turnId);
            const detail = readPayloadString(event.payload, 'error') ?? readPayloadString(event.payload, 'reason');
            const assets = turnId ? await this.options.assets(task.sessionId, turnId) : [];
            this.emitOutbox({
                task,
                kind: 'turn_finished',
                turnId,
                payload: {
                    state,
                    startedByUser,
                    ...(detail ? { detail } : {}),
                    assets: assets.map((asset) => asset.path),
                    assetRoles: assets
                        .filter((asset) => asset.role)
                        .map(({ path: assetPath, role }) => ({ path: assetPath, role })),
                },
                atMs: event.timestamp,
            });
            return;
        }
        this.recordInteractionEvent(task, event, turnId);
    }
    recordInteractionEvent(task, event, turnId) {
        const entry = classifyInteractionEvent(event);
        if (!entry)
            return;
        this.emitOutbox({
            task,
            kind: entry.outboxKind,
            turnId,
            payload: entry.payload,
            atMs: event.timestamp,
        });
    }
    emitOutbox(entry) {
        this.outbox.append({
            coordinatorId: entry.task.coordinatorId,
            sessionId: entry.task.sessionId,
            ...(entry.turnId ? { turnId: entry.turnId } : {}),
            kind: entry.kind,
            payload: entry.payload,
            atMs: entry.atMs,
        });
    }
    async acceptedAtForTurn(sessionId, turnId) {
        if (!turnId)
            return undefined;
        try {
            const turn = await this.options.facts.latestTurn?.(sessionId);
            return turn?.turnId === turnId ? turn.acceptedAtMs : undefined;
        }
        catch {
            // A missing timing hint must not drop the lifecycle event.
            return undefined;
        }
    }
    async isTurnStartedByUser(sessionId, turnId) {
        if (!turnId || !this.options.facts.startedByUser)
            return false;
        try {
            return (await this.options.facts.startedByUser(sessionId, turnId)) === true;
        }
        catch {
            return false;
        }
    }
}
function buildExternalTaskRecord(session, input, runLocationMode, { createdAtMs, permissionMode }) {
    return {
        sessionId: session.sessionId,
        coordinatorId: input.coordinator.coordinatorId,
        coordinator: {
            ...input.coordinator,
            permissionSnapshotVersion: permissionMode ? 1 : undefined,
        },
        projectDir: input.projectDir,
        workspaceDir: session.workspaceDir,
        runLocation: runLocationMode,
        ...(permissionMode ? { permissionMode } : {}),
        reminder: input.reminder,
        skills: [...(input.skills ?? [])],
        state: 'running',
        createdAtMs,
    };
}
function classifyInteractionEvent(event) {
    const requestId = readPayloadString(event.payload, 'requestId') ?? readPayloadString(event.payload, 'id') ?? '';
    if (event.type === 'permission.ask' || event.type === 'questionnaire.ask') {
        const kind = event.type === 'permission.ask' ? 'permission' : 'questionnaire';
        const summary = readInteractionSummary(event.payload);
        return { outboxKind: 'needs_user', payload: { kind, requestId, summary } };
    }
    if (isClearedInteractionEvent(event)) {
        const kind = event.type === 'permission.resolved' ? 'permission' : 'questionnaire';
        return { outboxKind: 'needs_user_cleared', payload: { kind, requestId, summary: '' } };
    }
    return undefined;
}
function readInteractionSummary(payload) {
    return (readPayloadString(payload, 'reason') ??
        readPayloadString(payload, 'toolName') ??
        readPayloadString(payload, 'title') ??
        '');
}
function isClearedInteractionEvent(event) {
    return (event.type === 'permission.resolved' ||
        event.type === 'questionnaire.dismiss' ||
        event.type === 'questionnaire.superseded' ||
        isQuestionnaireClearedState(event));
}
function creationFingerprint(input) {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
function continueDedupeKey(sessionId, idempotencyKey) {
    return `${CONTINUE_DEDUPE_META_PREFIX}${sessionId}:${idempotencyKey}`;
}
function coordinatorOrigin(coordinator, via) {
    return {
        assignment: {
            assignerSessionId: coordinator.sessionId,
            assignerAgentName: coordinator.agentName,
            assignerDisplayName: coordinator.agentDisplayName,
            coordinatorId: coordinator.coordinatorId,
            deviceName: coordinator.deviceName,
            via,
        },
    };
}
function finishStateOf(type) {
    if (type === 'session.finish')
        return 'completed';
    if (type === 'session.error')
        return 'failed';
    return 'stopped';
}
function isQuestionnaireClearedState(event) {
    if (event.type !== 'questionnaire.state')
        return false;
    const state = event.payload.state;
    return (state.status === 'answered' || state.status === 'dismissed' || state.dismissedAt !== undefined);
}
function readPayloadString(payload, key) {
    if (!payload || typeof payload !== 'object')
        return undefined;
    const value = payload[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
async function partitionRemoteAttachments(paths, receipts) {
    const files = [];
    const directories = [];
    for (const raw of paths) {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed)
            continue;
        if (await isDirectory(trimmed)) {
            directories.push(trimmed);
        }
        else {
            files.push(trimmed);
        }
    }
    const userAttached = await verifiedUserUploads(paths, receipts);
    const refused = await refusedDispatchAttachments(files, { userAttached });
    if (refused.length) {
        throw new AssignmentExecutorError('ASSIGNMENT_ATTACHMENT_REFUSED', describeDispatchAttachmentRefusals(refused), 400);
    }
    return { files, directories };
}
function appendDirectoryAttachmentBlock(content, directories) {
    if (directories.length === 0)
        return content;
    const lines = directories.map((dir) => `<directory>${dir}</directory>`).join('\n');
    return `${content}\n\n${lines}`;
}
function parseGitBranchHeader(header) {
    if (!header.startsWith('## '))
        return {};
    const rest = header.slice(3).trim();
    const branchPart = rest.split('...')[0]?.split(' ')[0]?.trim();
    const gitBranch = branchPart && branchPart !== 'HEAD' ? branchPart : undefined;
    const aheadMatch = /\[ahead\s+(\d+)/u.exec(rest);
    const gitAheadCount = aheadMatch?.[1] ? Number(aheadMatch[1]) : undefined;
    return {
        ...(gitBranch ? { gitBranch } : {}),
        ...(gitAheadCount !== undefined ? { gitAheadCount } : {}),
    };
}
async function readWorkspaceGitSummary(workspaceDir) {
    if (!workspaceDir)
        return {};
    try {
        const res = await git(['status', '--porcelain=v1', '--branch'], workspaceDir);
        if (res.code !== 0)
            return {};
        const lines = res.stdout.split(/\r?\n/).filter(Boolean);
        const header = lines[0] ?? '';
        const gitDirtyCount = Math.max(0, lines.length - (header.startsWith('## ') ? 1 : 0));
        return { ...parseGitBranchHeader(header), gitDirtyCount };
    }
    catch {
        return {};
    }
}
//# sourceMappingURL=external-executor.js.map