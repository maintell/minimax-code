import { settleInBackground } from '../../service/plugin-system/index.js';
import { requireBackgroundTaskConversation, isBackgroundTaskChildSession, } from '@mavis/agent-tools/desktop';
import { logger } from '@mavis/shared/local-runtime-logging/logger';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';
import { isTerminalTaskStatus } from '@mavis/background-task/local';
import { startConversationBackgroundTaskDeliveryTurn } from './background-task-conversation-delivery.js';
import { resolveTurnReplyChannel, sameReplyChannel, } from '../../service/channel-system/index.js';
import { createDeliveryTaskPreview, selectDeliveryBatch, } from './background-task-delivery-batch.js';
import { isDeliveryDeferred, isTaskDeliverySuppressed, isUserStopWindowOpen, persistStoppedTaskDelivery, userStopAdmissionHold, } from '../../service/background-task/index.js';
const DELIVERY_RETRY_DELAYS_MS = [1_000, 2_000, 5_000];
const DELIVERY_BURST_WINDOW_MS = 60_000;
const DELIVERY_RECOVERY_INITIAL_MS = 60_000;
const DELIVERY_RECOVERY_MAX_MS = 300_000;
const MAX_DELIVERY_TURNS_PER_WINDOW = 3;
const MAX_DELIVERY_BURST_SESSIONS = 2_048;
const MAX_ACKNOWLEDGED_TASKS = 2_048;
const MAX_ACTIVATED_DELIVERY_RETRIES = 2;
const CLOSED_WAKE_RECOVERY_PAGE_SIZE = 100;
const deliverySchedulers = new WeakMap();
const activeDeliverySchedulers = new Set();
const deliveryBursts = new WeakMap();
const closedHosts = new WeakSet();
const closedTaskRoutes = new WeakMap();
/** Bound once the task owner exists; until then every result takes the ordinary delivery. */
export function bindClosedTaskBackgroundRoute(host, route) {
    closedTaskRoutes.set(host, route);
    route.handDelivery?.bindRedelivery?.((taskIds) => {
        for (const taskId of taskIds)
            scheduleLocalBackgroundTaskDelivery(host, taskId);
    });
}
/** Restores held wakes from task history without replaying ordinary undelivered results. */
export async function recoverClosedTaskBackgroundDelivery(host, signal, readRequestedDeliveries) {
    const route = closedTaskRoutes.get(host);
    const recordedWakePage = route?.recordedWakePage;
    if (!recordedWakePage)
        return;
    let afterSeq = 0;
    const pending = new Set();
    try {
        while (!signal.aborted) {
            const { taskOwners, nextSeq } = await retryRecoveryRead(() => recordedWakePage(afterSeq, CLOSED_WAKE_RECOVERY_PAGE_SIZE), afterSeq);
            await collectRecoveryTasks(host, pending, taskOwners, afterSeq);
            if (nextSeq === undefined)
                break;
            afterSeq = nextSeq;
        }
        if (route?.ownsUnreportedDelivery) {
            await collectRequestedDeliveries(pending, readRequestedDeliveries, route.ownsUnreportedDelivery, signal);
        }
    }
    finally {
        if (!signal.aborted)
            for (const taskId of pending)
                scheduleLocalBackgroundTaskDelivery(host, taskId);
    }
}
async function collectRequestedDeliveries(pending, read, ownsUnreportedDelivery, signal) {
    const byOwner = new Map();
    let afterTaskId = '';
    while (!signal.aborted) {
        const { tasks, nextTaskId } = read(afterTaskId, CLOSED_WAKE_RECOVERY_PAGE_SIZE);
        for (const task of tasks) {
            if (signal.aborted)
                return;
            if (pending.has(task.taskId))
                continue;
            let eligible = byOwner.get(task.ownerSessionId);
            if (!eligible) {
                eligible = ownsUnreportedDelivery(task.ownerSessionId);
                byOwner.set(task.ownerSessionId, eligible);
            }
            if (await eligible)
                pending.add(task.taskId);
        }
        if (nextTaskId === undefined)
            return;
        afterTaskId = nextTaskId;
    }
}
async function collectRecoveryTasks(host, pending, taskOwners, afterSeq) {
    if (taskOwners.size === 0)
        return;
    try {
        const { items } = await retryRecoveryRead(() => host.backgroundTaskService.list({
            taskIds: [...taskOwners.keys()],
            undeliveredOnly: true,
            excludeDeliveryDeferred: true,
            limit: taskOwners.size,
        }), afterSeq);
        for (const task of items) {
            if (!task.isDeleted && taskOwners.get(task.taskId) === task.ownerSessionId)
                pending.add(task.taskId);
        }
    }
    catch (error) {
        logger.warn({ afterSeq, error }, 'Skipping an unreadable closed-task background result page');
    }
}
async function retryRecoveryRead(read, afterSeq) {
    try {
        return await read();
    }
    catch (error) {
        logger.warn({ afterSeq, error }, 'Retrying a closed-task background recovery read');
        return read();
    }
}
export function closeLocalBackgroundTaskDelivery(host) {
    closedHosts.add(host);
    deliverySchedulers.get(host)?.close();
}
export function scheduleLocalBackgroundTaskDelivery(host, taskId) {
    if (closedHosts.has(host))
        return;
    let scheduler = deliverySchedulers.get(host);
    if (!scheduler) {
        scheduler = new LocalBackgroundTaskDeliveryScheduler(host);
        deliverySchedulers.set(host, scheduler);
    }
    scheduler.schedule(taskId);
}
export async function hasPendingBackgroundTaskDelivery(ownerSessionId, host) {
    if (host) {
        if (closedHosts.has(host))
            return false;
        const scheduler = deliverySchedulers.get(host);
        return scheduler ? await scheduler.hasPendingForSession(ownerSessionId) : false;
    }
    for (const scheduler of activeDeliverySchedulers) {
        if (await scheduler.hasPendingForSession(ownerSessionId))
            return true;
    }
    return false;
}
/** @internal Single-task ingress for delivery integration tests; production uses the scheduler. */
export async function startLocalBackgroundTaskDeliveryTurn(host, taskId) {
    const task = await host.backgroundTaskService.get(taskId);
    if (!shouldDeliverTask(task))
        return 'skipped';
    return deliverBatch({
        host,
        ownerSessionId: task.ownerSessionId,
        previews: [createDeliveryTaskPreview(task)],
        taskIds: [taskId],
    });
}
async function deliverBatch(input) {
    const { host, ownerSessionId, previews, taskIds } = input;
    if (!(await admitSessionForDelivery(host, ownerSessionId, previews, taskIds)))
        return 'skipped';
    if (isUserStopWindowOpen(host, ownerSessionId)) {
        recordDeliverySuppressed(host, 'user_stop_window');
        logDeliverySuppressed(ownerSessionId, taskIds, 'user_stop_window');
        return 'busy';
    }
    const reservation = reserveDeliveryTurn(host, ownerSessionId);
    if (!reservation) {
        recordBurstLimit(host);
        return 'deferred';
    }
    let delivered = false;
    try {
        const result = await executeReservedBatchDelivery(input);
        delivered = result === 'delivered';
        return result;
    }
    finally {
        if (!delivered)
            reservation.delivered = Math.max(0, reservation.delivered - 1);
    }
}
async function executeReservedBatchDelivery(input) {
    const { host, ownerSessionId, previews, taskIds } = input;
    const snapshot = await host.backgroundTaskService.reminderSnapshot(ownerSessionId);
    const candidates = await Promise.all(taskIds.map((taskId) => host.backgroundTaskService.get(taskId)));
    recordSuppressedTargets(host, ownerSessionId, taskIds);
    const unreadIds = new Set(candidates
        .filter((task) => isEligibleDeliveryTask(host, ownerSessionId, task))
        .map((task) => task.taskId));
    const tasks = previews.filter((task) => unreadIds.has(task.taskId));
    if (closedHosts.has(host) || tasks.length === 0)
        return 'skipped';
    const closedTask = await routeToClosedTask(host, ownerSessionId, tasks, candidates);
    if (closedTask)
        return closedTask;
    if (isUserStopWindowOpen(host, ownerSessionId)) {
        recordDeliverySuppressed(host, 'user_stop_window_recheck');
        logDeliverySuppressed(ownerSessionId, taskIds, 'user_stop_window_recheck');
        return 'busy';
    }
    const reply = await resolveReplyChannel(host, ownerSessionId, candidates, unreadIds);
    return startConversationBackgroundTaskDeliveryTurn({
        host,
        conversation: requireBackgroundTaskConversation(host),
        ownerSessionId,
        tasks,
        ...reply,
        batchTaskIds: taskIds,
        observedTerminalCount: snapshot.terminalTotal,
        ...(input.deliveryAttempt ? { deliveryAttempt: input.deliveryAttempt } : {}),
        ...(input.onActivatedTurnFailed ? { onActivatedTurnFailed: input.onActivatedTurnFailed } : {}),
        holdAtAdmission: (admission) => evaluateAdmissionHold({
            host,
            ownerSessionId,
            tasks,
            taskIds,
            admission,
            replyChannel: reply.replyChannel,
        }),
    });
}
function recordSuppressedTargets(host, ownerSessionId, taskIds) {
    const suppressedIds = taskIds.filter((taskId) => isTaskDeliverySuppressed(host, taskId));
    if (suppressedIds.length > 0) {
        recordDeliverySuppressed(host, 'user_stop_target', suppressedIds.length);
        logDeliverySuppressed(ownerSessionId, suppressedIds, 'user_stop_target');
    }
}
async function evaluateAdmissionHold(input) {
    const { host, ownerSessionId, tasks, taskIds, admission, replyChannel } = input;
    if (!(await admitSessionForDelivery(host, ownerSessionId, tasks, taskIds))) {
        recordDeliverySuppressed(host, 'session_archived');
        logDeliverySuppressed(ownerSessionId, taskIds, 'session_archived', {
            ...admission,
            result: 'skipped',
        });
        return 'skipped';
    }
    const hold = userStopAdmissionHold(host, ownerSessionId, tasks.map((task) => task.taskId));
    if (hold) {
        const count = 'suppressedIds' in hold ? hold.suppressedIds.length : 1;
        recordDeliverySuppressed(host, hold.reason, count);
        logDeliverySuppressed(ownerSessionId, 'suppressedIds' in hold ? hold.suppressedIds : taskIds, hold.reason, { ...admission, result: hold.result });
        return hold.result;
    }
    return foreignTurnChannelHold({ host, ownerSessionId, taskIds, admission, replyChannel });
}
/** A batch's delivery, through the bound owner of its Session when that owner takes it. */
function handOrDeliver(host, ownerSessionId, taskIds, deliver) {
    const handoff = closedTaskRoutes.get(host)?.handDelivery;
    let accepted = false;
    try {
        accepted = handoff?.accepts(ownerSessionId) === true;
    }
    catch {
        // An owner that cannot judge leaves the batch to this delivery.
    }
    return handoff && accepted ? handoff.hand(ownerSessionId, taskIds, deliver) : deliver();
}
async function routeToClosedTask(host, ownerSessionId, previews, candidates) {
    const route = closedTaskRoutes.get(host);
    if (!route)
        return undefined;
    const full = new Map(candidates.flatMap((task) => (task ? [[task.taskId, task]] : [])));
    // The full task carries its output and child Session; the preview's description is bounded.
    const tasks = previews.map((preview) => ({
        ...(full.get(preview.taskId) ?? preview),
        ...(preview.description === undefined ? {} : { description: preview.description }),
    }));
    const outcome = await route.deliver(ownerSessionId, tasks, async (deliveredTaskIds) => {
        await host.backgroundTaskService.markDelivered(ownerSessionId, [...deliveredTaskIds]);
    }, async (taskIds) => {
        if (!mayDeliverToSession(host, await host.getSessionById(ownerSessionId)))
            return new Set();
        const current = await Promise.all(taskIds.map((taskId) => host.backgroundTaskService.get(taskId)));
        if (isUserStopWindowOpen(host, ownerSessionId))
            return undefined;
        return new Set(current
            .filter((task) => isEligibleDeliveryTask(host, ownerSessionId, task))
            .map((task) => task.taskId));
    });
    if (outcome === false || outcome === 'unhandled')
        return undefined;
    if (outcome === 'busy')
        return 'busy';
    // Closed-task delivery owns the pending wake. Its history lets startup recover it,
    // and onDelivered marks the background task only after the wake is accepted.
    if (outcome === 'deferred')
        return 'skipped';
    // Consumed: the task Session's next round does not report them again.
    await host.backgroundTaskService.markDelivered(ownerSessionId, tasks.map((task) => task.taskId));
    return 'skipped';
}
/** Best-effort: a lookup failure only keeps the wake's reply on the desktop. */
async function resolveReplyChannel(host, ownerSessionId, candidates, unreadIds) {
    const route = closedTaskRoutes.get(host);
    const tasks = candidates.filter((task) => !!task && unreadIds.has(task.taskId));
    if (!route?.replyChannel || tasks.length === 0)
        return {};
    try {
        const replyChannel = await route.replyChannel(ownerSessionId, tasks);
        return replyChannel ? { replyChannel } : {};
    }
    catch (error) {
        logger.warn({ sessionId: ownerSessionId, error: error instanceof Error ? error.message : String(error) }, 'Background task reply channel lookup failed; the reply stays on the desktop');
        return {};
    }
}
/**
 * Holds a completion notice that would join a Turn belonging to ANOTHER chat.
 *
 * A notice answers in the chat its work was started from. Joining a running
 * Turn of a different chat makes that Turn's final reply — the whole Turn's,
 * not just this notice — go to the wrong chat, and the chat the work came from
 * never hears about it. So a foreign Turn is treated exactly like a busy
 * Session: `busy`, which the scheduler retries and which eventually activates
 * a Turn of its own whose reply goes back to `replyChannel`.
 *
 * Only a `steered` admission can be foreign: an `activated` one started a Turn
 * of its own and carries its own reply address. An unreadable source proves
 * nothing about the chat, so it keeps today's behaviour rather than withholding
 * a notice forever.
 */
