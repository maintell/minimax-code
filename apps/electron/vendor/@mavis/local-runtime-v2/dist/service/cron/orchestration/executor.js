import { createHash } from 'node:crypto';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import { SESSION_DELIVERY_ERROR, sanitizeBoundaryError, sanitizeErrorCode, } from './boundary-error.js';
import { CRON_DEFINITION_DELETED, CRON_DEFINITION_DELETED_ERROR, CRON_DEFINITION_PAUSED, CRON_DEFINITION_PAUSED_ERROR, CRON_DELIVERY_RETRY_EXHAUSTED, CRON_DELIVERY_RETRY_EXHAUSTED_ERROR, CRON_RUN_EXPIRED, CRON_RUN_EXPIRED_ERROR, } from '../errors.js';
const SESSION_CREATE_FAILED = 'SESSION_CREATE_FAILED';
const SESSION_DELIVERY_FAILED = 'SESSION_DELIVERY_FAILED';
const PROCESS_RESTARTED = 'PROCESS_RESTARTED';
const SESSION_CREATE_ERROR = 'Cron session creation failed';
const PROCESS_RESTARTED_ERROR = 'Cron run abandoned by a previous process';
/**
 * A scheduled Run older than this is settled instead of delivered: the moment it was
 * planned for is long gone, so waking a session with it is noise rather than a reminder.
 * Mirrors the busy-queue TTL that already discards cron messages which waited too long
 * (packages/agent-modules/cron/src/busy-queue.ts).
 */
