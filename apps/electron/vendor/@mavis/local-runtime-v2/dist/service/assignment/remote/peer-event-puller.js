import { eq, lte } from 'drizzle-orm';
import { settleInBackground } from '../../../infra/async/settle.js';
import { assignmentPeerCursors, assignmentPeerSeen } from '../../../infra/db/schema/bunny-store.js';
import { ROUND_INTERRUPTED_BY_RESTART } from '../../coordinator-text/index.js';
import { ASSIGNMENT_EXECUTOR_FEATURE, PEER_RUNTIME_ERROR_CODES, PeerRuntimeError, } from '../../peer-runtime/index.js';
import { isRemoteAssignment, } from '../../session-system/index.js';
import { ensureCoordinatorId } from '../executor/identity.js';
const SEEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PULL_BATCH_LIMIT = 100;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
function pendingFor(pending, sessionId) {
    const entry = pending.get(sessionId) ?? { finishes: [] };
    pending.set(sessionId, entry);
    return entry;
}
/**
 * Pulls outbox events from SSH executors per host, deduplicates via `assignment_peer_seen`,
 * persists cursors in `assignment_peer_cursors` before Acking, and reconciles via
 * `GetAssignmentExecution` whenever `gap = true` (plan §5.2).
 */
export class PeerEventPuller {
    options;
    nowMs;
    pollIntervalMs;
    /** Serializes pulls per host key so multiple projects on one SSH host never race. */
    hostQueues = new Map();
    // 同一份已应用视图在缺口重试时只唤醒一次。新快照和重启后的视图可以重新触发调度。
    notifiedWaits = new WeakSet();
    unsubscribeChanged;
    pollTimer = null;
    closed = false;
    constructor(options) {
        this.options = options;
        this.nowMs = options.nowMs ?? (() => Date.now());
        this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    }
    start() {
        if (this.closed || this.unsubscribeChanged)
            return;
        this.unsubscribeChanged = this.options.registry.onChanged((runtimeIds) => {
            settleInBackground(this.refreshConnections(runtimeIds));
        });
        if (this.pollIntervalMs > 0) {
            this.pollTimer = setInterval(() => {
                settleInBackground(this.pullAllOpen());
            }, this.pollIntervalMs);
            this.pollTimer.unref?.();
        }
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.unsubscribeChanged?.();
        this.unsubscribeChanged = undefined;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }
    /** Pulls SSH runtimes with active tasks or retained late results. */
    async pullAllOpen() {
        if (this.closed)
            return;
        const tasks = await this.options.tasks.list({ archived: false });
        const runtimeIds = new Set();
        for (const { assignment } of tasks) {
            if (this.isTracked(assignment) && assignment.executorRuntimeId) {
                runtimeIds.add(assignment.executorRuntimeId);
            }
        }
        await Promise.all([...runtimeIds].map((id) => this.pullRuntimeSafe(id)));
    }
    /** Pulls one SSH runtime serialized by its host key. */
    async pullRuntime(runtimeId) {
        const info = await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
        this.options.facts.rememberRuntime(info);
        const hostKey = info.host;
        const prev = this.hostQueues.get(hostKey);
        const run = async (selfRef) => {
            if (prev) {
                try {
                    await prev;
                }
                catch {
                    // Previous host pull failure never blocks the next pull.
                }
            }
            try {
                return await this.runPull(runtimeId);
            }
            finally {
                if (selfRef.promise && this.hostQueues.get(hostKey) === selfRef.promise) {
                    this.hostQueues.delete(hostKey);
                }
            }
        };
        const ref = {};
        const next = run(ref);
        ref.promise = next;
        this.hostQueues.set(hostKey, next);
        return next;
    }
    async refreshConnections(runtimeIds) {
        const { registry, facts, tasks, onTaskChanged } = this.options;
        const previous = new Map(runtimeIds.map((id) => [id, facts.getRuntimeMeta(id)]));
        const peers = await registry.list();
        if (this.closed)
            return;
        const changed = new Set();
        for (const [id, prior] of previous) {
            if (facts.getRuntimeMeta(id) !== prior)
                continue;
            const peer = peers.find((item) => item.runtimeId === id);
            if (peer)
                facts.rememberRuntime(peer);
            else if (prior)
                facts.rememberRuntime({ ...prior, connected: false, state: 'disconnected' });
            if (peer !== prior)
                changed.add(id);
            if (peer?.connected)
                settleInBackground(this.pullRuntimeSafe(id));
        }
        if (!changed.size)
            return;
        const assignments = await tasks.list({ archived: false });
        assignments.forEach(({ sessionId, assignment }) => {
            if (changed.has(assignment.executorRuntimeId ?? ''))
                onTaskChanged?.(sessionId);
        });
    }
    async pullRuntimeSafe(runtimeId) {
        try {
            await this.pullRuntime(runtimeId);
        }
        catch (error) {
            this.options.logger?.warn({ runtimeId, error: error instanceof Error ? error.message : String(error) }, 'SSH peer event pull failed');
        }
    }
    async runPull(runtimeId) {
        if (this.closed)
            return { processed: 0, reconciled: 0, identityChanged: false, caughtUp: false };
        const info = await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
        this.options.facts.rememberRuntime(info);
        const tracked = await this.trackedTasksForRuntime(runtimeId);
        const openForRuntime = tracked.filter(({ assignment }) => !assignment.completion);
        if (tracked.length === 0) {
            return { processed: 0, reconciled: 0, identityChanged: false, caughtUp: false };
        }
        const expected = openForRuntime.find((task) => task.assignment.executorId);
        const last = expected ?? tracked.find((task) => task.assignment.executorId);
        const client = await this.options.registry.client(runtimeId);
        return this.consumePages(runtimeId, client, openForRuntime, last?.assignment.executorId);
    }
    async consumePages(runtimeId, client, openForRuntime, expectedExecutorId) {
        const coordinatorId = ensureCoordinatorId(this.options.bunnyDb);
        let cursor = expectedExecutorId ? this.readCursor(expectedExecutorId) : 0;
        let executorId = expectedExecutorId;
        let processed = 0;
        let reconciled = 0;
        // A busy executor cannot hold this host's poll forever. The next poll resumes at the
        // committed page. Read one extra page when a full page ends at the current watermark.
        for (let page = 0; page < 20 && !this.closed; page += 1) {
            const pulled = await client.pullAssignmentEvents({
                coordinatorId,
                afterSeq: cursor,
                limit: PULL_BATCH_LIMIT,
            });
            if (executorId && pulled.executorId !== executorId) {
                await this.handleIdentityMismatch(openForRuntime);
                return { processed, reconciled, identityChanged: true, caughtUp: false };
            }
            executorId = pulled.executorId;
            const pendingEvents = pulled.events.filter((event) => Number(event.seq) > cursor);
            const events = await this.boundEvents(runtimeId, pendingEvents);
            const blocked = events.length !== pendingEvents.length;
            const pageResult = await this.applyPage(client, { runtimeId, executorId }, events, Boolean(pulled.gap));
            processed += pageResult.processed;
            reconciled += pageResult.reconciled;
            if (!pageResult.caughtUp) {
                return { processed, reconciled, identityChanged: false, caughtUp: false, executorId };
            }
            cursor = pullPageCursor(events, { ...pulled, gap: blocked ? false : pulled.gap }, cursor);
            this.recordSeen(executorId, events, cursor);
            await this.ackBestEffort(client, coordinatorId, cursor);
            const status = pageProgress(blocked, pendingEvents.length, cursor, Number(pulled.lastSeq));
            if (status !== 'more') {
                return {
                    processed,
                    reconciled,
                    identityChanged: false,
                    caughtUp: status === 'done',
                    executorId,
                };
            }
        }
        return { processed, reconciled, identityChanged: false, caughtUp: false, executorId };
    }
    async boundEvents(runtimeId, events) {
        // 同主机的其他项目可能已经开始执行，尚未登记执行端时不得越过该项目的事件确认后续序号。
        for (const [index, event] of events.entries()) {
            const owner = await this.options.tasks.get(event.sessionId);
            if (owner &&
                isRemoteAssignment(owner) &&
                !owner.executorId &&
                owner.executorRuntimeId !== runtimeId) {
                return events.slice(0, index);
            }
        }
        return events;
    }
    async applyPage(client, peer, events, gap) {
        const { runtimeId, executorId } = peer;
        if (gap && (await this.hasUnboundSibling(runtimeId))) {
            return { processed: 0, reconciled: 0, caughtUp: false };
        }
        let processed;
        let reconciled = 0;
        let gapCaughtUp = true;
        const pendingSessions = new Map();
        const appliedInteractions = [];
        try {
            processed = await this.applyPulledEvents(runtimeId, executorId, events, {
                sessions: pendingSessions,
                events: appliedInteractions,
            });
            let confirmed;
            if (gap) {
                const gapTasks = (await this.options.tasks.list({ archived: false })).filter(({ assignment }) => this.isTracked(assignment) &&
                    (assignment.executorId === executorId ||
                        (!assignment.executorId && assignment.executorRuntimeId === runtimeId)));
                const recovered = await this.reconcileGap(client, { runtimeId, executorId }, gapTasks, pendingSessions);
                reconciled = recovered;
                gapCaughtUp = recovered === gapTasks.length;
            }
            else if (pendingSessions.size) {
                confirmed = await this.options.facts.reconcileNeedsUserBatch(client, executorId, [...pendingSessions.keys()], runtimeId);
            }
            for (const [id, entry] of pendingSessions) {
                if (entry.start && !confirmed?.has(id)) {
                    this.recordSeen(executorId, appliedInteractions);
                    return { processed, reconciled, caughtUp: false };
                }
            }
            await this.settlePage(pendingSessions);
        }
        catch (error) {
            // Preserve only completed deltas. The failed page still needs its snapshot and ACK.
            this.recordSeen(executorId, appliedInteractions);
            throw error;
        }
        finally {
            // Applied interactions are already visible in the store, even when the page must retry.
            this.notifyTasks(pendingSessions, appliedInteractions);
        }
        if (!gapCaughtUp)
            this.recordSeen(executorId, events);
        return { processed, reconciled, caughtUp: gapCaughtUp };
    }
    async hasUnboundSibling(runtimeId) {
        const tasks = await this.options.tasks.list({ archived: false });
        const siblings = tasks.filter(({ assignment }) => this.isTracked(assignment) &&
            !assignment.executorId &&
            assignment.executorRuntimeId !== runtimeId);
        if (!siblings.length)
            return false;
        const { facts, registry } = this.options;
        for (const peer of await registry.list())
            facts.rememberRuntime(peer);
        const host = facts.getRuntimeMeta(runtimeId)?.host;
        return siblings.some(({ assignment }) => {
            const siblingHost = facts.getRuntimeMeta(assignment.executorRuntimeId)?.host;
            return !host || !siblingHost || siblingHost === host;
        });
    }
    async trackedTasksForRuntime(runtimeId) {
        const all = await this.options.tasks.list({ archived: false });
        return all.filter(({ assignment }) => assignment.executorRuntimeId === runtimeId && this.isTracked(assignment));
    }
    isTracked(assignment) {
        // 本机排队和明确被拒的首派没有远端任务。回执未确认的派单仍须等待绑定。
        return (isRemoteAssignment(assignment) &&
            assignment.dispatchState !== 'queued' &&
            (assignment.dispatchState !== 'dispatch_failed' || !!assignment.executorId) &&
            (assignment.dispatchState === 'close_pending' ||
                !assignment.completion ||
                this.nowMs() - assignment.completion.at < SEEN_RETENTION_MS));
    }
    async handleIdentityMismatch(openTasks) {
        for (const task of openTasks) {
            await this.options.facts.markIdentityChanged(task.sessionId);
            this.options.onTaskChanged?.(task.sessionId);
        }
    }
    async applyPulledEvents(runtimeId, executorId, events, interactions) {
        let count = 0;
        for (const event of events) {
            const assignment = await this.options.tasks.get(event.sessionId);
            if (!ownsEvent(assignment, runtimeId, executorId, event))
                continue;
            if (this.hasSeen(eventDedupeKey(executorId, event))) {
                // 已应用的交互不再计数，但失败页还未按最终状态唤醒队列。
                if (isInteractionEvent(event) && !interactions.sessions.has(event.sessionId)) {
                    this.options.facts.readCachedView(event.sessionId, assignment);
                    pendingFor(interactions.sessions, event.sessionId);
                }
                continue;
            }
            await this.dispatchEvent(event, interactions.sessions);
            if (isInteractionEvent(event)) {
                interactions.events.push(event);
            }
            count += 1;
        }
        return count;
    }
    async dispatchEvent(event, pending) {
        const payload = parsePayload(event.payloadJson);
        if (event.kind === 'turn_started') {
            await this.handleTurnStarted(event, payload, pending);
            return;
        }
        if (event.kind === 'turn_finished' || event.kind === 'interrupted_by_restart') {
            await this.handleTurnFinished(event, payload, pending);
            return;
        }
        if (isInteractionEvent(event)) {
            await this.handleNeedsUserEvent(event, payload);
            pendingFor(pending, event.sessionId);
            return;
        }
        await this.handleLifecycleEvent(event, payload);
    }
    async handleNeedsUserEvent(event, payload) {
        const kind = payload.kind === 'permission' ? 'permission' : 'questionnaire';
        const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
        if (event.kind === 'needs_user') {
            const summary = typeof payload.summary === 'string' ? payload.summary : undefined;
            await this.options.facts.applyNeedsUser(event.sessionId, kind, summary, {
                id: requestId ?? '',
                atMs: Number(event.atMs),
            });
        }
        else {
            await this.options.facts.clearNeedsUser(event.sessionId, kind, requestId);
        }
    }
    async handleLifecycleEvent(event, payload) {
        if (event.kind === 'background_finished_after_close') {
            const tasks = Array.isArray(payload.tasks)
                ? payload.tasks.filter(isFinishedBackgroundTask)
                : [];
            if (tasks.length)
                await this.options.onClosedBackgroundTasks?.(event.sessionId, tasks);
            this.options.onTaskChanged?.(event.sessionId);
            return;
        }
        if (event.kind === 'session_gone') {
            await this.options.facts.markSessionGone(event.sessionId, payload.reason === 'deleted' ? 'deleted' : 'archived');
            this.options.onTaskChanged?.(event.sessionId);
        }
    }
    async interruptedTurnId(event) {
        const task = await this.options.tasks.get(event.sessionId);
        const view = this.options.facts.readCachedView(event.sessionId, task);
        const last = view?.lastCompletedTurn;
        if (last?.endedAt === Number(event.atMs))
            return last.turnId;
        return view?.activeTurnId ?? 'restart';
    }
    async finishSignal(event, payload) {
        const { sessionId } = event;
        if (event.kind === 'interrupted_by_restart') {
            const id = event.turnId || (typeof payload.turnId === 'string' && payload.turnId);
            const turnId = id && id !== 'unknown' ? id : await this.interruptedTurnId(event);
            return {
                sessionId,
                turnId,
                state: 'failed',
                key: `${sessionId}:${turnId}:interrupted`,
                detail: ROUND_INTERRUPTED_BY_RESTART,
                interrupted: true,
            };
        }
        const turnId = event.turnId ?? '';
        const state = toReportState(payload.state);
        return {
            sessionId,
            turnId,
            state,
            key: `${sessionId}:${turnId}:${state}`,
            ...(typeof payload.detail === 'string' && payload.detail ? { detail: payload.detail } : {}),
        };
    }
    async handleTurnFinished(event, payload, pending) {
        const signal = await this.finishSignal(event, payload);
        const { sessionId, turnId, state, interrupted } = signal;
        const endedAt = Number(event.atMs);
        const startedByUser = payload.startedByUser === true;
        const assets = Array.isArray(payload.assets)
            ? payload.assets.filter((item) => typeof item === 'string')
            : [];
        const outcome = await this.options.facts.recordTurnOutcome({
            sessionId,
            turnId,
            startedByUser,
            assets: interrupted ? undefined : assets,
            assetRoles: readAssetRoles(payload.assetRoles),
            pendingReopen: !!pending.get(sessionId)?.start,
            state,
            endedAt,
        });
        if (outcome === 'unconfirmed') {
            pendingFor(pending, sessionId).finishes.push({ signal, endedAt });
            return;
        }
        if (outcome === 'ended')
            await this.options.onRemoteSlotReleased?.(sessionId, 'ended');
        await this.options.onRemoteReport(signal);
        this.options.onTaskChanged?.(sessionId);
    }
    async settlePage(pending) {
        for (const [sessionId, entry] of pending)
            await this.settlePending(sessionId, entry);
    }
    async settlePending(sessionId, entry) {
        const { finishes, start } = entry;
        const view = this.options.facts.readCachedView(sessionId);
        const matched = finishes.some((finish) => confirmsFinish(view, finish, start?.previousEnd));
        if (!this.options.facts.isIdentityChanged(sessionId)) {
            if (start)
                await this.confirmReopen(start, view);
            if (matched)
                await this.options.onRemoteSlotReleased?.(sessionId, 'ended');
            else
                await this.notifyWaiting(sessionId);
        }
        for (const { signal } of finishes) {
            if (signal.interrupted &&
                !matched &&
                view?.sessionStatus === 'started' &&
                (!view.activeTurnId || view.activeTurnId === signal.turnId)) {
                throw new Error('Remote restart interruption is not confirmed');
            }
            await this.options.onRemoteReport(signal);
        }
        return matched;
    }
    async notifyWaiting(sessionId) {
        const view = this.options.facts.readCachedView(sessionId);
        if (view?.state !== 'waiting_answer' && view?.state !== 'waiting_approval')
            return;
        if (this.options.facts.isIdentityChanged(sessionId) || this.notifiedWaits.has(view))
            return;
        await this.options.onRemoteSlotReleased?.(sessionId, 'waiting');
        this.notifiedWaits.add(view);
    }
    notifyTasks(pending, applied) {
        const changed = new Set(applied.map((event) => event.sessionId));
        for (const [sessionId, { finishes, start }] of pending) {
            if (changed.has(sessionId) || finishes.length || start)
                this.options.onTaskChanged?.(sessionId);
        }
    }
    async confirmReopen({ event, previousEnd }, view) {
        if (!view || !isOpenExecution(view))
            return;
        const start = view.turnStartedAt;
        const at = Number(event.atMs);
        if (start === undefined || start <= previousEnd || start > at)
            return;
        // 快照可能已是新轮终态，重开账本时不能把执行视图反写成运行中。
        if (view.turnEndedAt === undefined) {
            if (view.sessionStatus !== 'started')
                return;
            const result = await this.options.facts.recordTurnStart(event.sessionId, at, start, { turnId: event.turnId, startedByUser: parsePayload(event.payloadJson).startedByUser === true });
            if (result !== true)
                return;
        }
        else if (view.turnEndedAt < start)
            return;
        await this.options.onRemoteTurnStarted?.(event.sessionId, start, event.turnId);
    }
    async handleTurnStarted(event, payload, pending) {
        const { sessionId, turnId } = event;
        const publishedAt = Number(event.atMs);
        const acceptedAt = typeof payload.acceptedAtMs === 'number' ? payload.acceptedAtMs : undefined;
        const result = await this.options.facts.recordTurnStart(sessionId, publishedAt, acceptedAt, { turnId, startedByUser: payload.startedByUser === true });
        if (typeof result === 'object') {
            pendingFor(pending, sessionId).start = { event, previousEnd: result.previousEnd };
            return;
        }
        if (result) {
            const prior = pending.get(sessionId);
            if (prior)
                prior.start = undefined;
            const startedAt = this.options.facts.readCachedView(sessionId)?.turnStartedAt ?? publishedAt;
            await this.options.onRemoteTurnStarted?.(sessionId, startedAt, turnId);
        }
        this.options.onTaskChanged?.(sessionId);
    }
    async reconcileGap(client, peer, openTasks, pendingSessions) {
        const { runtimeId, executorId } = peer;
        const baseline = new Map(openTasks.map(({ sessionId, assignment }) => [
            sessionId,
            this.options.facts.readCachedView(sessionId, assignment),
        ]));
        let resp;
        try {
            resp = await client.getAssignmentExecution({ sessionIds: [...baseline.keys()] });
        }
        catch (error) {
            // 等待状态已经可见。即使快照持续不可用，也不能让它占住排队任务的槽位。
            for (const sessionId of pendingSessions.keys())
                await this.notifyWaiting(sessionId);
            throw error;
        }
        if (resp.executorId && resp.executorId !== executorId) {
            await this.handleIdentityMismatch(openTasks);
            openTasks.forEach((task) => pendingSessions.delete(task.sessionId));
            assertSameExecutorIdentity(executorId, resp.executorId, runtimeId);
        }
        let reconciled = 0;
        for (const view of resp.executions) {
            if (!baseline.has(view.sessionId))
                continue;
            if (!this.options.facts.canApplySnapshot(view, baseline.get(view.sessionId)))
                continue;
            const assignment = openTasks.find((task) => task.sessionId === view.sessionId)?.assignment;
            await this.applyGapView(view, runtimeId, assignment, pendingSessions.get(view.sessionId));
            const reported = await this.settlePending(view.sessionId, pendingSessions.get(view.sessionId) ?? { finishes: [] });
            pendingSessions.delete(view.sessionId);
            this.options.onTaskChanged?.(view.sessionId);
            if (!(await this.reportGapOutcome(view, reported)))
                continue;
            reconciled += 1;
        }
        return reconciled;
    }
    async applyGapView(view, runtimeId, assignment, pending) {
        const previous = this.options.facts.readCachedView(view.sessionId, assignment);
        await this.options.facts.applyExecutionView(view.sessionId, view, {
            runtimeId: assignment?.executorRuntimeId ?? runtimeId,
        });
        if (pending?.start || !isOpenExecution(view))
            return;
        const completion = assignment?.completion;
        if (completion?.state !== 'completed')
            return;
        // 旧账本没有结案轮次时，只能与覆盖前的执行端快照比较。无基准时不猜测换轮。
        const boundary = completion.executorTurn?.at ??
            previous?.turnEndedAt ??
            previous?.turnAcceptedAtFloor ??
            previous?.turnStartedAt;
        const startedAt = Number(view.turnStartedAt);
        if (boundary !== undefined && startedAt > boundary) {
            await this.options.onRemoteTurnStarted?.(view.sessionId, startedAt);
        }
    }
    async reportGapOutcome(view, reported) {
        if (reported)
            return true;
        if (view.state !== 'completed' && view.state !== 'failed' && view.state !== 'stopped')
            return true;
        const prior = this.options.facts.readCachedView(view.sessionId)?.lastCompletedTurn;
        const turnId = await this.options.facts.recoverGapTurn(view);
        if (!turnId)
            return false;
        if (prior?.turnId !== turnId)
            await this.options.onRemoteSlotReleased?.(view.sessionId, 'ended');
        await this.options.onRemoteReport({
            sessionId: view.sessionId,
            turnId,
            state: view.state,
            key: `${view.sessionId}:${turnId}:${view.state}`,
            ...(view.error ? { detail: view.error } : {}),
        });
        return true;
    }
    recordSeen(executorId, events, nextCursor) {
        if (nextCursor === undefined && !events.length)
            return;
        const now = this.nowMs();
        this.options.bunnyDb.transaction(() => {
            for (const event of events) {
                this.options.bunnyDb
                    .insert(assignmentPeerSeen)
                    .values({ dedupeKey: eventDedupeKey(executorId, event), atMs: now })
                    .onConflictDoNothing({ target: assignmentPeerSeen.dedupeKey })
                    .run();
            }
            this.options.bunnyDb
                .delete(assignmentPeerSeen)
                .where(lte(assignmentPeerSeen.atMs, now - SEEN_RETENTION_MS))
                .run();
            if (nextCursor === undefined)
                return;
            this.options.bunnyDb
                .insert(assignmentPeerCursors)
                .values({ executorId, afterSeq: nextCursor, updatedAtMs: now })
                .onConflictDoUpdate({
                target: assignmentPeerCursors.executorId,
                set: { afterSeq: nextCursor, updatedAtMs: now },
            })
                .run();
        });
    }
    async ackBestEffort(client, coordinatorId, upToSeq) {
        if (upToSeq <= 0)
            return;
        try {
            await client.ackAssignmentEvents({ coordinatorId, upToSeq });
        }
        catch (error) {
            // Ack failure is safe: events will redeliver and dedupe via assignment_peer_seen.
            this.options.logger?.warn({ error: error instanceof Error ? error.message : String(error), upToSeq }, 'SSH peer event ack failed; will dedupe on retry');
        }
    }
    readCursor(executorId) {
        const row = this.options.bunnyDb
            .select({ afterSeq: assignmentPeerCursors.afterSeq })
            .from(assignmentPeerCursors)
            .where(eq(assignmentPeerCursors.executorId, executorId))
            .get();
        return row?.afterSeq ?? 0;
    }
    hasSeen(dedupeKey) {
        const row = this.options.bunnyDb
            .select({ dedupeKey: assignmentPeerSeen.dedupeKey })
            .from(assignmentPeerSeen)
            .where(eq(assignmentPeerSeen.dedupeKey, dedupeKey))
            .get();
        return row !== undefined;
    }
}
function confirmsFinish(view, { endedAt, signal }, previousEnd) {
    if (view?.turnEndedAt === undefined || view.state !== signal.state)
        return false;
    if (previousEnd !== undefined && view.turnEndedAt <= previousEnd)
        return false;
    // 结束事件发布时间与持久化完成时间并不相同。快照必须覆盖该事件所在的轮次。
    return view.turnStartedAt === undefined
        ? view.turnEndedAt === endedAt
        : view.turnStartedAt <= endedAt;
}
function isOpenExecution(view) {
    return !view.closed && !view.archived;
}
function ownsEvent(assignment, runtimeId, executorId, event) {
    if (!assignment || !isRemoteAssignment(assignment))
        return false;
    if (assignment.completion && !acceptsClosedTaskEvent(assignment.completion, event))
        return false;
    return assignment.executorId
        ? assignment.executorId === executorId
        : assignment.executorRuntimeId === runtimeId;
}
function acceptsClosedTaskEvent(completion, event) {
    if (isInteractionEvent(event))
        return false;
    if (event.kind !== 'turn_started')
        return true;
    return (completion.state === 'completed' &&
        (!event.turnId || event.turnId !== completion.executorTurn?.id));
}
function isInteractionEvent(event) {
    return event.kind === 'needs_user' || event.kind === 'needs_user_cleared';
}
function eventDedupeKey(executorId, event) {
    return `${executorId}|${event.sessionId}|${event.turnId ?? ''}|${event.kind}|${String(event.seq)}`;
}
function parsePayload(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : {};
    }
    catch {
        return {};
    }
}
function toReportState(raw) {
    if (raw === 'failed' || raw === 'stopped')
        return raw;
    return 'completed';
}
export function assertSameExecutorIdentity(expected, actual, runtimeId) {
    if (expected && actual && expected !== actual) {
        throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED, 'SSH host identity changed; refusing further remote assignment requests.', { runtimeId });
    }
}
function pageProgress(blocked, count, cursor, lastSeq) {
    if (blocked)
        return 'deferred';
    if (count >= PULL_BATCH_LIMIT)
        return 'more';
    if (cursor >= lastSeq)
        return 'done';
    return count === 0 ? 'deferred' : 'more';
}
function pullPageCursor(events, page, cursor) {
    // Older executors report the end of the queue in lastSeq. Use that watermark only
    // for a reconciled gap with no retained events, never to skip over a full page.
    const pageEnd = events.at(-1)?.seq ?? (page.gap ? page.lastSeq : cursor);
    return Math.max(cursor, Number(pageEnd));
}
function isFinishedBackgroundTask(value) {
    if (!value || typeof value !== 'object')
        return false;
    const task = value;
    return (typeof task.taskId === 'string' &&
        typeof task.kind === 'string' &&
        typeof task.status === 'string' &&
        hasValidBackgroundDetails(task));
}
function hasValidBackgroundDetails(task) {
    return ((task.description === undefined || typeof task.description === 'string') &&
        (task.endedAt === undefined || typeof task.endedAt === 'number') &&
        validOutputRef(task.outputRef) &&
        (task.metadata === undefined || (task.metadata && typeof task.metadata === 'object')));
}
function validOutputRef(output) {
    return (output === undefined ||
        (output !== null &&
            typeof output === 'object' &&
            (output.uri === undefined || typeof output.uri === 'string')));
}
function readAssetRoles(value) {
    if (!Array.isArray(value))
        return [];
    return value.flatMap((asset) => {
        if (!asset || typeof asset !== 'object')
            return [];
        const path = Reflect.get(asset, 'path');
        const role = Reflect.get(asset, 'role');
        if (typeof path !== 'string' || (role !== 'deliverable' && role !== 'evidence'))
            return [];
        return [{ path, role }];
    });
}
//# sourceMappingURL=peer-event-puller.js.map