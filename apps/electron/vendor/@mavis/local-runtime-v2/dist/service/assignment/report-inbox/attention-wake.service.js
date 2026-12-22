import { randomUUID } from 'node:crypto';
import { formatBunnyLink } from '@mavis/shared/bunny-links';
import { settleInBackground } from '../../../infra/async/settle.js';
import { resolveTurnReplyChannel, sameReplyChannel, } from '../../channel-system/index.js';
import { escapeAssignmentData } from '../../coordinator-text/index.js';
import { isAssignedByBunny } from '../../session-system/index.js';
const MAX_REMEMBERED_REQUESTS = 256;
const ATTENTION_RATE_WINDOW_MS = 60_000;
const MAX_ATTENTION_TURNS_PER_WINDOW = 3;
const RETRY_BEAT_MS = 2_000;
class AttentionWakeDeferredError extends Error {
    reason;
    constructor(reason) {
        super(`Attention wake deferred: ${reason}`);
        this.reason = reason;
        this.name = 'AttentionWakeDeferredError';
    }
}
const TERMINAL_EVENTS = new Set(['session.finish', 'session.error', 'session.abort']);
function isStoppedSession(session) {
    if (!session || typeof session !== 'object')
        return false;
    const status = Reflect.get(session, 'status');
    return status === 'aborted' || status === 'interrupted';
}
function isSettledQuestionnaireState(payload) {
    const state = Reflect.get(payload, 'state');
    if (!state)
        return false;
    return ((typeof state.status === 'string' && state.status !== 'pending') ||
        typeof state.dismissedAt === 'number');
}
function extractSettledRequestKey(event) {
    if (!event.payload || typeof event.payload !== 'object')
        return undefined;
    const payloadObj = event.payload;
    const requestId = Reflect.get(payloadObj, 'requestId');
    if (typeof requestId !== 'string' || !requestId)
        return undefined;
    if (event.type === 'permission.resolved')
        return `approval:${requestId}`;
    if (event.type === 'questionnaire.dismiss' || event.type === 'questionnaire.superseded') {
        return `answer:${requestId}`;
    }
    if (event.type === 'questionnaire.state' && isSettledQuestionnaireState(payloadObj)) {
        return `answer:${requestId}`;
    }
    return undefined;
}
/**
 * Wakes Bunny's current desktop main conversation when an open Bunny-assigned task (or a subagent
 * under it) blocks waiting for user approval or an `ask_user` answer.
 *
 * Guarantees:
 * - Resolves the coordinator's current root session when `assignerWasRoot` is set.
 * - Screens task-supplied detail text with the shared `writeReview.report` gate unless the target
 *   coordinator session runs on an unmanaged BYOK model; blocked text degrades to a detail-free wake.
 * - Drops requests resolved, answered, skipped, or superseded while the wake waited in the queue.
 * - Never joins a running IM Turn or interrupts an active coordinator Turn: items wait in a per-target
 *   queue and flush together as a standalone desktop Turn (`replyChannel = undefined`) once idle.
 * - Caps wake Turns to at most 3 per minute per coordinator session, coalescing bursts cleanly.
 */