const SCHEDULED_RUN_MAX_AGE_MS = 30 * 60 * 1_000;
/** Backoff saturates at 30s per attempt; this bounds the whole retry chain (~2.5 min). */
const MAX_DELIVERY_RETRY_ATTEMPTS = 8;
/** Handed-off runs whose first delivery has not reported yet, remembered this many. */
const MAX_HANDED_OFF_STARTS = 256;
const TARGET_SESSION_FAILURE_MESSAGES = {
    CRON_SESSION_TARGET_NOT_FOUND: 'Cron target session was not found',
    CRON_SESSION_TARGET_ARCHIVED: 'Cron target session is archived',
    CRON_SESSION_TARGET_AGENT_MISMATCH: 'Cron target session belongs to a different agent',
    CRON_SESSION_TARGET_PROJECT_MISMATCH: 'Cron target session belongs to a different project',
};
class CronExecutionError extends Error {
    code;
    name = 'CronExecutionError';
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/**
 * 调度回调与手动触发共享的唯一 Cron 执行循环。
 *
 * Scheduler 回调只持久化一条 pending 运行并快速返回；执行循环异步解析会话并投递轮次。
 * 所有终态迁移都经过 CronRun 仓储的比较并交换（CAS），使重复触发、进程重启和
 * 并发清空队列最终收敛到同一权威事实。
 */
export class CronExecutor {
    deps;
    inFlight = new Map();
    queue = [];
    pumpTail = Promise.resolve();
    pumpScheduled = false;
    closed = false;
    retryTimers = new Map();
    handedOffStarts = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    targetsMainConversation(agentName) {
        return this.deps.mainConversationAgents?.(agentName) === true;
    }
    /**
     * 兼容调用方的脱离请求链路手动触发入口。同步检查 requestId 所有权，冲突会
     * 向调用方抛错；接纳后的后台执行结果记录在持久化 CronRun 终态中。
     * 当前 HTTP 控制器使用 prepareManual，先取得持久化的 pending 运行再返回。
     */
    kickManual(request) {
        this.assertOpen();
        const existing = this.existingManualRun(request);
        if (existing) {
            this.enqueue(existing.runId, request.triggerMetric);
            return;
        }
        try {
            // All triggers commit admission synchronously and use the same pump.
            // A second detached manual tail could admit new work after close drained.
            const pending = this.resolveManualRun(request);
            this.enqueue(pending.runId, request.triggerMetric);
        }
        catch (error) {
            if (error instanceof CronExecutionError && error.code === 'CRON_RUN_ID_CONFLICT') {
                throw error;
            }
            // Preserve the compatibility entry's best-effort creation contract.
            // Product callers use prepareManual and observe creation failures.
        }
    }
    /**
     * 固定会话已归档时，触发在写入运行记录之前就被拦下：归档的对话收不到投递，
     * 留下一条必然失败的记录只会堆积在历史里。查询失败按未归档处理，交给执行时的会话校验。
     */
    async isTargetArchived(definition) {
        if (this.targetsMainConversation(definition.agentName) && !isSelfReminderId(definition.cronId))
            return false;
        const target = definition.sessionTarget;
        if (target.mode !== 'sessionId' || !target.sessionId)
            return false;
        try {
            return (await this.deps.sessionCreation.isTargetArchived?.(target.sessionId)) === true;
        }
        catch {
            return false;
        }
    }
    /**
     * Scheduler 回调入口。在 Cron 事务中持久化 pending 调度运行，已有记录时则收敛到
     * 同一记录，随后加入队列；该入口不等待会话工作。
     */
    acceptScheduledTrigger(envelope) {
        if (this.closed)
            return { accepted: false, errorCode: 'CRON_EXECUTOR_CLOSED' };
        try {
            const run = this.deps.db.transaction(() => {
                const definition = this.deps.definitions.getBySchedulerId(envelope.schedulerId);
                if (!definition)
                    return undefined;
                return this.deps.runs.insertPendingScheduled(definition.cronId, envelope.triggerId, this.deps.nowMs(), envelope.scheduledForMs);
            }, { behavior: 'immediate' });
            if (!run)
                return { accepted: false, errorCode: 'CRON_NOT_FOUND' };
            this.enqueue(run.runId, envelope.triggerMetric);
            return { accepted: true };
        }
        catch {
            return { accepted: false, errorCode: 'CRON_PERSIST_FAILED' };
        }
    }
    /**
     * 手动触发的产品入口：创建 pending 运行并等待会话关联，随后让投递继续在后台执行。
     * 调用方拿到的运行已具备可导航的 sessionId，运行终态仍由同一执行循环持久化。
     */
    async prepareManual(request) {
        this.assertOpen();
        const pending = this.resolveManualRun(request);
        return pending.status === 'pending'
            ? this.prepareSingleflight(pending, request.triggerMetric)
            : pending;
    }
    /** 执行一次手动投递；暂时拒绝时返回 pending，后续由持久化重试推进。 */
    async runManual(request) {
        this.assertOpen();
        const pending = this.resolveManualRun(request);
        return this.executeSingleflight(pending, request.triggerMetric);
    }
    /** 最多执行一条已入队运行；队列为空时返回 undefined。 */
    async drainOnce() {
        const queued = this.queue.shift();
        if (queued === undefined)
            return undefined;
        const current = this.deps.runs.get(queued.runId);
        if (!current)
            return undefined;
        if (current.status !== 'pending') {
            if (queued.triggerMetric) {
                this.deps.metrics.taskTriggered(queued.triggerMetric.task, queued.triggerMetric.source, 'skipped');
            }
            return current;
        }
        return this.executeSingleflight(current, queued.triggerMetric);
    }
    /** 持续处理直至队列清空，并按处理顺序返回所有终态运行。 */
    async drainAll() {
        const outcomes = [];
        for (;;) {
            const outcome = await this.drainOnce();
            if (!outcome)
                break;
            outcomes.push(outcome);
        }
        return outcomes;
    }
    /** 等待脱离请求链路的队列和所有已领取执行完成。 */
    async waitForIdle() {
        const outcomes = await Promise.allSettled([
            this.pumpTail,
            ...[...this.inFlight.values()].map((execution) => execution.completion),
        ]);
        const failed = outcomes.find((outcome) => outcome.status === 'rejected');
        if (failed?.status === 'rejected')
            throw failed.reason;
    }
    assertOpen() {
        if (this.closed) {
            throw new CronExecutionError('CRON_EXECUTOR_CLOSED', 'Cron executor is closed');
        }
    }
    /** 停止接收队列工作，并等待当前已领取运行写入数据库终态。 */
    async close() {
        this.closed = true;
        this.queue.splice(0);
        for (const timer of this.retryTimers.values())
            clearTimeout(timer);
        this.retryTimers.clear();
        await this.waitForIdle();
    }
    /**
     * 启动时恢复上一进程遗留的运行：
     * - 尚未领取的 pending 运行重新进入执行队列；
     * - 已持久化投递快照的运行复用 session/run 身份恢复，由 Turn 回执去重；
     * - 旧版本没有快照的已领取运行仍收敛为 failed(PROCESS_RESTARTED)。
     */
    async recoverPendingRuns() {
        this.assertOpen();
        const pending = this.listPendingRuns();
        const outcomes = [];
        for (const run of pending) {
            // Startup recovery runs after the runtime is ready; a run this process
            // is executing is not one a previous process abandoned.
            if (this.inFlight.has(run.runId))
                continue;
            if (run.executionClaimedAtMs === undefined || (run.deliveryInput && run.sessionId)) {
                this.enqueue(run.runId);
                continue;
            }
            const failedAtMs = this.deps.nowMs();
            const marked = this.deps.runs.markFailed({
                runId: run.runId,
                failedAtMs,
                errorCode: PROCESS_RESTARTED,
                error: PROCESS_RESTARTED_ERROR,
            });
            if (!marked) {
                this.warn(run, 'recovery-failed', 'failed');
            }
            const resolved = this.deps.runs.get(run.runId);
            if (resolved)
                outcomes.push(resolved);
        }
        const drained = await this.drainAll();
        // 覆盖离线期间过期的单次提醒和旧版本遗留的已结束提醒。
        retireBestEffort(() => this.deps.lifecycle.retireFinishedSelfReminders(this.deps.nowMs()));
        return [...outcomes, ...drained];
    }
    enqueue(runId, triggerMetric) {
        if (this.closed)
            return;
        if (!this.queue.some((queued) => queued.runId === runId)) {
            this.queue.push({ runId, ...(triggerMetric ? { triggerMetric } : {}) });
        }
        this.schedulePump();
    }
    schedulePump() {
        if (this.pumpScheduled || this.closed)
            return;
        this.pumpScheduled = true;
        this.pumpTail = this.continuePump(this.pumpTail);
    }
    async continuePump(previous) {
        try {
            await previous;
        }
        catch {
            // 前一轮错误只返回给对应等待者，后续队列仍可继续处理。
        }
        try {
            while (!this.closed) {
                const outcome = await this.drainOnce();
                if (!outcome)
                    break;
            }
        }
        finally {
            this.pumpScheduled = false;
            if (!this.closed && this.queue.length > 0)
                this.schedulePump();
        }
    }
    existingManualRun(request) {
        const existing = this.findManualRun(request);
        if (!existing)
            return undefined;
        this.assertManualOwnership(request.cronId, existing);
        return existing;
    }
    resolveManualRun(request) {
        const existing = this.existingManualRun(request);
        if (existing)
            return existing;
        try {
            return this.createManualRun(request);
        }
        catch (error) {
            const raced = this.resolveRacedManualRun(request);
            if (raced)
                return raced;
            throw normalizeCreateManualError(error);
        }
    }
    assertManualOwnership(cronId, run) {
        if (run.cronId !== cronId || run.triggerSource !== 'manual') {
            throw new CronExecutionError('CRON_RUN_ID_CONFLICT', 'Cron runId belongs to a different definition or trigger source');
        }
    }
    createManualRun(request) {
        return this.deps.db.transaction(() => {
            if (request.requestId) {
                const existing = this.deps.runs.getByManualRequestId(request.requestId);
                if (existing) {
                    this.assertManualOwnership(request.cronId, existing);
                    return existing;
                }
                return this.deps.lifecycle.createManualRun(request.cronId, this.deps.nowMs(), request.requestId);
            }
            if (request.runId) {
                const existing = this.findManualRun(request);
                if (existing) {
                    this.assertManualOwnership(request.cronId, existing);
                    return existing;
                }
                // Legacy direct callers supplied a stable runId. Store it as the
                // manual idempotency key while the repository keeps ownership of
                // the Run identifier.
                return this.deps.lifecycle.createManualRun(request.cronId, this.deps.nowMs(), request.runId);
            }
            return this.deps.lifecycle.createManualRun(request.cronId, this.deps.nowMs());
        }, { behavior: 'immediate' });
    }
    resolveRacedManualRun(request) {
        const raced = this.findManualRun(request);
        if (!raced)
            return undefined;
        this.assertManualOwnership(request.cronId, raced);
        return raced;
    }
    findManualRun(request) {
        if (request.requestId) {
            return (this.deps.runs.getByManualRequestId(request.requestId) ??
                this.deps.runs.get(`manual-request:${createHash('sha256').update(request.requestId).digest('hex')}`));
        }
        if (!request.runId)
            return undefined;
        return this.deps.runs.get(request.runId) ?? this.deps.runs.getByManualRequestId(request.runId);
    }
    executeSingleflight(pending, triggerMetric) {
        return this.getOrStartExecution(pending, triggerMetric).completion;
    }
    async prepareSingleflight(pending, triggerMetric) {
        const result = await this.getOrStartExecution(pending, triggerMetric).ready;
        if (result.kind === 'ready')
            return result.run;
        throw result.error;
    }
    getOrStartExecution(pending, triggerMetric) {
        const active = this.inFlight.get(pending.runId);
        if (active)
            return active;
        let settleReady = () => undefined;
        const ready = new Promise((resolve) => {
            settleReady = resolve;
        });
        const completion = this.executeDeferred(pending, settleReady, triggerMetric);
        const execution = {
            ready,
            completion,
            // 手动产品入口只等待 ready；预先观察后台执行的拒绝，完整结果仍由
            // runManual、队列泵和 waitForIdle 读取 completion。
            observedCompletion: observeCompletion(completion),
        };
        this.inFlight.set(pending.runId, execution);
        return execution;
    }
    async executeDeferred(pending, settleReady, triggerMetric) {
        await Promise.resolve();
        try {
            const outcome = await this.executePending(pending, settleReady, triggerMetric);
            this.retireAfterSelfReminderRun(outcome);
            return outcome;
        }
        catch (error) {
            settleReady({ kind: 'error', error });
            throw error;
        }
        finally {
            this.inFlight.delete(pending.runId);
        }
    }
    async executePending(pending, settleReady, triggerMetric) {
        if (pending.status !== 'pending')
            return settlePrepared(settleReady, pending);
        if ((pending.retryAttempt ?? 0) >= MAX_DELIVERY_RETRY_ATTEMPTS) {
            // The retry budget is spent: settle instead of deferring again, so the failure is
            // visible in the run history rather than retried every 30s forever.
            return settlePrepared(settleReady, this.finishFailed(pending, CRON_DELIVERY_RETRY_EXHAUSTED, CRON_DELIVERY_RETRY_EXHAUSTED_ERROR, ''));
        }
        if (pending.retryAtMs !== undefined && pending.retryAtMs > this.deps.nowMs()) {
            this.scheduleRetry(pending);
            return settlePrepared(settleReady, pending);
        }
        const claimed = pending.deliveryInput && pending.sessionId
            ? pending
            : this.deps.runs.claimExecution(pending.runId, this.deps.nowMs());
        if (!claimed) {
            if (triggerMetric) {
                this.deps.metrics.taskTriggered(triggerMetric.task, triggerMetric.source, 'skipped');
            }
            return settlePrepared(settleReady, this.requireRun(pending.runId));
        }
        return this.executeClaimed(claimed, settleReady, triggerMetric);
    }
    async executeClaimed(claimed, settleReady, triggerMetric) {
        const startedAtMs = Date.now();
        let agentName = 'unknown';
        let outcome;
        let handedOff = false;
        try {
            // A missed moment is not replayed: a scheduled Run whose planned time is long gone
            // is settled here, before a session is created or a turn is admitted. Manual Runs
            // are user-initiated and keep their existing behaviour.
            if (isExpiredScheduledRun(claimed, this.deps.nowMs())) {
                outcome = settlePrepared(settleReady, this.finishFailed(claimed, CRON_RUN_EXPIRED, CRON_RUN_EXPIRED_ERROR, ''));
                return outcome;
            }
            // A retry reuses its frozen snapshot rather than the current definition, but a
            // definition deleted or cancelled since then withdraws the delivery: settle the
            // Run here, before the session would admit a turn only to have it rejected.
            const definition = this.deps.definitions.get(claimed.cronId);
            const executionInput = definition
                ? (claimed.deliveryInput ?? currentExecutionInput(definition))
                : undefined;
            if (!executionInput) {
                outcome = settlePrepared(settleReady, this.finishFailed(claimed, CRON_DEFINITION_DELETED, CRON_DEFINITION_DELETED_ERROR, ''));
                return outcome;
            }
            agentName = executionInput.agentName;
            const target = await this.attachRunSession(claimed, executionInput);
            if ('settled' in target) {
                outcome = settlePrepared(settleReady, target.settled);
                return outcome;
            }
            settleReady({ kind: 'ready', run: this.requireRun(claimed.runId) });
            // A run handed off reports when its taker delivers it, once per attempt as a retry here does.
            this.rememberHandedOffStart(claimed.runId, startedAtMs, triggerMetric);
            outcome = await this.deliverClaimed(executionInput, claimed, target.sessionId, () => {
                handedOff = true;
            });
            return outcome;
        }
        finally {
            if (!handedOff) {
                this.handedOffStarts.delete(claimed.runId);
                this.reportExecutionMetrics(agentName, outcome, startedAtMs, triggerMetric);
            }
        }
    }
    /**
     * The Session a run goes to on this attempt, attached to the run. A main-conversation schedule
     * (not a self reminder) resolves the Agent's current Root on every attempt, so a Root replaced
     * since the run was claimed takes it; any other run keeps the Session it has.
     */
    async attachRunSession(run, input) {
        const mainConversation = this.targetsMainConversation(input.agentName);
        let sessionId;
        try {
            sessionId =
                mainConversation && !isSelfReminderId(run.cronId)
                    ? await this.createExecutionSession(run, input)
                    : (run.sessionId ?? (await this.createExecutionSession(run, input)));
        }
        catch (error) {
            const failure = targetSessionFailure(error);
            return { settled: this.finishFailed(run, failure.code, failure.message, '') };
        }
        if (!this.deps.runs.attachSession(run.runId, sessionId, input, {
            replaceSession: mainConversation,
        })) {
            return { settled: this.resolveConflict(run, 'session-attach-conflict', 'pending') };
        }
        return { sessionId };
    }
    /** Where a run handed off this attempt started, for the taker's first delivery to report. */
    rememberHandedOffStart(runId, startedAtMs, triggerMetric) {
        this.handedOffStarts.set(runId, { startedAtMs, ...(triggerMetric ? { triggerMetric } : {}) });
        if (this.handedOffStarts.size > MAX_HANDED_OFF_STARTS) {
            const oldest = this.handedOffStarts.keys().next().value;
            if (oldest !== undefined)
                this.handedOffStarts.delete(oldest);
        }
    }
    /**
     * Delivers a run its session ports handed off, once, for the taker that holds it. The checks
     * and the retry budget are the ones a run delivered here goes through: its retries spent or its
     * planned moment 30 minutes past, it is settled undelivered; a Session that cannot take it now
     * defers it as the next retry of this run (1 s doubling to 30 s, at most 8), and the taker is
     * told when to try again instead of this executor scheduling the retry.
     */
    async deliverHandedOff(runId) {
        const run = this.deps.runs.get(runId);
        const input = run?.deliveryInput;
        if (!run || run.status !== 'pending' || !run.sessionId || !input)
            return { result: 'settled' };
        // The first attempt reports from the moment the run was claimed, with its trigger.
        const first = this.handedOffStarts.get(runId);
        this.handedOffStarts.delete(runId);
        const startedAtMs = first?.startedAtMs ?? Date.now();
        const settled = await this.settleHandedOff(run, input);
        const outcome = settled.run ?? this.deps.runs.get(runId);
        this.reportExecutionMetrics(input.agentName, outcome, startedAtMs, first?.triggerMetric);
        if (settled.run)
            this.retireAfterSelfReminderRun(settled.run);
        return settled.result;
    }
    async settleHandedOff(run, input) {
        const ended = handedOffEnd(run, this.deps.nowMs());
        if (ended) {
            const failed = this.finishFailed(run, ended.code, ended.error, '');
            return {
                run: failed,
                result: { result: failed.status === 'failed' ? ended.result : 'settled' },
            };
        }
        const target = await this.attachRunSession(run, input);
        if ('settled' in target) {
            const settled = target.settled;
            return {
                run: settled,
                result: { result: settled.status === 'failed' ? 'failed' : 'settled' },
            };
        }
        const delivery = await this.deliver(input, run, target.sessionId, true);
        return this.settleHandedOffDelivery(run, input, delivery);
    }
    /** How one delivery a taker asked for settles the run. */
    settleHandedOffDelivery(run, input, delivery) {
        if (delivery.delivered) {
            const delivered = this.deps.runs.markDelivered(run.runId, this.deps.nowMs())
                ? this.requireRun(run.runId)
                : this.resolveConflict(run, 'terminal-conflict', 'delivered');
            return {
                run: delivered,
                result: { result: delivered.status === 'delivered' ? 'delivered' : 'settled' },
            };
        }
        if (delivery.retryable) {
            const deferred = this.deferDelivery(run, false);
            if (deferred.status === 'pending' && deferred.retryAtMs !== undefined)
                return { result: { result: 'busy', retryAtMs: deferred.retryAtMs } };
            return { run: deferred, result: { result: 'settled' } };
        }
        const failed = this.finishFailed(run, delivery.errorCode, delivery.error, input.prompt);
        return {
            run: failed,
            result: { result: isWithdrawal(delivery.errorCode) ? 'withdrawn' : 'failed' },
        };
    }
    async deliverClaimed(input, run, sessionId, onHandedOff) {
        const delivery = await this.deliver(input, run, sessionId);
        if (!delivery.delivered) {
            // Its taker delivers it later; no retry is scheduled meanwhile.
            if (delivery.handedOff) {
                onHandedOff();
                return this.requireRun(run.runId);
            }
            if (delivery.retryable)
                return this.deferDelivery(run);
            return this.finishFailed(run, delivery.errorCode, delivery.error, input.prompt);
        }
        if (!this.deps.runs.markDelivered(run.runId, this.deps.nowMs())) {
            return this.resolveConflict(run, 'terminal-conflict', 'delivered');
        }
        return this.requireRun(run.runId);
    }
    /** The next retry of a run the Session could not take; scheduled here unless a taker holds it. */
    deferDelivery(run, scheduleRetry = true) {
        if ((run.retryAttempt ?? 0) >= MAX_DELIVERY_RETRY_ATTEMPTS) {
            return this.finishFailed(run, CRON_DELIVERY_RETRY_EXHAUSTED, CRON_DELIVERY_RETRY_EXHAUSTED_ERROR, '');
        }
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(run.retryAttempt ?? 0, 5));
        if (!this.deps.runs.deferDelivery(run.runId, this.deps.nowMs() + delay)) {
            return this.resolveConflict(run, 'terminal-conflict', 'pending');
        }
        const deferred = this.requireRun(run.runId);
        if (scheduleRetry)
            this.scheduleRetry(deferred);
        return deferred;
    }
    async createExecutionSession(claimed, executionInput) {
        const created = await this.deps.sessionCreation.create({
            agentName: executionInput.agentName,
            cronId: claimed.cronId,
            cronName: executionInput.cronName,
            runId: claimed.runId,
            runCreatedAtMs: claimed.createdAtMs,
            sessionTarget: executionInput.sessionTarget,
            project: executionInput.project,
            model: executionInput.model,
        });
        const sessionId = requireSessionId(created.sessionId);
        const pendingFixedTarget = executionInput.sessionTarget.mode === 'sessionId' && !executionInput.sessionTarget.sessionId;
        if (this.targetsMainConversation(executionInput.agentName) || !pendingFixedTarget) {
            return sessionId;
        }
        return this.bindPendingFixedSession(claimed.cronId, sessionId);
    }
    async bindPendingFixedSession(cronId, createdSessionId) {
        let bound;
        try {
            bound = this.deps.definitions.bindPendingTargetSession(cronId, createdSessionId, this.deps.nowMs());
        }
        catch (error) {
            await discardSessionBestEffort(this.deps.sessionCreation, createdSessionId);
            throw error;
        }
        if (bound.sessionTarget.mode !== 'sessionId' || !bound.sessionTarget.sessionId) {
            throw new Error('Cron fixed session binding did not produce a target session');
        }
        const boundSessionId = bound.sessionTarget.sessionId;
        if (boundSessionId !== createdSessionId) {
            await discardSessionBestEffort(this.deps.sessionCreation, createdSessionId);
        }
        return boundSessionId;
    }
    reportExecutionMetrics(agentName, outcome, startedAtMs, triggerMetric) {
        const result = executionMetricResult(outcome);
        this.deps.metrics.taskExecuted(agentName, result, Date.now() - startedAtMs);
        if (result === 'failure') {
            this.deps.metrics.taskFailed(agentName, outcome?.errorCode ?? 'UNKNOWN');
        }
        if (!triggerMetric)
            return;
        this.deps.metrics.taskTriggered(triggerMetric.task, triggerMetric.source, triggerMetricOutcome(outcome));
    }
    scheduleRetry(run) {
        if (this.closed || this.retryTimers.has(run.runId))
            return;
        // Re-enqueue even at the retry limit so executePending can settle the run.
        const delay = Math.max(1, (run.retryAtMs ?? this.deps.nowMs()) - this.deps.nowMs());
        const timer = setTimeout(() => {
            this.retryTimers.delete(run.runId);
            this.enqueue(run.runId);
        }, Math.min(delay, 30_000));
        timer.unref();
        this.retryTimers.set(run.runId, timer);
    }
    /** 自提醒运行落终态后，软删同会话已结束的提醒。 */
    retireAfterSelfReminderRun(run) {
        if (!isSelfReminderId(run.cronId) || run.status === 'pending')
            return;
        retireBestEffort(() => {
            const target = this.deps.definitions.get(run.cronId)?.sessionTarget;
            if (target?.mode !== 'sessionId' || !target.sessionId)
                return;
            this.deps.lifecycle.retireFinishedSelfReminders(this.deps.nowMs(), target.sessionId);
        });
    }
    /**
     * Whether this run lands in a conversation that already exists instead of one the run creates.
     *
     * Mirrors the reuse branch in `session-creation.adapter.ts`: a bound fixed target resolves an
     * existing Session, while an unbound one still creates its first conversation and binds it
     * afterwards. A main-conversation schedule resolves the Agent's Root conversation, which also
     * already exists. Self reminders stay on the fixed-target path so their own conversation wins.
     */
    deliversIntoExistingConversation(executionInput, cronId) {
        if (this.targetsMainConversation(executionInput.agentName) && !isSelfReminderId(cronId)) {
            return true;
        }
        const target = executionInput.sessionTarget;
        return target.mode === 'sessionId' && (target.sessionId?.trim() ?? '') !== '';
    }
    async deliver(executionInput, pending, sessionId, handedOff = false) {
        // A conversation the user already owns keeps its own model: the definition neither overrides
        // this run nor leaves a different one behind. Only a conversation the run creates takes it.
        const model = this.deliversIntoExistingConversation(executionInput, pending.cronId)
            ? undefined
            : executionInput.model;
        try {
            return await this.deps.delivery.deliver({
                cronId: pending.cronId,
                runId: pending.runId,
                sessionId,
                agentName: executionInput.agentName,
                cronName: executionInput.cronName,
                text: executionInput.prompt,
                ...(model === undefined ? {} : { model }),
                ...(handedOff ? { handedOff: true } : {}),
                ...(pending.scheduledForMs === undefined ? {} : { scheduledForMs: pending.scheduledForMs }),
                beforeDelivery: async () => {
                    const current = this.deps.definitions.get(pending.cronId);
                    // A soft-deleted definition withdraws every Run, manual included.
                    if (!current) {
                        throw new CronExecutionError(CRON_DEFINITION_DELETED, CRON_DEFINITION_DELETED_ERROR);
                    }
                    // A manual Run is the user pressing "run now": pausing the schedule must not
                    // take that away. Only the missing-definition check above applies to it.
                    if (pending.triggerSource !== 'scheduled')
                        return;
                    const job = this.deps.scheduler.get(current.schedulerId);
                    if (!job) {
                        throw new CronExecutionError(CRON_DEFINITION_DELETED, CRON_DEFINITION_DELETED_ERROR);
                    }
                    // Pausing must also stop a first delivery already in flight: the definition is
                    // still there, but its schedule was cancelled after this Run was admitted.
                    // Only an explicit cancel fences the delivery. 'completed' and 'expired' are how
                    // a schedule ends its own life: Scheduler.trigger marks a once job, or a recurring
                    // job that reached maxRuns, 'completed' BEFORE it invokes the handler, so the Run
                    // that firing produced must still be delivered.
                    if (job.state === 'cancelled') {
                        throw new CronExecutionError(CRON_DEFINITION_PAUSED, CRON_DEFINITION_PAUSED_ERROR);
                    }
                },
            });
        }
        catch (error) {
            if (error instanceof CronExecutionError) {
                return { delivered: false, errorCode: error.code, error: error.message };
            }
            return {
                delivered: false,
                errorCode: SESSION_DELIVERY_FAILED,
                error: SESSION_DELIVERY_ERROR,
            };
        }
    }
    finishFailed(pending, errorCode, error, requestText) {
        const failedAtMs = this.deps.nowMs();
        const sanitizedCode = sanitizeErrorCode(errorCode, requestText) ?? SESSION_DELIVERY_FAILED;
        const sanitizedError = sanitizeBoundaryError(error, requestText);
        const marked = this.deps.runs.markFailed({
            runId: pending.runId,
            failedAtMs,
            errorCode: sanitizedCode,
            ...(sanitizedError ? { error: sanitizedError } : {}),
        });
        if (!marked)
            return this.resolveConflict(pending, 'terminal-conflict', 'failed');
        return this.requireRun(pending.runId);
    }
    resolveConflict(pending, event, requestedStatus) {
        const current = this.deps.runs.get(pending.runId);
        this.warnContext(pending, current?.status ?? 'missing', event, requestedStatus);
        if (current)
            return current;
        throw new CronExecutionError('CRON_RUN_FACT_MISSING', 'Cron run fact is missing');
    }
    warn(run, event, requestedStatus) {
        this.warnContext(run, run.status, event, requestedStatus);
    }
    warnContext(run, currentStatus, event, requestedStatus) {
        try {
            this.deps.logger.warn({
                component: 'cron-executor',
                event,
                cronId: run.cronId,
                runId: run.runId,
                currentStatus,
                requestedStatus,
            }, 'Cron run conflict preserved the existing fact');
        }
        catch {
            // 可观测性逻辑严禁改变 Cron 运行的权威结果。
        }
    }
    requireRun(runId) {
        const current = this.deps.runs.get(runId);
        if (current)
            return current;
        throw new CronExecutionError('CRON_RUN_FACT_MISSING', 'Cron run fact is missing');
    }
    listPendingRuns() {
        return this.deps.runs.listPending();
    }
}
async function discardSessionBestEffort(sessionCreation, sessionId) {
    try {
        await sessionCreation.discard?.(sessionId);
    }
    catch {
        // The durable fixed-session winner remains authoritative even if orphan cleanup fails.
    }
}
function retireBestEffort(retire) {
    try {
        retire();
    }
    catch {
        // 软删只影响列表展示；失败不改变 Run 终态，下一次运行或启动清扫会重试。
    }
}
function normalizeCreateManualError(error) {
    if (isCronNotFound(error)) {
        return new CronExecutionError('CRON_DEFINITION_NOT_FOUND', 'Cron definition was not found for manual execution');
    }
    return error;
}
function currentExecutionInput(definition) {
    if (!definition)
        return undefined;
    return {
        agentName: definition.agentName,
        cronName: definition.name,
        prompt: definition.prompt,
        sessionTarget: definition.sessionTarget,
        ...(definition.project === undefined ? {} : { project: definition.project }),
        ...(definition.model === undefined ? {} : { model: definition.model }),
    };
}
function settlePrepared(settleReady, run) {
    settleReady({ kind: 'ready', run });
    return run;
}
async function observeCompletion(completion) {
    try {
        await completion;
    }
    catch {
        // The persisted CronRun terminal state remains authoritative for background failures.
    }
}
function isCronNotFound(error) {
    return (typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'CRON_NOT_FOUND');
}
function targetSessionFailure(error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = error.code;
        if (typeof code === 'string' && code in TARGET_SESSION_FAILURE_MESSAGES) {
            const stableCode = code;
            return { code: stableCode, message: TARGET_SESSION_FAILURE_MESSAGES[stableCode] };
        }
    }
    return { code: SESSION_CREATE_FAILED, message: SESSION_CREATE_ERROR };
}
function requireSessionId(value) {
    if (typeof value !== 'string')
        throw new TypeError('Cron session creation returned no sessionId');
    const sessionId = value.trim();
    if (sessionId.length === 0 || sessionId !== value) {
        throw new TypeError('Cron session creation returned an invalid sessionId');
    }
    return sessionId;
}
function isExpiredScheduledRun(run, nowMs) {
    if (run.triggerSource !== 'scheduled')
        return false;
    // Compare against the moment the firing was planned for. createdAtMs is when the Run row
    // was written, which for a machine that slept is already hours after the planned moment,
    // so measuring age from it can never detect a missed window. Rows written before
    // scheduled_for_ms existed carry NULL: fall back to createdAtMs so an upgrade never
    // mass-expires history that is already in flight.
    const plannedAtMs = run.scheduledForMs ?? run.createdAtMs;
    return nowMs - plannedAtMs >= SCHEDULED_RUN_MAX_AGE_MS;
}
/**
 * How a handed-off run ends without being delivered, in the order a retry here checks: its retry
 * budget spent, then a scheduled run's planned moment 30 minutes (or more) past.
 */
function handedOffEnd(run, nowMs) {
    if ((run.retryAttempt ?? 0) >= MAX_DELIVERY_RETRY_ATTEMPTS)
        return {
            code: CRON_DELIVERY_RETRY_EXHAUSTED,
            error: CRON_DELIVERY_RETRY_EXHAUSTED_ERROR,
            result: 'exhausted',
        };
    if (isExpiredScheduledRun(run, nowMs))
        return { code: CRON_RUN_EXPIRED, error: CRON_RUN_EXPIRED_ERROR, result: 'expired' };
    return undefined;
}
/** A delivery refused because its schedule was deleted or paused while the run waited. */
function isWithdrawal(errorCode) {
    return errorCode === CRON_DEFINITION_DELETED || errorCode === CRON_DEFINITION_PAUSED;
}
function executionMetricResult(run) {
    if (run?.status === 'delivered')
        return 'success';
    if (run?.status === 'pending')
        return 'skipped';
    return 'failure';
}
function triggerMetricOutcome(run) {
    if (run?.status === 'delivered')
        return 'executed';
    if (run?.status === 'pending')
        return 'skipped';
    return 'error';
}
//# sourceMappingURL=executor.js.map