import { QuotaAutoResumeCoordinator } from './coordinator.js';
import { arrivalJitterMs, decideQuotaResetResume, describeQuotaAutoResumeError as describe, evaluateSessionGuardDropReason, evaluateSessionPlanningSkip, isPersistedTransientRecheckPlan, isQuotaWindowRestored, isTerminalRescheduleSkip, shouldHoldDuePlansForConfirmation, } from './reset-decision.js';
import { QuotaAutoResumeTurnTracker } from './turn-tracker.js';
import { QUOTA_AUTO_RESUME_MAX_AUTO_RETRY, QUOTA_AUTO_RESUME_STALE_MS, QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS, quotaAutoResumeTurnKey as turnKey, } from './contracts.js';
/**
 * Continues an ordinary conversation Turn that ended on the product quota code
 * (42212) once the account's own 5h Token Plan window resets.
 *
 * Resumptions run strictly one at a time, re-check remaining quota before each
 * subsequent queued Session, and hold multi-Session batches or hidden Mini App
 * Sessions for explicit Desktop confirmation.
 */
export class QuotaAutoResumeServiceImpl {
    ports;
    store;
    state;
    coordinator;
    reconciling;
    pumping;
    pumpAgain = false;
    closed = false;
    constructor(ports, store) {
        this.ports = ports;
        this.store = store;
        this.state = new QuotaAutoResumeTurnTracker(ports);
        this.coordinator = new QuotaAutoResumeCoordinator(undefined, this.ports.nowMs());
    }
    async noteTurnStarted(turn) {
        if (this.closed)
            return;
        const key = turnKey(turn);
        if (!this.state.turnStartedAt.has(key)) {
            this.state.turnStartedAt.set(key, this.ports.nowMs());
        }
        if (this.state.autoResumeTurns.has(key) || this.state.orphanedTurns.has(key))
            return;
        if (this.state.deactivatedSessions.has(turn.sessionId) &&
            this.state.openingResumes.has(turn.sessionId)) {
            return;
        }
        this.coordinator.markConfirmationQuotaStale();
        this.state.deactivatedSessions.delete(turn.sessionId);
        this.state.clearSessionCoordinationFlags(turn.sessionId);
        this.state.bumpSessionEpoch(turn.sessionId);
        const removedRuntimeState = this.coordinator.removeSession(turn.sessionId, {
            keepActive: this.state.hasInFlightTurnForSession(turn.sessionId),
        });
        if (!this.readPlan(turn.sessionId)) {
            if (removedRuntimeState)
                this.emitStateChanged();
            return;
        }
        await this.evictSessionBestEffort(turn.sessionId, 'user-took-over');
    }
    async settleTurn(settlement) {
        if (this.closed)
            return;
        const { startedAtMs, carried, wasOrphaned } = this.state.consumeTurnTracking(settlement);
        const wasAutoResumeTurn = carried !== undefined || wasOrphaned;
        this.state.confirmedSessions.delete(settlement.sessionId);
        this.state.earlyResetSessions.delete(settlement.sessionId);
        this.coordinator.clearActive(settlement.sessionId);
        const quotaFailed = settlement.status === 'failed' && settlement.quotaExceeded;
        try {
            if (quotaFailed)
                await this.plan(settlement, carried, startedAtMs);
        }
        catch (error) {
            this.state.logWarn('plan_failed', {
                session_id: settlement.sessionId,
                error: describe(error),
            });
        }
        finally {
            if (wasAutoResumeTurn) {
                queueMicrotask(() => void this.advanceAfterAutoResumeSettlement(quotaFailed));
            }
        }
    }
    async advanceAfterAutoResumeSettlement(quotaFailed) {
        if (this.closed)
            return;
        try {
            if (quotaFailed) {
                await this.rescheduleQueuedRemainder();
                this.emitStateChanged();
            }
            await this.pumpSerialQueue();
        }
        catch (error) {
            this.state.logWarn('serial_advance_failed', { error: describe(error) });
        }
    }
    async abandonTurn(turn) {
        if (this.closed)
            return;
        const { carried, wasOrphaned } = this.state.consumeTurnTracking({
            ...turn,
            status: 'aborted',
            quotaExceeded: false,
        });
        this.state.confirmedSessions.delete(turn.sessionId);
        this.state.earlyResetSessions.delete(turn.sessionId);
        this.coordinator.clearActive(turn.sessionId);
        if (carried !== undefined || wasOrphaned) {
            queueMicrotask(() => void this.pumpSerialQueue());
        }
    }
    async reconcile(reason) {
        let shouldPump = false;
        const previous = this.reconciling;
        const run = (async () => {
            await previous;
            shouldPump = await this.runReconcile(reason);
        })();
        this.reconciling = run;
        try {
            await run;
        }
        finally {
            if (this.reconciling === run) {
                this.reconciling = undefined;
            }
        }
        if (shouldPump) {
            await this.pumpSerialQueue();
        }
    }
    markPersistedPlansForStartupRecheck() {
        for (const existing of this.listPlans()) {
            if (!this.state.createdInThisProcess.has(existing.sessionId)) {
                this.state.transientRecheckSessions.add(existing.sessionId);
            }
        }
    }
    dispatchReconciledDuePlans(reason, duePlans) {
        if (reason === 'quota-reset') {
            for (const entry of duePlans)
                this.state.earlyResetSessions.add(entry.plan.sessionId);
        }
        if (shouldHoldDuePlansForConfirmation(duePlans) || this.coordinator.hasPendingConfirmation()) {
            this.holdDuePlans(reason, duePlans);
            return false;
        }
        this.enqueueDuePlans(reason, duePlans);
        return true;
    }
    async runReconcile(reason) {
        if (this.closed || !this.ports.desktopHost)
            return false;
        if (!this.ports.enabled()) {
            await this.applySetting(false);
            return false;
        }
        if (reason === 'startup')
            this.markPersistedPlansForStartupRecheck();
        const duePlans = await this.collectDuePlans(reason);
        if (duePlans.length === 0)
            return false;
        return this.dispatchReconciledDuePlans(reason, duePlans);
    }
    async collectDuePlans(reason) {
        const now = this.ports.nowMs();
        const restored = new Map();
        const duePlans = [];
        for (const plan of this.listPlans()) {
            const outcome = await this.inspectPlanOnReconcile(plan, reason, now, restored);
            if (outcome)
                duePlans.push(outcome);
        }
        return duePlans.filter((entry) => this.isPlanStillActive(entry.plan, entry.epoch));
    }
    holdDuePlans(reason, duePlans) {
        const candidates = duePlans.map((entry) => ({
            sessionId: entry.plan.sessionId,
            isMiniApp: entry.isMiniApp,
        }));
        const preemptUnconfirmed = new Set(candidates
            .map((item) => item.sessionId)
            .filter((sessionId) => !this.state.confirmedSessions.has(sessionId)));
        for (const entry of duePlans)
            this.state.clearTimer(entry.plan.sessionId);
        if (!this.coordinator.holdForConfirmation(candidates, {
            preemptUnconfirmed,
            nowMs: this.ports.nowMs(),
            fromReconcile: true,
        })) {
            return;
        }
        this.state.log('held_for_confirmation', {
            reason,
            count: candidates.length,
            miniapp_count: candidates.filter((item) => item.isMiniApp).length,
        });
        this.emitStateChanged();
    }
    enqueueDuePlans(reason, duePlans) {
        for (const entry of duePlans) {
            this.state.clearTimer(entry.plan.sessionId);
            this.state.log('reconciled', {
                reason,
                action: 'retry-now',
                session_id: entry.plan.sessionId,
                turn_id: entry.plan.turnId,
                resume_at_ms: entry.plan.resumeAtMs,
            });
        }
        const first = duePlans[0]?.plan;
        const verifyFirst = this.state.hasInFlightAutoResume() ||
            (first ? this.requiresQuotaVerification(first, false) : false);
        this.coordinator.enqueueSerial(duePlans.map((entry) => entry.plan.sessionId), { verifyFirstQuota: verifyFirst });
    }
    async getState() {
        await this.hydrateMiniAppTags();
        return this.coordinator.snapshot(this.listPlans());
    }
    async confirmPending(batchId) {
        if (this.closed || !this.ports.desktopHost)
            return this.getState();
        const quotaStale = this.coordinator.isConfirmationQuotaStale(this.ports.nowMs());
        const confirmed = this.coordinator.takeConfirmed(batchId);
        if (!confirmed || confirmed.length === 0)
            return this.getState();
        for (const sessionId of confirmed)
            this.state.confirmedSessions.add(sessionId);
        const firstPlan = confirmed[0] ? this.readPlan(confirmed[0]) : undefined;
        const verifyFirst = quotaStale ||
            this.state.hasInFlightAutoResume() ||
            (firstPlan ? this.requiresQuotaVerification(firstPlan, false) : false);
        this.coordinator.enqueueSerial(confirmed, { verifyFirstQuota: verifyFirst });
        this.emitStateChanged();
        await this.pumpSerialQueue();
        return this.getState();
    }
    async dismissPending(batchId) {
        const targets = this.coordinator.peekConfirmationBatch(batchId);
        if (!targets || targets.length === 0)
            return this.getState();
        let firstError;
        let changed = false;
        for (const sessionId of targets) {
            try {
                await this.forgetSessionInternal(sessionId, 'batch-dismissed', {
                    preserveConfirmationBatchId: true,
                    emit: false,
                });
                changed = true;
            }
            catch (error) {
                firstError ??= error;
                this.state.logWarn('dismiss_persist_failed', {
                    session_id: sessionId,
                    error: describe(error),
                });
            }
        }
        if (changed)
            this.emitStateChanged();
        if (firstError !== undefined)
            throw firstError;
        return this.getState();
    }
    async applySetting(enabled) {
        if (enabled || this.closed)
            return;
        const dropped = this.listPlans();
        const hadRuntimeState = this.coordinator.snapshot(dropped).pendingConfirmation !== null || dropped.length > 0;
        this.state.clearAllTimers();
        for (const plan of dropped)
            this.state.bumpSessionEpoch(plan.sessionId);
        for (const sessionId of [...this.state.openingResumes.keys()]) {
            this.state.bumpSessionEpoch(sessionId);
        }
        this.state.clearAllCoordinationFlags();
        this.coordinator.clearAll();
        this.store.deleteAll();
        for (const plan of dropped)
            this.state.logDelete(plan, 'setting-disabled');
        if (hadRuntimeState)
            this.emitStateChanged();
    }
    async forgetSession(sessionId, reason) {
        await this.forgetSessionInternal(sessionId, reason, {
            preserveConfirmationBatchId: false,
            emit: true,
        });
    }
    async forgetSessionInternal(sessionId, reason, options) {
        const persisted = this.store.get(sessionId);
        const plan = this.readPlan(sessionId) ?? persisted;
        if (persisted) {
            this.store.delete(sessionId);
        }
        this.releaseSessionRuntimeState(sessionId, plan, reason, options);
    }
    async evictSessionBestEffort(sessionId, reason) {
        const persisted = this.store.get(sessionId);
        const plan = this.readPlan(sessionId) ?? persisted;
        if (persisted) {
            try {
                this.store.delete(sessionId);
            }
            catch (error) {
                this.state.logWarn('plan_delete_failed', {
                    session_id: sessionId,
                    reason,
                    error: describe(error),
                });
            }
        }
        this.releaseSessionRuntimeState(sessionId, plan, reason, {
            preserveConfirmationBatchId: false,
            emit: true,
        });
    }
    releaseSessionRuntimeState(sessionId, plan, reason, options) {
        this.state.clearSessionCoordinationFlags(sessionId);
        this.state.bumpSessionEpoch(sessionId);
        this.state.clearTimer(sessionId);
        const removedCoord = this.coordinator.removeSession(sessionId, {
            keepActive: this.state.hasInFlightTurnForSession(sessionId),
            preserveConfirmationBatchId: options.preserveConfirmationBatchId,
        });
        if (!plan) {
            if (removedCoord && options.emit)
                this.emitStateChanged();
            return;
        }
        this.state.logDelete(plan, reason);
        if (options.emit)
            this.emitStateChanged();
    }
    async forgetMiniApp(pluginId, reason = 'miniapp-uninstalled') {
        this.state.deactivatedPlugins.set(pluginId, { atMs: this.ports.nowMs(), reason });
        const seen = new Set();
        try {
            for (;;) {
                const candidates = [...this.state.activeSessions(this.store)].filter((sessionId) => !seen.has(sessionId));
                if (candidates.length === 0)
                    return;
                for (const sessionId of candidates) {
                    seen.add(sessionId);
                    await this.forgetMiniAppSession(sessionId, pluginId, reason);
                }
            }
        }
        catch (error) {
            this.state.logWarn('miniapp_forget_failed', {
                plugin_id: pluginId,
                reason,
                error: describe(error),
            });
        }
    }
    close() {
        this.closed = true;
        this.state.resetOnClose();
        this.coordinator.clearAll();
    }
    isAlreadyHeldOrConfirmed(sessionId) {
        if (!this.coordinator.hasPendingOrQueued(sessionId))
            return false;
        return (this.coordinator.isHeldForConfirmation(sessionId) ||
            this.state.confirmedSessions.has(sessionId));
    }
    async inspectFuturePlanOnReconcile(plan, reason, restored) {
        if (reason === 'quota-reset' && (await this.readQuotaRestored(plan, restored))) {
            const due = await this.validatePlanForDue(plan);
            if (due)
                this.state.earlyResetSessions.add(plan.sessionId);
            return due;
        }
        if (await this.validateEarlyMiniAppGuard(plan)) {
            this.arm(plan, reason);
        }
        return undefined;
    }
    async inspectPlanOnReconcile(plan, reason, now, restored) {
        if (this.coordinator.isActiveSession(plan.sessionId) ||
            this.state.rescheduling.has(plan.sessionId)) {
            return undefined;
        }
        if (this.isAlreadyHeldOrConfirmed(plan.sessionId)) {
            await this.revalidateHeldOrQueuedPlan(plan, now);
            return undefined;
        }
        if (plan.resumeAtMs > now) {
            return this.inspectFuturePlanOnReconcile(plan, reason, restored);
        }
        if (now - plan.interruptedAtMs > QUOTA_AUTO_RESUME_STALE_MS) {
            await this.evictSessionBestEffort(plan.sessionId, 'stale-after-restart');
            return undefined;
        }
        return this.validatePlanForDue(plan);
    }
    async revalidateHeldOrQueuedPlan(plan, now) {
        if (now - plan.interruptedAtMs > QUOTA_AUTO_RESUME_STALE_MS) {
            await this.evictSessionBestEffort(plan.sessionId, 'stale-after-restart');
            return;
        }
        await this.guards(plan, this.state.sessionEpoch(plan.sessionId));
    }
    async validateEarlyMiniAppGuard(plan) {
        const session = await this.state.read(() => this.ports.sessions.get(plan.sessionId), undefined);
        if (!session)
            return true;
        this.coordinator.recordSessionMiniApp(plan.sessionId, session.miniAppPluginId);
        if (session.miniAppPluginId && !this.isMiniAppCurrentlyRunning(session.miniAppPluginId)) {
            await this.evictSessionBestEffort(plan.sessionId, 'guard-miniapp-not-running');
            return false;
        }
        return true;
    }
    async validatePlanForDue(plan) {
        const epoch = this.state.sessionEpoch(plan.sessionId);
        const session = await this.guards(plan, epoch);
        if (!session)
            return undefined;
        return { plan, epoch, isMiniApp: Boolean(session.miniAppPluginId) };
    }
    readQuotaRestored(plan, restored) {
        let read = restored.get(plan.modelName);
        if (!read) {
            read = this.quotaRestored(plan);
            restored.set(plan.modelName, read);
        }
        return read;
    }
    async forgetMiniAppSession(sessionId, pluginId, reason) {
        const session = await this.state.read(() => this.ports.sessions.get(sessionId), undefined);
        if (session?.miniAppPluginId !== pluginId)
            return;
        this.state.deactivatedSessions.set(sessionId, reason);
        await this.evictSessionBestEffort(sessionId, reason);
        await this.state.firing.get(sessionId);
        for (const [key, turn] of this.state.autoResumeTurns) {
            if (turn.sessionId !== sessionId)
                continue;
            this.state.autoResumeTurns.delete(key);
            this.state.orphanedTurns.set(key, { sessionId, turnId: turn.turnId });
        }
        for (const turn of this.state.orphanedTurns.values()) {
            if (turn.sessionId !== sessionId)
                continue;
            await this.state.read(() => this.ports.continuation.abortRunning(sessionId, turn.turnId), undefined);
            this.state.log('continuation_aborted', {
                session_id: sessionId,
                turn_id: turn.turnId,
                reason,
            });
        }
    }
    async plan(settlement, carriedAutoRetryCount, startedAtMs) {
        const { sessionId } = settlement;
        this.state.planning.set(sessionId, (this.state.planning.get(sessionId) ?? 0) + 1);
        try {
            await this.decidePlan(settlement, carriedAutoRetryCount, startedAtMs);
        }
        finally {
            const remaining = (this.state.planning.get(sessionId) ?? 1) - 1;
            if (remaining > 0)
                this.state.planning.set(sessionId, remaining);
            else
                this.state.planning.delete(sessionId);
        }
    }
    async decidePlan(settlement, carriedAutoRetryCount, startedAtMs) {
        const { sessionId, turnId } = settlement;
        const deactivatedReason = this.state.deactivatedSessions.get(sessionId);
        if (deactivatedReason) {
            this.state.skip(sessionId, turnId, deactivatedReason);
            return;
        }
        const epoch = this.state.sessionEpoch(sessionId);
        const autoRetryCount = carriedAutoRetryCount === undefined ? 0 : carriedAutoRetryCount + 1;
        if (autoRetryCount >= QUOTA_AUTO_RESUME_MAX_AUTO_RETRY) {
            await this.evictSessionBestEffort(sessionId, 'continuation-rejected');
            this.state.skip(sessionId, turnId, 'auto-retry-limit-reached');
            return;
        }
        const model = await this.checkPlanningConditions(sessionId, turnId, startedAtMs);
        if (model === undefined)
            return;
        const decision = decideQuotaResetResume(await this.state.readQuota(sessionId, turnId, model.modelName));
        if (!this.isEpochActive(sessionId, epoch))
            return;
        if (decision.kind === 'skip') {
            this.state.skip(sessionId, turnId, decision.reason);
            return;
        }
        const now = this.ports.nowMs();
        const resetAtMs = now + decision.delaySeconds * 1000;
        const jitterMs = arrivalJitterMs(this.ports.random ?? Math.random);
        const plan = {
            sessionId,
            turnId,
            resumeAtMs: resetAtMs + jitterMs,
            interruptedAtMs: now,
            autoRetryCount,
            modelName: model.modelName,
            updatedAtMs: now,
        };
        this.state.createdInThisProcess.add(sessionId);
        this.state.unpersistedPlans.delete(sessionId);
        this.coordinator.recordSessionMiniApp(sessionId, model.miniAppPluginId);
        this.store.upsert(plan);
        this.state.log('planned', {
            session_id: sessionId,
            turn_id: turnId,
            reset_at_ms: resetAtMs,
            resume_at_ms: plan.resumeAtMs,
            jitter_ms: jitterMs,
            auto_retry_count: autoRetryCount,
            model_source: model.modelSource,
        });
        this.arm(plan, 'plan');
        this.emitStateChanged();
    }
    async checkPlanningConditions(sessionId, turnId, startedAtMs) {
        if (!this.ports.enabled()) {
            this.state.skip(sessionId, turnId, 'setting-disabled');
            return undefined;
        }
        if (!this.ports.desktopHost) {
            this.state.skip(sessionId, turnId, 'not-desktop-host');
            return undefined;
        }
        const session = await this.state.read(() => this.ports.sessions.get(sessionId), undefined);
        if (!session) {
            this.state.skip(sessionId, turnId, 'session-missing');
            return undefined;
        }
        return this.resolveEligiblePlanModel(sessionId, turnId, session, startedAtMs);
    }
    async resolveEligiblePlanModel(sessionId, turnId, session, startedAtMs) {
        const sessionSkip = this.sessionSkipReason(session, startedAtMs);
        if (sessionSkip) {
            this.state.skip(sessionId, turnId, sessionSkip);
            return undefined;
        }
        if (await this.state.read(() => this.ports.goals.hasUnfinishedGoal(sessionId), true)) {
            this.state.skip(sessionId, turnId, 'goal-active');
            return undefined;
        }
        const modelName = session.modelName?.trim();
        if (!modelName || !this.ports.usesBuiltinAccountModel(modelName)) {
            this.state.skip(sessionId, turnId, 'byok-model', session.modelSource);
            return undefined;
        }
        if (!(await this.verifyPlanningHistory(sessionId, turnId, session, startedAtMs))) {
            return undefined;
        }
        return {
            modelName,
            modelSource: session.modelSource,
            ...(session.miniAppPluginId ? { miniAppPluginId: session.miniAppPluginId } : {}),
        };
    }
    async verifyPlanningHistory(sessionId, turnId, session, startedAtMs) {
        const state = await this.state.read(() => this.ports.continuation.inspect(sessionId), 'unavailable');
        if (state !== 'available') {
            this.state.skip(sessionId, turnId, 'history-unavailable');
            return false;
        }
        const postSkip = this.sessionSkipReason(session, startedAtMs);
        if (postSkip) {
            this.state.skip(sessionId, turnId, postSkip);
            return false;
        }
        return true;
    }
    sessionSkipReason(session, startedAtMs) {
        const pluginId = session.miniAppPluginId;
        const deactivated = pluginId ? this.state.deactivatedPlugins.get(pluginId) : undefined;
        const running = pluginId ? this.isMiniAppCurrentlyRunning(pluginId) : true;
        return evaluateSessionPlanningSkip(session, startedAtMs, deactivated, running);
    }
    isMiniAppCurrentlyRunning(pluginId) {
        return this.ports.isMiniAppRunning ? this.ports.isMiniAppRunning(pluginId) : true;
    }
    arm(plan, reason) {
        this.state.armTimer(plan, reason, (id) => void this.handleTimerDue(id));
    }
    async waitForReconcile() {
        for (;;) {
            const active = this.reconciling;
            if (!active)
                return;
            await active;
        }
    }
    canProceedWithDueTimer(sessionId) {
        return (!this.closed &&
            !this.state.rescheduling.has(sessionId) &&
            !this.coordinator.hasPendingOrQueued(sessionId) &&
            !this.coordinator.isActiveSession(sessionId));
    }
    holdDueTimer(sessionId, isMiniApp) {
        if (this.coordinator.holdForConfirmation([{ sessionId, isMiniApp }], {
            nowMs: this.ports.nowMs(),
        })) {
            this.state.log('held_for_confirmation', {
                reason: 'timer',
                count: 1,
                miniapp_count: isMiniApp ? 1 : 0,
            });
            this.emitStateChanged();
        }
    }
    async dispatchDueTimerPlan(sessionId, due) {
        await this.waitForReconcile();
        if (!this.canProceedWithDueTimer(sessionId) || !this.isPlanStillActive(due.plan, due.epoch)) {
            return;
        }
        if (due.isMiniApp || this.coordinator.shouldHoldOrdinaryTimer()) {
            this.holdDueTimer(sessionId, due.isMiniApp);
            return;
        }
        const verifyFirst = this.state.hasInFlightAutoResume() || this.requiresQuotaVerification(due.plan, false);
        this.coordinator.enqueueSerial([sessionId], { verifyFirstQuota: verifyFirst });
        await this.pumpSerialQueue();
    }
    async handleTimerDue(sessionId) {
        if (this.closed)
            return;
        try {
            await this.waitForReconcile();
            if (!this.canProceedWithDueTimer(sessionId))
                return;
            const plan = this.readPlan(sessionId);
            if (!plan)
                return;
            if (plan.resumeAtMs - this.ports.nowMs() > 0) {
                this.arm(plan, 'clock-behind');
                return;
            }
            this.state.clearTimer(sessionId);
            const due = await this.validatePlanForDue(plan);
            if (due)
                await this.dispatchDueTimerPlan(sessionId, due);
        }
        catch (error) {
            this.state.logWarn('retry_failed', { session_id: sessionId, error: describe(error) });
        }
    }
    async pumpSerialQueue() {
        this.pumpAgain = true;
        while (this.pumpAgain && !this.closed) {
            if (this.pumping) {
                await this.pumping;
                continue;
            }
            const active = this.drainSerialPump();
            this.pumping = active;
            await active;
        }
    }
    async drainSerialPump() {
        try {
            while (this.pumpAgain && !this.closed) {
                this.pumpAgain = false;
                await this.runSerialPump();
            }
        }
        catch (error) {
            this.state.logWarn('serial_pump_failed', { error: describe(error) });
        }
        finally {
            this.pumping = undefined;
        }
    }
    async runSerialPump() {
        while (!this.closed && !this.state.hasInFlightAutoResume()) {
            const next = this.coordinator.shiftNextQueued();
            if (!next)
                break;
            await this.executeSerialItem(next.sessionId, next.verifyQuotaFirst);
        }
    }
    async executeSerialItem(sessionId, verifyQuotaFirst) {
        if (this.closed ||
            this.state.preparingSerial.has(sessionId) ||
            this.state.firing.has(sessionId)) {
            this.coordinator.clearPreparing(sessionId);
            return;
        }
        this.state.preparingSerial.add(sessionId);
        try {
            await this.arriveSerial(sessionId, verifyQuotaFirst);
        }
        finally {
            this.state.preparingSerial.delete(sessionId);
            this.coordinator.clearPreparing(sessionId);
        }
    }
    requiresQuotaVerification(plan, verifyQuotaFirst) {
        return (verifyQuotaFirst ||
            this.state.earlyResetSessions.has(plan.sessionId) ||
            this.state.transientRecheckSessions.has(plan.sessionId) ||
            isPersistedTransientRecheckPlan(plan));
    }
    canCommitSerialOpen(plan, epoch) {
        return (this.isPlanStillActive(plan, epoch) && !this.coordinator.isHeldForConfirmation(plan.sessionId));
    }
    readPlan(sessionId) {
        return this.state.readPlan(this.store, sessionId);
    }
    listPlans() {
        return this.state.listPlans(this.store);
    }
    async recheckSyncSessionGuards(plan, session) {
        if (!this.ports.enabled()) {
            await this.evictSessionBestEffort(plan.sessionId, 'setting-disabled');
            return false;
        }
        const postDrop = this.sessionGuardDropReason(plan, session);
        if (postDrop) {
            await this.evictSessionBestEffort(plan.sessionId, postDrop);
            return false;
        }
        return true;
    }
    async prepareSerialOpen(plan, epoch, verifyQuotaFirst) {
        const hadActiveReconcile = Boolean(this.reconciling);
        let session = await this.guards(plan, epoch);
        if (!session)
            return false;
        const mustVerify = this.requiresQuotaVerification(plan, verifyQuotaFirst);
        if (!(await this.verifySerialQuotaIfNeeded(plan, epoch, mustVerify)))
            return false;
        const needGuardRecheck = mustVerify || hadActiveReconcile || Boolean(this.reconciling);
        await this.waitForReconcile();
        if (needGuardRecheck) {
            session = await this.guards(plan, epoch);
            if (!session)
                return false;
        }
        if (!(await this.recheckSyncSessionGuards(plan, session)))
            return false;
        return this.canCommitSerialOpen(plan, epoch);
    }
    async arriveSerial(sessionId, verifyQuotaFirst) {
        try {
            const plan = this.readPlan(sessionId);
            if (!plan)
                return;
            if (plan.resumeAtMs > this.ports.nowMs() && !this.state.earlyResetSessions.has(sessionId)) {
                this.arm(plan, 'clock-behind');
                return;
            }
            const epoch = this.state.sessionEpoch(sessionId);
            if (!(await this.prepareSerialOpen(plan, epoch, verifyQuotaFirst)))
                return;
            if (!this.deletePlanBeforeOpen(plan, epoch))
                return;
            this.state.unpersistedPlans.delete(sessionId);
            this.state.earlyResetSessions.delete(sessionId);
            this.state.createdInThisProcess.delete(sessionId);
            this.coordinator.markActive(sessionId);
            const startedNotice = this.coordinator.consumeStartedNotice(sessionId);
            this.state.clearTimer(sessionId);
            this.state.logDelete(plan, 'fired');
            this.emitStateChanged(startedNotice);
            const opening = this.openContinuation(plan, epoch);
            this.state.firing.set(sessionId, opening);
            try {
                await opening;
            }
            finally {
                this.state.firing.delete(sessionId);
            }
            if (!this.state.hasInFlightAutoResume()) {
                this.coordinator.clearActive(sessionId);
            }
        }
        catch (error) {
            this.coordinator.clearActive(sessionId);
            this.state.logWarn('retry_failed', { session_id: sessionId, error: describe(error) });
        }
        finally {
            this.state.openingResumes.delete(sessionId);
        }
    }
    deletePlanBeforeOpen(plan, epoch) {
        if (this.state.tryDeletePersisted(this.store, plan.sessionId, 'fire_delete_failed')) {
            return true;
        }
        this.armFallbackTransientRecheck(plan, epoch);
        this.emitStateChanged();
        return false;
    }
    armFallbackTransientRecheck(plan, epoch) {
        if (!this.isEpochActive(plan.sessionId, epoch))
            return;
        this.coordinator.removeSession(plan.sessionId, {
            keepActive: this.state.hasInFlightTurnForSession(plan.sessionId),
        });
        this.arm(this.state.stageTransientFallback(plan), 'transient-quota-recheck');
    }
    async verifySerialQuotaIfNeeded(plan, epoch, verifyQuotaFirst) {
        if (!verifyQuotaFirst)
            return true;
        const quota = await this.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
            bypassCache: true,
        });
        await this.waitForReconcile();
        if (!this.canCommitSerialOpen(plan, epoch))
            return false;
        if (isQuotaWindowRestored(quota)) {
            this.state.transientRecheckSessions.delete(plan.sessionId);
            return true;
        }
        await this.reschedulePlanWithQuota(plan, epoch, quota);
        await this.rescheduleQueuedRemainder({ modelName: plan.modelName, quota });
        this.emitStateChanged();
        return false;
    }
    async rescheduleQueuedRemainder(shared) {
        const remaining = this.coordinator.drainRemainingQueued();
        if (remaining.length === 0)
            return;
        for (const sessionId of remaining) {
            this.state.transientRecheckSessions.add(sessionId);
            this.state.rescheduling.add(sessionId);
        }
        try {
            for (const sessionId of remaining) {
                await this.rescheduleDrainedItem(sessionId, shared);
            }
        }
        finally {
            for (const sessionId of remaining) {
                this.state.rescheduling.delete(sessionId);
            }
        }
    }
    async rescheduleDrainedItem(sessionId, shared) {
        try {
            const plan = this.readPlan(sessionId);
            if (!plan)
                return;
            const epoch = this.state.sessionEpoch(sessionId);
            try {
                const quota = shared && shared.modelName === plan.modelName
                    ? shared.quota
                    : await this.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
                        bypassCache: true,
                    });
                await this.reschedulePlanWithQuota(plan, epoch, quota);
            }
            catch (error) {
                this.state.logWarn('reschedule_item_failed', {
                    session_id: sessionId,
                    error: describe(error),
                });
                this.armFallbackTransientRecheck(plan, epoch);
            }
        }
        finally {
            this.state.rescheduling.delete(sessionId);
        }
    }
    async reschedulePlanWithQuota(plan, epoch, quota) {
        if (!this.isPlanStillActive(plan, epoch))
            return;
        const decision = decideQuotaResetResume(quota);
        const now = this.ports.nowMs();
        if (decision.kind === 'skip' && isTerminalRescheduleSkip(decision.reason)) {
            try {
                await this.forgetSession(plan.sessionId, 'continuation-rejected');
                this.state.transientRecheckSessions.delete(plan.sessionId);
            }
            catch (error) {
                this.state.logWarn('reschedule_delete_failed', {
                    session_id: plan.sessionId,
                    error: describe(error),
                });
                this.armFallbackTransientRecheck(plan, epoch);
            }
            return;
        }
        this.state.confirmedSessions.delete(plan.sessionId);
        this.state.earlyResetSessions.delete(plan.sessionId);
        this.coordinator.removeSession(plan.sessionId, {
            keepActive: this.state.hasInFlightTurnForSession(plan.sessionId),
        });
        const isTransient = decision.kind === 'skip';
        if (isTransient)
            this.state.transientRecheckSessions.add(plan.sessionId);
        else
            this.state.transientRecheckSessions.delete(plan.sessionId);
        const delayMs = isTransient
            ? QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS
            : decision.delaySeconds * 1000 + arrivalJitterMs(this.ports.random ?? Math.random);
        const updated = { ...plan, resumeAtMs: now + delayMs, updatedAtMs: now };
        this.state.persistRescheduledPlan(this.store, plan, updated, isTransient);
        this.arm(updated, isTransient ? 'transient-quota-recheck' : 'rescheduled-serial');
    }
    async quotaRestored(plan) {
        return isQuotaWindowRestored(await this.state.readQuota(plan.sessionId, plan.turnId, plan.modelName, {
            bypassCache: true,
        }));
    }
    async openContinuation(plan, epoch) {
        const { sessionId } = plan;
        this.state.openingResumes.set(sessionId, {
            autoRetryCount: plan.autoRetryCount,
            sourceTurnId: plan.turnId,
        });
        const opened = await this.ports.continuation.open(sessionId);
        const stillOpening = this.state.openingResumes.delete(sessionId);
        if (!opened.accepted) {
            this.coordinator.clearActive(sessionId);
            this.state.logWarn('continuation_rejected', {
                session_id: sessionId,
                turn_id: plan.turnId,
                resume_at_ms: plan.resumeAtMs,
            });
            return;
        }
        if (!this.isEpochActive(sessionId, epoch)) {
            this.coordinator.clearActive(sessionId);
            if (stillOpening && this.state.deactivatedSessions.has(sessionId)) {
                this.state.orphanedTurns.set(turnKey({ sessionId, turnId: opened.turnId }), {
                    sessionId,
                    turnId: opened.turnId,
                });
            }
            return;
        }
        if (stillOpening) {
            this.state.autoResumeTurns.set(turnKey({ sessionId, turnId: opened.turnId }), {
                sessionId,
                turnId: opened.turnId,
                autoRetryCount: plan.autoRetryCount,
            });
        }
        this.state.log('retried', {
            session_id: sessionId,
            turn_id: opened.turnId,
            resume_at_ms: plan.resumeAtMs,
            auto_retry_count: plan.autoRetryCount,
        });
    }
    async guards(plan, epoch) {
        if (!this.ports.enabled()) {
            await this.evictSessionBestEffort(plan.sessionId, 'setting-disabled');
            return undefined;
        }
        const session = await this.state.read(() => this.ports.sessions.get(plan.sessionId), undefined);
        const sessionDrop = this.sessionGuardDropReason(plan, session);
        if (!session || sessionDrop) {
            await this.evictSessionBestEffort(plan.sessionId, sessionDrop ?? 'guard-session');
            return undefined;
        }
        this.coordinator.recordSessionMiniApp(plan.sessionId, session.miniAppPluginId);
        if (!(await this.turnAndHistoryGuards(plan)))
            return undefined;
        if (!(await this.recheckSyncSessionGuards(plan, session)))
            return undefined;
        return this.isPlanStillActive(plan, epoch) ? session : undefined;
    }
    sessionGuardDropReason(plan, session) {
        const canResumeMiniApp = session?.miniAppPluginId
            ? !this.state.deactivatedSessions.has(plan.sessionId) &&
                this.isMiniAppCurrentlyRunning(session.miniAppPluginId)
            : true;
        return evaluateSessionGuardDropReason(plan, session, {
            canResumeMiniApp,
            isBuiltinModel: this.ports.usesBuiltinAccountModel(plan.modelName),
        });
    }
    async turnAndHistoryGuards(plan) {
        const latestTurnId = await this.state.read(() => this.ports.sessions.latestTurnId(plan.sessionId), undefined);
        if (latestTurnId !== undefined && latestTurnId !== plan.turnId) {
            await this.evictSessionBestEffort(plan.sessionId, 'guard-latest-turn');
            return false;
        }
        const state = await this.state.read(() => this.ports.continuation.inspect(plan.sessionId), 'unavailable');
        if (state !== 'available') {
            await this.evictSessionBestEffort(plan.sessionId, 'guard-history');
            return false;
        }
        return true;
    }
    async hydrateMiniAppTags() {
        for (const plan of this.listPlans()) {
            const session = await this.state.read(() => this.ports.sessions.get(plan.sessionId), undefined);
            if (session) {
                this.coordinator.recordSessionMiniApp(plan.sessionId, session.miniAppPluginId);
            }
        }
    }
    emitStateChanged(startedNotice) {
        if (this.closed || !this.ports.desktopHost || !this.ports.onStateChanged)
            return;
        try {
            this.ports.onStateChanged(this.coordinator.toStateEvent(this.listPlans(), startedNotice));
        }
        catch {
            // Event publication is best effort and must never alter a plan or Turn.
        }
    }
    isEpochActive(sessionId, epoch) {
        return !this.closed && this.ports.enabled() && this.state.sessionEpoch(sessionId) === epoch;
    }
    isPlanStillActive(plan, epoch) {
        return (this.isEpochActive(plan.sessionId, epoch) &&
            this.readPlan(plan.sessionId)?.turnId === plan.turnId);
    }
}
//# sourceMappingURL=service.js.map