export class AssignmentAttentionWakeService {
    options;
    wokenRequests = new Set();
    settledRequests = new Set();
    pendingByTarget = new Map();
    deliveriesByTarget = new Map();
    timers = new Map();
    flushing = new Set();
    unsubscribeEvents;
    closed = false;
    constructor(options) {
        this.options = options;
        if (options.events) {
            const sub = options.events.subscribe({
                next: (event) => {
                    if (this.closed)
                        return;
                    const settledKey = extractSettledRequestKey(event);
                    if (settledKey) {
                        this.recordSettledKey(settledKey);
                        return;
                    }
                    if (!TERMINAL_EVENTS.has(event.type))
                        return;
                    const sessionId = Reflect.get(event.payload, 'sessionId');
                    if (typeof sessionId === 'string' && this.pendingByTarget.has(sessionId)) {
                        this.scheduleFlush(sessionId, 0);
                    }
                },
            });
            this.unsubscribeEvents =
                typeof sub === 'function'
                    ? sub
                    : () => sub?.unsubscribe?.();
        }
    }
    recordSettledKey(key) {
        this.settledRequests.add(key);
        if (this.settledRequests.size > MAX_REMEMBERED_REQUESTS) {
            const oldest = this.settledRequests.values().next().value;
            if (oldest !== undefined)
                this.settledRequests.delete(oldest);
        }
        for (const targetSessionId of [...this.pendingByTarget.keys()]) {
            this.removePendingKey(targetSessionId, key);
        }
    }
    now() {
        return this.options.nowMs ? this.options.nowMs() : Date.now();
    }
    async close() {
        this.closed = true;
        this.unsubscribeEvents?.();
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
        this.pendingByTarget.clear();
    }
    async notifyWaiting(input) {
        if (this.closed)
            return false;
        const key = `${input.waitKind}:${input.requestId}`;
        if (this.wokenRequests.has(key) || this.settledRequests.has(key))
            return false;
        const assignment = await this.options.tasks.get(input.taskSessionId);
        if (!isAssignedByBunny(assignment) || assignment.completion)
            return false;
        const targetSessionId = await this.resolveTargetSessionId(assignment);
        if (!targetSessionId || targetSessionId === input.taskSessionId)
            return false;
        this.remember(key);
        const item = {
            key,
            input,
            assignerAgentName: assignment.assignerAgentName,
            assignerSessionId: assignment.assignerSessionId,
            assignerWasRoot: assignment.assignerWasRoot === true,
        };
        this.enqueueItem(targetSessionId, item);
        const coalesceMs = this.options.coalesceMs ?? 0;
        if (coalesceMs > 0) {
            this.scheduleFlush(targetSessionId, coalesceMs);
            return true;
        }
        return this.flushTarget(targetSessionId);
    }
    enqueueItem(targetSessionId, item) {
        const queue = this.pendingByTarget.get(targetSessionId) ?? [];
        if (!queue.some((existing) => existing.key === item.key)) {
            queue.push(item);
            this.pendingByTarget.set(targetSessionId, queue);
        }
    }
    scheduleFlush(targetSessionId, delayMs) {
        if (this.closed)
            return;
        const existing = this.timers.get(targetSessionId);
        if (existing !== undefined)
            clearTimeout(existing);
        const timer = setTimeout(() => {
            this.timers.delete(targetSessionId);
            settleInBackground(this.flushTarget(targetSessionId));
        }, Math.max(0, delayMs));
        this.timers.set(targetSessionId, timer);
    }
    rateLimitWaitMs(targetSessionId, nowMs) {
        const recent = (this.deliveriesByTarget.get(targetSessionId) ?? []).filter((atMs) => atMs > nowMs - ATTENTION_RATE_WINDOW_MS);
        this.deliveriesByTarget.set(targetSessionId, recent);
        const oldest = recent[0];
        if (recent.length < MAX_ATTENTION_TURNS_PER_WINDOW || oldest === undefined)
            return 0;
        return Math.max(1, oldest + ATTENTION_RATE_WINDOW_MS - nowMs);
    }
    async resolveTargetSessionId(assignment) {
        const assigner = await this.options.sessions.get(assignment.assignerSessionId);
        if (!assigner)
            return undefined;
        if (assignment.assignerWasRoot && this.options.agents?.currentRoot) {
            try {
                return await this.options.agents.currentRoot(assignment.assignerAgentName);
            }
            catch (error) {
                this.options.logger.warn({ assignerSessionId: assignment.assignerSessionId, error }, 'Assignment attention wake could not resolve current root; falling back to assigner');
            }
        }
        if (assigner.archived === true)
            return undefined;
        return assignment.assignerSessionId;
    }
    async redirectPendingToCurrentRoot(targetSessionId, queued, nowMs) {
        const firstRoot = queued.find((item) => item.assignerWasRoot);
        if (!firstRoot || !this.options.agents?.currentRoot) {
            return { effectiveTarget: targetSessionId, deferred: false };
        }
        const resolved = await this.resolveTargetSessionId(firstRoot);
        if (!resolved || resolved === targetSessionId) {
            return { effectiveTarget: targetSessionId, deferred: false };
        }
        this.pendingByTarget.delete(targetSessionId);
        for (const item of queued)
            this.enqueueItem(resolved, item);
        this.carryDeliveries(targetSessionId, resolved);
        const movedWait = this.rateLimitWaitMs(resolved, nowMs);
        if (movedWait > 0) {
            this.scheduleFlush(resolved, movedWait);
            return { effectiveTarget: resolved, deferred: true };
        }
        return { effectiveTarget: resolved, deferred: false };
    }
    async isItemStillWaiting(item) {
        if (this.settledRequests.has(item.key))
            return false;
        const requesterSessionId = item.input.requesterSessionId ?? item.input.taskSessionId;
        const requesterSession = await this.options.sessions.get(requesterSessionId);
        if (isStoppedSession(requesterSession))
            return false;
        const checker = this.options.facts?.isAttentionRequestPending;
        if (!checker)
            return true;
        if (!requesterSession)
            return false;
        return checker({
            waitKind: item.input.waitKind,
            requestId: item.input.requestId,
            sessionId: requesterSessionId,
            agentName: requesterSession.agentName ?? '',
        });
    }
    async collectLiveAttentionItems(effectiveTarget, activeBatch) {
        const liveItems = [];
        for (const item of activeBatch) {
            const latestAssignment = await this.options.tasks.get(item.input.taskSessionId);
            const taskSession = await this.options.sessions.get(item.input.taskSessionId);
            if (!isAssignedByBunny(latestAssignment) ||
                latestAssignment.completion ||
                isStoppedSession(taskSession) ||
                !(await this.isItemStillWaiting(item))) {
                this.removePendingKey(effectiveTarget, item.key);
                continue;
            }
            const title = escapeAssignmentData(taskSession?.title?.trim() || item.input.taskSessionId);
            const safeDetail = await this.sanitizeDetail(item.input.detail, item.input.taskSessionId, effectiveTarget);
            liveItems.push({ item, title, ...(safeDetail ? { safeDetail } : {}) });
        }
        return liveItems;
    }
    async isTargetSessionBusy(effectiveTarget) {
        const targetSession = await this.options.sessions.get(effectiveTarget);
        if (targetSession &&
            targetSession.sessionId === effectiveTarget &&
            targetSession.status === 'started') {
            if (!this.options.events)
                this.scheduleFlush(effectiveTarget, RETRY_BEAT_MS);
            return true;
        }
        return false;
    }
    buildAttentionOrigin(liveItems) {
        const first = liveItems[0];
        if (!first)
            return {};
        const base = {
            taskSessionId: first.item.input.taskSessionId,
            requestId: first.item.input.requestId,
            waitKind: first.item.input.waitKind,
        };
        if (liveItems.length === 1)
            return { assignmentAttention: base };
        return {
            assignmentAttention: {
                ...base,
                items: liveItems.map(({ item }) => ({
                    taskSessionId: item.input.taskSessionId,
                    requestId: item.input.requestId,
                    waitKind: item.input.waitKind,
                })),
            },
        };
    }
    async deliverAttentionBatch(effectiveTarget, liveItems) {
        const content = this.buildBatchContent(liveItems);
        const batchId = liveItems.map(({ item }) => item.key).join(',');
        try {
            const outcome = await this.options.conversation.ingress.steer({
                sessionId: effectiveTarget,
                source: 'communication',
                producerId: 'assignment-attention-wake',
                idempotencyKey: `assignment-attention:${batchId}`,
                requestedTurnId: `turn_assignment_attention_${randomUUID()}`,
                preDelivery: {
                    accept: async (admission) => {
                        if (admission.mode !== 'steered')
                            return;
                        if (await this.isForeignActiveTurn(effectiveTarget, admission.turnId)) {
                            throw new AttentionWakeDeferredError('foreign_turn_channel');
                        }
                        // Never interrupt an active coordinator Turn; wait until it settles.
                        throw new AttentionWakeDeferredError('coordinator_busy');
                    },
                },
                message: {
                    content,
                    attachments: [],
                    hideUserMessage: true,
                    origin: this.buildAttentionOrigin(liveItems),
                },
            });
            for (const { item } of liveItems)
                this.removePendingKey(effectiveTarget, item.key);
            const deliveredAt = this.now();
            this.deliveriesByTarget.set(effectiveTarget, [
                ...(this.deliveriesByTarget.get(effectiveTarget) ?? []),
                deliveredAt,
            ]);
            await this.observeCompletion(liveItems.map(({ item }) => item), outcome);
            if ((this.pendingByTarget.get(effectiveTarget)?.length ?? 0) > 0) {
                this.scheduleFlush(effectiveTarget, 0);
            }
            return true;
        }
        catch (error) {
            return this.handleDeliveryFailure(effectiveTarget, liveItems, error);
        }
    }
    handleDeliveryFailure(effectiveTarget, liveItems, error) {
        if (error instanceof AttentionWakeDeferredError) {
            if (!this.options.events)
                this.scheduleFlush(effectiveTarget, RETRY_BEAT_MS);
            return true;
        }
        for (const { item } of liveItems) {
            this.removePendingKey(effectiveTarget, item.key);
            this.wokenRequests.delete(item.key);
        }
        this.options.logger.warn({
            error,
            targetSessionId: effectiveTarget,
            requestIds: liveItems.map(({ item }) => item.input.requestId),
        }, 'Assignment attention wake failed');
        return false;
    }
    async flushTarget(targetSessionId) {
        if (this.closed)
            return false;
        if (this.flushing.has(targetSessionId))
            return true;
        const queued = this.pendingByTarget.get(targetSessionId);
        if (!queued || queued.length === 0) {
            this.pendingByTarget.delete(targetSessionId);
            return false;
        }
        this.flushing.add(targetSessionId);
        try {
            const nowMs = this.now();
            const waitMs = this.rateLimitWaitMs(targetSessionId, nowMs);
            if (waitMs > 0) {
                this.scheduleFlush(targetSessionId, waitMs);
                return true;
            }
            const { effectiveTarget, deferred } = await this.redirectPendingToCurrentRoot(targetSessionId, queued, nowMs);
            if (deferred)
                return true;
            const activeBatch = [...(this.pendingByTarget.get(effectiveTarget) ?? [])];
            const liveItems = await this.collectLiveAttentionItems(effectiveTarget, activeBatch);
            if (liveItems.length === 0)
                return false;
            if (await this.isTargetSessionBusy(effectiveTarget))
                return true;
            return await this.deliverAttentionBatch(effectiveTarget, liveItems);
        }
        finally {
            this.flushing.delete(targetSessionId);
        }
    }
    carryDeliveries(fromTarget, toTarget) {
        if (!this.deliveriesByTarget.has(toTarget)) {
            const existing = this.deliveriesByTarget.get(fromTarget);
            if (existing)
                this.deliveriesByTarget.set(toTarget, [...existing]);
        }
    }
    removePendingKey(targetSessionId, key) {
        const queue = this.pendingByTarget.get(targetSessionId);
        if (!queue)
            return;
        const filtered = queue.filter((entry) => entry.key !== key);
        if (filtered.length === 0)
            this.pendingByTarget.delete(targetSessionId);
        else
            this.pendingByTarget.set(targetSessionId, filtered);
    }
    async isForeignActiveTurn(targetSessionId, turnId) {
        const turnSources = this.options.turnSources;
        if (!turnSources)
            return false;
        let active;
        try {
            active = resolveTurnReplyChannel(await turnSources.resolveTurnSource(targetSessionId, turnId));
        }
        catch (error) {
            this.options.logger.warn({
                error: error instanceof Error ? error.message : String(error),
                sessionId: targetSessionId,
                turnId,
            }, 'Assignment attention wake could not read running Turn source');
            return false;
        }
        if (sameReplyChannel(active, undefined))
            return false;
        this.options.logger.warn({
            sessionId: targetSessionId,
            turnId,
            reason: 'foreign_turn_channel',
            activePlatform: active?.platform,
        }, 'Assignment attention wake held: running Turn belongs to an IM chat');
        return true;
    }
    async sanitizeDetail(detail, taskSessionId, targetSessionId) {
        const trimmed = detail?.trim();
        if (!trimmed)
            return undefined;
        const escaped = escapeAssignmentData(trimmed);
        const reviews = this.options.writeReview;
        if (!reviews?.report)
            return escaped;
        try {
            const byokReceiver = (await reviews.isByokSession?.(targetSessionId)) === true;
            if (byokReceiver)
                return escaped;
            const verdict = await reviews.report.check(trimmed);
            if (verdict.kind === 'block')
                return undefined;
            return escaped;
        }
        catch (error) {
            this.options.logger.warn({
                error: error instanceof Error ? error.message : String(error),
                taskSessionId,
                targetSessionId,
            }, 'Assignment attention detail review failed; omitting raw detail text');
            return undefined;
        }
    }
    buildBatchContent(items) {
        return items
            .map(({ item: { input }, title, safeDetail }) => {
            const link = formatBunnyLink({ kind: 'task', id: input.taskSessionId });
            const actionText = input.waitKind === 'approval' ? '等待你批准工具权限' : '等待你回答问题';
            const detailLine = safeDetail ? `\n待处理内容：${safeDetail}` : '';
            return [
                `<task-attention task_session_id="${escapeAssignmentData(input.taskSessionId)}" wait_kind="${input.waitKind}">`,
                `任务「${title}」（${link}）已进入「等你处理」（${actionText}）。${detailLine}`,
                '请通过 send_to_user 简短提醒用户前往该任务链接处理，不要替用户批准或作答。',
                '</task-attention>',
            ].join('\n');
        })
            .join('\n\n');
    }
    extractCompletionPromise(outcome) {
        if (!outcome || typeof outcome !== 'object' || !('completion' in outcome))
            return undefined;
        return outcome.completion;
    }
    isFailedTurnResult(result) {
        return (Boolean(result) &&
            typeof result === 'object' &&
            'status' in result &&
            result.status === 'failed');
    }
    async observeCompletion(items, outcome) {
        const completion = this.extractCompletionPromise(outcome);
        if (completion === undefined)
            return;
        try {
            const result = await completion;
            if (this.isFailedTurnResult(result)) {
                for (const item of items)
                    this.wokenRequests.delete(item.key);
                this.options.logger.warn({
                    requestIds: items.map((item) => item.input.requestId),
                    status: result.status,
                }, 'Assignment attention wake turn failed');
            }
        }
        catch (error) {
            for (const item of items)
                this.wokenRequests.delete(item.key);
            this.options.logger.warn({ error, requestIds: items.map((item) => item.input.requestId) }, 'Assignment attention wake completion rejected');
        }
    }
    remember(key) {
        this.wokenRequests.add(key);
        if (this.wokenRequests.size > MAX_REMEMBERED_REQUESTS) {
            const oldest = this.wokenRequests.values().next().value;
            if (oldest !== undefined)
                this.wokenRequests.delete(oldest);
        }
    }
}
//# sourceMappingURL=attention-wake.service.js.map