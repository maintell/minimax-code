import { randomUUID } from 'node:crypto';
/**
 * Coordinates pending confirmation batches, monotonic state revisions, and the
 * single-flight serial continuation queue so multiple Sessions never burst together.
 */
export class QuotaAutoResumeCoordinator {
    instanceId;
    instanceStartedAtMs;
    miniAppBySession = new Map();
    confirmationEntries = new Map();
    confirmationBatchId = null;
    confirmationHeldAtMs = null;
    confirmationQuotaStale = false;
    confirmationFromTimerOnly = true;
    serialBatchId = null;
    serialBatchTotal = 0;
    serialBatchNotified = false;
    preparingSessionId = null;
    activeSessionId = null;
    serialQueue = [];
    sequence = 0;
    revision = 0;
    constructor(instanceId = randomUUID(), instanceStartedAtMs = Date.now()) {
        this.instanceId = instanceId;
        this.instanceStartedAtMs = instanceStartedAtMs;
    }
    hasPendingConfirmation() {
        return this.confirmationEntries.size > 0;
    }
    shouldHoldOrdinaryTimer() {
        if (this.confirmationEntries.size === 0)
            return false;
        if (!this.confirmationFromTimerOnly || this.confirmationEntries.size >= 2)
            return true;
        for (const entry of this.confirmationEntries.values()) {
            if (!entry.isMiniApp)
                return true;
        }
        return false;
    }
    isHeldForConfirmation(sessionId) {
        return this.confirmationEntries.has(sessionId);
    }
    markConfirmationQuotaStale() {
        if (this.confirmationEntries.size > 0) {
            this.confirmationQuotaStale = true;
        }
    }
    isConfirmationQuotaStale(nowMs) {
        return (this.confirmationQuotaStale ||
            (this.confirmationHeldAtMs !== null && nowMs > this.confirmationHeldAtMs));
    }
    bumpRevision() {
        this.revision += 1;
        return this.revision;
    }
    currentRevision() {
        return this.revision;
    }
    recordSessionMiniApp(sessionId, miniAppPluginId) {
        if (miniAppPluginId) {
            this.miniAppBySession.set(sessionId, miniAppPluginId);
        }
        else {
            this.miniAppBySession.delete(sessionId);
        }
    }
    isActiveSession(sessionId) {
        return this.activeSessionId === sessionId;
    }
    hasPendingOrQueued(sessionId) {
        return (this.confirmationEntries.has(sessionId) ||
            this.activeSessionId === sessionId ||
            this.preparingSessionId === sessionId ||
            this.serialQueue.some((item) => item.sessionId === sessionId));
    }
    isSerialIdle() {
        return (this.activeSessionId === null &&
            this.preparingSessionId === null &&
            this.serialQueue.length === 0);
    }
    isQueuedOrPreparing(sessionId) {
        return (this.preparingSessionId === sessionId ||
            this.serialQueue.some((item) => item.sessionId === sessionId));
    }
    evictQueuedOrPreparing(sessionId) {
        const queueIndex = this.serialQueue.findIndex((item) => item.sessionId === sessionId);
        if (queueIndex >= 0)
            this.serialQueue.splice(queueIndex, 1);
        const wasPreparing = this.preparingSessionId === sessionId;
        if (wasPreparing)
            this.preparingSessionId = null;
        return queueIndex >= 0 || wasPreparing;
    }
    clearConfirmationMeta() {
        this.confirmationBatchId = null;
        this.confirmationHeldAtMs = null;
        this.confirmationQuotaStale = false;
        this.confirmationFromTimerOnly = true;
    }
    stageConfirmationCandidate(candidate, preemptUnconfirmed) {
        if (this.activeSessionId === candidate.sessionId)
            return false;
        if (this.isQueuedOrPreparing(candidate.sessionId)) {
            if (!preemptUnconfirmed?.has(candidate.sessionId))
                return false;
            this.evictQueuedOrPreparing(candidate.sessionId);
        }
        const existing = this.confirmationEntries.get(candidate.sessionId);
        if (existing && existing.isMiniApp === candidate.isMiniApp)
            return false;
        this.confirmationEntries.set(candidate.sessionId, { isMiniApp: candidate.isMiniApp });
        return true;
    }
    recordConfirmationHoldMeta(wasEmpty, options) {
        if (wasEmpty)
            this.confirmationFromTimerOnly = !options?.fromReconcile;
        else if (options?.fromReconcile)
            this.confirmationFromTimerOnly = false;
        if (options?.nowMs === undefined)
            return;
        if (wasEmpty) {
            this.confirmationHeldAtMs = options.nowMs;
            this.confirmationQuotaStale = false;
        }
        else if (this.confirmationHeldAtMs === null) {
            this.confirmationHeldAtMs = options.nowMs;
        }
    }
    holdForConfirmation(candidates, options) {
        const wasEmpty = this.confirmationEntries.size === 0;
        let addedOrUpdated = false;
        for (const candidate of candidates) {
            if (this.stageConfirmationCandidate(candidate, options?.preemptUnconfirmed)) {
                addedOrUpdated = true;
            }
        }
        if (this.isSerialIdle())
            this.resetSerialBatch();
        if (this.confirmationEntries.size === 0)
            return false;
        this.recordConfirmationHoldMeta(wasEmpty, options);
        // Rotate the batchId whenever new members join so an older UI click never
        // approves a newly added Session the user has not seen yet.
        if (addedOrUpdated || this.confirmationBatchId === null) {
            this.confirmationBatchId = `${this.instanceId}:confirm:${++this.sequence}`;
            return true;
        }
        return false;
    }
    peekConfirmationBatch(batchId) {
        if (this.confirmationEntries.size === 0)
            return undefined;
        if (batchId !== undefined && batchId !== this.confirmationBatchId)
            return undefined;
        return [...this.confirmationEntries.keys()];
    }
    takeConfirmed(batchId) {
        const sessionIds = this.peekConfirmationBatch(batchId);
        if (!sessionIds)
            return undefined;
        this.confirmationEntries.clear();
        this.clearConfirmationMeta();
        return sessionIds;
    }
    collectEnqueuableSessions(sessionIds) {
        const added = [];
        for (const sessionId of sessionIds) {
            this.confirmationEntries.delete(sessionId);
            const busy = this.activeSessionId === sessionId || this.isQueuedOrPreparing(sessionId);
            if (!busy && !added.includes(sessionId)) {
                added.push(sessionId);
            }
        }
        if (this.confirmationEntries.size === 0) {
            this.clearConfirmationMeta();
        }
        return added;
    }
    enqueueSerial(sessionIds, options) {
        const added = this.collectEnqueuableSessions(sessionIds);
        if (added.length === 0)
            return false;
        const startingNewBatch = this.isSerialIdle();
        if (startingNewBatch) {
            this.serialBatchId = `${this.instanceId}:batch:${++this.sequence}`;
            this.serialBatchTotal = added.length;
            this.serialBatchNotified = false;
        }
        else {
            this.serialBatchTotal += added.length;
        }
        added.forEach((sessionId, index) => {
            const verifyQuotaFirst = startingNewBatch && index === 0 ? Boolean(options?.verifyFirstQuota) : true;
            this.serialQueue.push({ sessionId, verifyQuotaFirst });
        });
        return true;
    }
    shiftNextQueued() {
        const next = this.serialQueue.shift();
        this.preparingSessionId = next?.sessionId ?? null;
        return next;
    }
    clearPreparing(sessionId) {
        if (this.preparingSessionId === sessionId) {
            this.preparingSessionId = null;
        }
        if (this.isSerialIdle()) {
            this.resetSerialBatch();
        }
    }
    drainRemainingQueued() {
        const remaining = this.serialQueue.splice(0).map((item) => item.sessionId);
        if (this.activeSessionId === null && this.preparingSessionId === null) {
            this.resetSerialBatch();
        }
        return remaining;
    }
    markActive(sessionId) {
        if (this.preparingSessionId === sessionId) {
            this.preparingSessionId = null;
        }
        this.activeSessionId = sessionId;
    }
    clearActive(sessionId) {
        if (this.preparingSessionId === sessionId) {
            this.preparingSessionId = null;
        }
        if (this.activeSessionId === sessionId) {
            this.activeSessionId = null;
        }
        if (this.isSerialIdle()) {
            this.resetSerialBatch();
        }
    }
    consumeStartedNotice(sessionId) {
        if (this.serialBatchNotified || !this.serialBatchId)
            return undefined;
        this.serialBatchNotified = true;
        return {
            batchId: this.serialBatchId,
            totalCount: Math.max(1, this.serialBatchTotal),
            sessionId,
        };
    }
    removeConfirmationEntry(sessionId, preserveBatchId = false) {
        const hadConfirm = this.confirmationEntries.delete(sessionId);
        if (this.confirmationEntries.size === 0) {
            this.clearConfirmationMeta();
        }
        else if (hadConfirm && !preserveBatchId) {
            this.confirmationBatchId = `${this.instanceId}:confirm:${++this.sequence}`;
        }
        return hadConfirm;
    }
    removeSession(sessionId, options) {
        const hadMiniApp = this.miniAppBySession.delete(sessionId);
        const hadConfirm = this.removeConfirmationEntry(sessionId, options?.preserveConfirmationBatchId);
        const evictedQueued = this.evictQueuedOrPreparing(sessionId);
        const wasActive = !options?.keepActive && this.activeSessionId === sessionId;
        if (wasActive)
            this.activeSessionId = null;
        if (this.isSerialIdle())
            this.resetSerialBatch();
        return hadMiniApp || hadConfirm || evictedQueued || wasActive;
    }
    clearAll() {
        this.miniAppBySession.clear();
        this.confirmationEntries.clear();
        this.clearConfirmationMeta();
        this.serialQueue.splice(0);
        this.preparingSessionId = null;
        this.activeSessionId = null;
        this.resetSerialBatch();
    }
    snapshot(plans) {
        return {
            instanceId: this.instanceId,
            instanceStartedAtMs: this.instanceStartedAtMs,
            revision: this.revision,
            plannedSessions: this.projectPlans(plans),
            pendingConfirmation: this.projectPendingConfirmation(),
            activeBatch: this.projectActiveBatch(),
        };
    }
    toStateEvent(plans, startedNotice) {
        const revision = this.bumpRevision();
        const pending = this.projectPendingConfirmation();
        return {
            instanceId: this.instanceId,
            instanceStartedAtMs: this.instanceStartedAtMs,
            revision,
            plannedSessions: this.projectPlans(plans),
            pendingConfirmation: pending
                ? {
                    batchId: pending.batchId,
                    totalCount: pending.totalCount,
                    miniAppCount: pending.miniAppCount,
                    sessionIds: [...pending.sessionIds],
                }
                : null,
            ...(startedNotice ? { startedNotice } : {}),
        };
    }
    projectPlans(plans) {
        return plans.map((plan) => {
            const miniAppPluginId = this.miniAppBySession.get(plan.sessionId);
            return {
                sessionId: plan.sessionId,
                turnId: plan.turnId,
                resumeAtMs: plan.resumeAtMs,
                ...(miniAppPluginId ? { miniAppPluginId } : {}),
            };
        });
    }
    projectPendingConfirmation() {
        if (!this.confirmationBatchId || this.confirmationEntries.size === 0)
            return null;
        const sessionIds = [...this.confirmationEntries.keys()];
        let miniAppCount = 0;
        for (const entry of this.confirmationEntries.values()) {
            if (entry.isMiniApp)
                miniAppCount += 1;
        }
        return {
            batchId: this.confirmationBatchId,
            totalCount: sessionIds.length,
            miniAppCount,
            sessionIds,
        };
    }
    projectActiveBatch() {
        if (!this.serialBatchId || (this.activeSessionId === null && this.serialQueue.length === 0)) {
            return null;
        }
        return {
            batchId: this.serialBatchId,
            totalCount: Math.max(1, this.serialBatchTotal),
            activeSessionId: this.activeSessionId,
            queuedCount: this.serialQueue.length,
        };
    }
    resetSerialBatch() {
        this.serialBatchId = null;
        this.serialBatchTotal = 0;
        this.serialBatchNotified = false;
    }
}
//# sourceMappingURL=coordinator.js.map