async function foreignTurnChannelHold(input) {
    const { host, ownerSessionId, taskIds, admission, replyChannel } = input;
    if (admission.mode !== 'steered')
        return undefined;
    const turnSource = closedTaskRoutes.get(host)?.turnSource;
    if (!turnSource)
        return undefined;
    let active;
    try {
        active = resolveTurnReplyChannel(await turnSource(ownerSessionId, admission.turnId));
    }
    catch (error) {
        logger.warn({
            sessionId: ownerSessionId,
            turnId: admission.turnId,
            error: error instanceof Error ? error.message : String(error),
        }, 'Background task delivery could not read the running Turn source; joining it as before');
        return undefined;
    }
    if (sameReplyChannel(active, replyChannel))
        return undefined;
    incrementMetric(host.metricsClient, 'background_task_delivery_foreign_chat_wait_attempts_total', 1, {});
    logDeliverySuppressed(ownerSessionId, taskIds, 'foreign_turn_channel', {
        ...admission,
        result: 'busy',
        activePlatform: active?.platform,
        replyPlatform: replyChannel?.platform,
    });
    return 'busy';
}
function recordDeliverySuppressed(host, reason, count = 1) {
    try {
        host.metricsClient?.counter('background_task_delivery_suppressed_total', count, { reason });
    }
    catch {
        // Telemetry must not turn a deliberate suppression into a retry storm.
    }
}
function logDeliverySuppressed(ownerSessionId, taskIds, reason, admission) {
    try {
        logger.info({
            event: 'background_task_delivery_suppressed',
            sessionId: ownerSessionId,
            taskIds: [...taskIds],
            reason,
            ...(admission ?? {}),
        }, 'Held local background task delivery');
    }
    catch {
        // Diagnostics must not change the delivery result or abandon retries.
    }
}
class LocalBackgroundTaskDeliveryScheduler {
    host;
    sessions = new Map();
    lookups = new Set();
    lookupPromises = new Map();
    acknowledged = new Set();
    lookupTimers = new Map();
    constructor(host) {
        this.host = host;
        activeDeliverySchedulers.add(this);
    }
    close() {
        activeDeliverySchedulers.delete(this);
        for (const state of this.sessions.values())
            if (state.timer)
                clearTimeout(state.timer);
        for (const timer of this.lookupTimers.values())
            clearTimeout(timer);
        this.sessions.clear();
        this.lookupPromises.clear();
        this.lookupTimers.clear();
        this.acknowledged.clear();
    }
    async hasPendingForSession(ownerSessionId) {
        if (closedHosts.has(this.host))
            return false;
        if (this.lookupPromises.size > 0) {
            await Promise.allSettled([...this.lookupPromises.values()]);
        }
        const state = this.sessions.get(ownerSessionId);
        if (!state)
            return false;
        return (state.pending.size > 0 ||
            state.cooling.length > 0 ||
            state.inFlight ||
            state.batch !== undefined);
    }
    schedule(taskId) {
        if (closedHosts.has(this.host) ||
            this.acknowledged.has(taskId) ||
            this.lookups.has(taskId) ||
            this.lookupTimers.has(taskId))
            return;
        const p = this.runTrackedLookup(taskId);
        this.lookupPromises.set(taskId, p);
        settleInBackground(p);
    }
    async runTrackedLookup(taskId) {
        try {
            await this.enqueue(taskId, 0);
        }
        finally {
            this.lookupPromises.delete(taskId);
        }
    }
    async enqueue(taskId, attempts, recoveryDelayMs) {
        this.lookups.add(taskId);
        try {
            const task = await this.host.backgroundTaskService.get(taskId);
            if (closedHosts.has(this.host) || this.acknowledged.has(taskId) || !shouldDeliverTask(task))
                return;
            const preview = createDeliveryTaskPreview(task);
            const state = this.ensureSessionState(task.ownerSessionId);
            if (state.queued.has(taskId))
                return;
            state.queued.add(taskId);
            state.pending.set(taskId, preview);
            if (!state.inFlight && !state.batch)
                this.scheduleNext(task.ownerSessionId, state);
        }
        catch (error) {
            this.warn(taskId, error);
            this.retryLookup(taskId, attempts, recoveryDelayMs);
        }
        finally {
            this.lookups.delete(taskId);
        }
    }
    ensureSessionState(ownerSessionId) {
        let state = this.sessions.get(ownerSessionId);
        if (!state) {
            state = { pending: new Map(), queued: new Set(), cooling: [], inFlight: false };
            this.sessions.set(ownerSessionId, state);
        }
        return state;
    }
    retryLookup(taskId, attempts, recoveryDelayMs) {
        const fastDelayMs = DELIVERY_RETRY_DELAYS_MS[attempts];
        const delayMs = fastDelayMs ?? nextRecoveryDelayMs(recoveryDelayMs);
        if (!closedHosts.has(this.host)) {
            const timer = setTimeout(() => {
                this.lookupTimers.delete(taskId);
                settleInBackground(this.enqueue(taskId, Math.min(attempts + 1, DELIVERY_RETRY_DELAYS_MS.length), fastDelayMs === undefined ? delayMs : undefined));
            }, delayMs);
            timer.unref?.();
            this.lookupTimers.set(taskId, timer);
        }
    }
    async run(ownerSessionId, state) {
        if (closedHosts.has(this.host) || state.inFlight)
            return;
        const batch = state.batch ?? this.takeNextBatch(state);
        if (!batch) {
            this.scheduleNext(ownerSessionId, state);
            return;
        }
        state.inFlight = true;
        state.batch = batch;
        try {
            let result;
            try {
                result = await handOrDeliver(this.host, ownerSessionId, batch.taskIds, () => deliverBatch({
                    host: this.host,
                    ownerSessionId,
                    previews: batch.previews,
                    taskIds: batch.taskIds,
                    deliveryAttempt: batch.activatedRetries ?? 0,
                    onActivatedTurnFailed: (error) => {
                        settleInBackground(this.retryAfterActivatedTurnFailure(ownerSessionId, batch, error));
                    },
                }));
            }
            catch (error) {
                this.warn(ownerSessionId, error);
                result = 'failed';
            }
            this.finishBatch(ownerSessionId, state, batch, result);
        }
        finally {
            state.inFlight = false;
        }
    }
    async readTaskForRetry(taskId) {
        try {
            return { kind: 'ok', task: await this.host.backgroundTaskService.get(taskId) };
        }
        catch {
            return { kind: 'error' };
        }
    }
    async retryAfterActivatedTurnFailure(ownerSessionId, failedBatch, error) {
        const nextActivatedRetry = (failedBatch.activatedRetries ?? 0) + 1;
        if (closedHosts.has(this.host) || nextActivatedRetry > MAX_ACTIVATED_DELIVERY_RETRIES)
            return;
        this.warn(ownerSessionId, error);
        for (const taskId of failedBatch.taskIds)
            this.acknowledged.delete(taskId);
        const previews = await this.filterEligibleRetryPreviews(ownerSessionId, failedBatch);
        if (previews.length === 0)
            return;
        const state = this.ensureSessionState(ownerSessionId);
        const taskIds = previews.map((preview) => preview.taskId);
        for (const taskId of taskIds)
            state.queued.add(taskId);
        const retryCandidate = {
            taskIds,
            previews,
            attempts: nextActivatedRetry - 1,
            activatedRetries: nextActivatedRetry,
        };
        this.enqueueActivatedRetryCandidate(ownerSessionId, state, retryCandidate);
    }
    enqueueActivatedRetryCandidate(ownerSessionId, state, retryCandidate) {
        if (!state.inFlight && !state.batch) {
            state.batch = retryCandidate;
            this.retryBatch(ownerSessionId, state, retryCandidate);
            return;
        }
        const delayMs = DELIVERY_RETRY_DELAYS_MS[retryCandidate.attempts] ??
            nextRecoveryDelayMs(retryCandidate.recoveryDelayMs);
        retryCandidate.attempts += 1;
        retryCandidate.retryAtMs = Date.now() + delayMs;
        state.cooling.push(retryCandidate);
        if (!state.inFlight) {
            this.scheduleNext(ownerSessionId, state);
        }
    }
    async filterEligibleRetryPreviews(ownerSessionId, failedBatch) {
        const reads = await Promise.all(failedBatch.taskIds.map(async (taskId) => ({
            taskId,
            outcome: await this.readTaskForRetry(taskId),
        })));
        if (closedHosts.has(this.host))
            return [];
        const eligibleIds = new Set();
        for (const { taskId, outcome } of reads) {
            // Transient store read errors must preserve the preview for retry rather than
            // treating the task as deleted; formal delivery re-validates eligibility.
            if (outcome.kind === 'error' ||
                isEligibleDeliveryTask(this.host, ownerSessionId, outcome.task)) {
                eligibleIds.add(taskId);
            }
        }
        return failedBatch.previews.filter((preview) => eligibleIds.has(preview.taskId));
    }
    finishBatch(ownerSessionId, state, batch, result) {
        if (result === 'deferred') {
            this.deferBatch(ownerSessionId, state, batch);
            return;
        }
        if (result === 'failed' || result === 'busy') {
            this.retryBatch(ownerSessionId, state, batch);
            return;
        }
        for (const taskId of batch.taskIds)
            state.queued.delete(taskId);
        if (result === 'delivered' && !closedHosts.has(this.host))
            this.acknowledge(batch);
        state.batch = undefined;
        this.scheduleNext(ownerSessionId, state);
        this.maybeWakeQueueAfterDelivery(ownerSessionId, state);
    }
    maybeWakeQueueAfterDelivery(ownerSessionId, state) {
        if (state.pending.size > 0 || state.cooling.length > 0 || closedHosts.has(this.host))
            return;
        try {
            this.host.wakeSessionQueueAfterDependencyRelease?.(ownerSessionId);
        }
        catch {
            // Queue wake failures never invalidate completed background delivery.
        }
    }
    deferBatch(ownerSessionId, state, batch) {
        // An attempted batch keeps its idempotency key because a failed response may hide an ACK.
        if (batch.attempts === 0) {
            const pending = [...state.pending];
            state.pending.clear();
            for (const preview of batch.previews)
                state.pending.set(preview.taskId, preview);
            for (const [taskId, preview] of pending)
                state.pending.set(taskId, preview);
            state.batch = undefined;
        }
        this.defer(ownerSessionId, state, remainingDeliveryWindowMs(this.host, ownerSessionId));
    }
    retryBatch(ownerSessionId, state, batch) {
        const delayMs = DELIVERY_RETRY_DELAYS_MS[batch.attempts];
        if (delayMs !== undefined) {
            batch.attempts += 1;
            this.defer(ownerSessionId, state, delayMs);
            return;
        }
        // Preserve attempted batches while fresh work gets its own transport budget.
        batch.recoveryDelayMs = nextRecoveryDelayMs(batch.recoveryDelayMs);
        batch.retryAtMs = Date.now() + batch.recoveryDelayMs;
        state.cooling.push(batch);
        state.batch = undefined;
        this.scheduleNext(ownerSessionId, state);
    }
    acknowledge(batch) {
        for (const taskId of batch.taskIds) {
            this.acknowledged.add(taskId);
            if (this.acknowledged.size <= MAX_ACKNOWLEDGED_TASKS)
                continue;
            const oldest = this.acknowledged.values().next().value;
            if (oldest !== undefined)
                this.acknowledged.delete(oldest);
        }
    }
    takeNextBatch(state) {
        const due = state.cooling.findIndex((batch) => (batch.retryAtMs ?? 0) <= Date.now());
        if (due >= 0)
            return state.cooling.splice(due, 1)[0];
        if (state.pending.size === 0)
            return undefined;
        const previews = selectDeliveryBatch(state.pending);
        const taskIds = previews.map((task) => task.taskId);
        for (const taskId of taskIds)
            state.pending.delete(taskId);
        return { taskIds, previews, attempts: 0 };
    }
    scheduleNext(ownerSessionId, state) {
        if (state.pending.size > 0) {
            this.defer(ownerSessionId, state, 0);
        }
        else if (state.cooling.length > 0) {
            const next = state.cooling.reduce((earliest, batch) => Math.min(earliest, batch.retryAtMs ?? Date.now()), Number.POSITIVE_INFINITY);
            this.defer(ownerSessionId, state, Math.max(0, next - Date.now()));
        }
        else {
            this.sessions.delete(ownerSessionId);
        }
    }
    defer(ownerSessionId, state, delayMs) {
        if (closedHosts.has(this.host))
            return;
        const timerAtMs = Date.now() + delayMs;
        if (state.timer && state.timerAtMs !== undefined && state.timerAtMs <= timerAtMs)
            return;
        if (state.timer)
            clearTimeout(state.timer);
        state.timerAtMs = timerAtMs;
        state.timer = setTimeout(() => {
            state.timer = undefined;
            state.timerAtMs = undefined;
            settleInBackground(this.run(ownerSessionId, state));
        }, delayMs);
        state.timer.unref?.();
    }
    warn(identity, error) {
        const noticeIdentity = identity.length <= 160 ? identity : `${identity.slice(0, 160)}…`;
        try {
            this.host.matrixLogger?.warn({ sessionId: 'local-background-task-delivery', turnId: noticeIdentity }, `Local background task delivery failed for ${noticeIdentity}: ${error instanceof Error ? error.message : String(error)}`);
        }
        catch {
            // Diagnostic sinks cannot abandon an accepted notification or its bounded retries.
        }
    }
}
function nextRecoveryDelayMs(previousMs) {
    return Math.min(previousMs === undefined ? DELIVERY_RECOVERY_INITIAL_MS : previousMs * 2, DELIVERY_RECOVERY_MAX_MS);
}
function remainingDeliveryWindowMs(host, ownerSessionId) {
    const burst = deliveryBursts.get(host)?.get(ownerSessionId);
    const remainingMs = burst && burst.delivered >= MAX_DELIVERY_TURNS_PER_WINDOW
        ? Math.max(0, burst.windowStartedAt + DELIVERY_BURST_WINDOW_MS - host.nowMs())
        : 0;
    return remainingMs + 1 + Math.floor(Math.random() * 100);
}
function shouldDeliverTask(task) {
    return (!!task && !task.isDeleted && isTerminalTaskStatus(task.status) && task.deliveredAt === undefined);
}
function isEligibleDeliveryTask(host, ownerSessionId, task) {
    return (shouldDeliverTask(task) &&
        task.ownerSessionId === ownerSessionId &&
        !isDeliveryDeferred(task) &&
        !isTaskDeliverySuppressed(host, task.taskId));
}
function reserveDeliveryTurn(host, ownerSessionId) {
    const burst = getDeliveryBurst(host, ownerSessionId);
    if (burst.delivered >= MAX_DELIVERY_TURNS_PER_WINDOW)
        return undefined;
    burst.delivered += 1;
    return burst;
}
function getDeliveryBurst(host, ownerSessionId) {
    let bySession = deliveryBursts.get(host);
    if (!bySession) {
        bySession = new Map();
        deliveryBursts.set(host, bySession);
    }
    const now = host.nowMs();
    const existing = bySession.get(ownerSessionId);
    if (existing && now - existing.windowStartedAt < DELIVERY_BURST_WINDOW_MS) {
        bySession.delete(ownerSessionId);
        bySession.set(ownerSessionId, existing);
        return existing;
    }
    const fresh = { windowStartedAt: now, delivered: 0 };
    bySession.set(ownerSessionId, fresh);
    if (bySession.size > MAX_DELIVERY_BURST_SESSIONS) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined)
            bySession.delete(oldest);
    }
    return fresh;
}
function recordBurstLimit(host) {
    try {
        host.metricsClient?.counter('background_task_delivery_suppressed_total', 1, {
            reason: 'session_burst_limit',
        });
    }
    catch {
        // Telemetry must not turn a deliberate suppression into a retry storm.
    }
}
async function admitSessionForDelivery(host, ownerSessionId, previews, taskIds) {
    const session = await host.getSessionById(ownerSessionId);
    if (mayDeliverToSession(host, session))
        return true;
    if (session?.archived)
        await settleArchivedSessionDelivery(host, previews, taskIds);
    return false;
}
async function settleArchivedSessionDelivery(host, previews, taskIds) {
    const service = host.backgroundTaskService;
    if (typeof service.patch !== 'function')
        return;
    const patcher = { patch: service.patch.bind(host.backgroundTaskService) };
    const previewById = new Map(previews.map((task) => [task.taskId, task]));
    await Promise.all(taskIds.map(async (taskId) => {
        const current = (typeof service.get === 'function' ? await service.get(taskId) : undefined) ??
            previewById.get(taskId);
        if (current)
            await persistStoppedTaskDelivery(current, patcher);
    }));
}
function mayDeliverToSession(host, session) {
    return (!closedHosts.has(host) &&
        !!session &&
        !session.archived &&
        !isBackgroundTaskChildSession(session));
}
//# sourceMappingURL=background-task-delivery.js.map