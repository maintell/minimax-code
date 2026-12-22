import { defaultQuotaAutoResumeTimers as defaultTimers, describeQuotaAutoResumeError as describe, } from './reset-decision.js';
import { QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS, quotaAutoResumeTurnKey as turnKey, } from './contracts.js';
/**
 * Process-local runtime maps, safe port readers, and structured diagnostics owned
 * by `QuotaAutoResumeServiceImpl`.
 */
export class QuotaAutoResumeTurnTracker {
    ports;
    timers = new Map();
    autoResumeTurns = new Map();
    openingResumes = new Map();
    firing = new Map();
    preparingSerial = new Set();
    rescheduling = new Set();
    sessionEpochs = new Map();
    deactivatedSessions = new Map();
    orphanedTurns = new Map();
    deactivatedPlugins = new Map();
    turnStartedAt = new Map();
    planning = new Map();
    transientRecheckSessions = new Set();
    unpersistedPlans = new Map();
    createdInThisProcess = new Set();
    confirmedSessions = new Set();
    earlyResetSessions = new Set();
    constructor(ports) {
        this.ports = ports;
    }
    readPlan(store, sessionId) {
        return this.unpersistedPlans.get(sessionId) ?? store.get(sessionId);
    }
    listPlans(store) {
        const persisted = store.list();
        if (this.unpersistedPlans.size === 0)
            return persisted;
        const seen = new Set();
        const merged = persisted.map((plan) => {
            seen.add(plan.sessionId);
            return this.unpersistedPlans.get(plan.sessionId) ?? plan;
        });
        for (const [sessionId, fallback] of this.unpersistedPlans) {
            if (!seen.has(sessionId))
                merged.push(fallback);
        }
        return merged;
    }
    hasInFlightAutoResume() {
        return (this.preparingSerial.size > 0 ||
            this.rescheduling.size > 0 ||
            this.firing.size > 0 ||
            this.openingResumes.size > 0 ||
            this.autoResumeTurns.size > 0 ||
            this.orphanedTurns.size > 0);
    }
    hasInFlightTurnForSession(sessionId) {
        if (this.firing.has(sessionId) || this.openingResumes.has(sessionId))
            return true;
        for (const turn of this.autoResumeTurns.values()) {
            if (turn.sessionId === sessionId)
                return true;
        }
        for (const turn of this.orphanedTurns.values()) {
            if (turn.sessionId === sessionId)
                return true;
        }
        return false;
    }
    activeSessions(store) {
        return new Set([
            ...this.listPlans(store).map((plan) => plan.sessionId),
            ...this.planning.keys(),
            ...this.firing.keys(),
            ...this.openingResumes.keys(),
            ...[...this.autoResumeTurns.values()].map((turn) => turn.sessionId),
        ]);
    }
    consumeTurnTracking(settlement) {
        const key = turnKey(settlement);
        const startedAtMs = this.turnStartedAt.get(key);
        this.turnStartedAt.delete(key);
        let carried = this.autoResumeTurns.get(key)?.autoRetryCount;
        this.autoResumeTurns.delete(key);
        const wasOrphaned = this.orphanedTurns.delete(key);
        const opening = this.openingResumes.get(settlement.sessionId);
        if (carried === undefined && opening && opening.sourceTurnId !== settlement.turnId) {
            carried = opening.autoRetryCount;
            this.openingResumes.delete(settlement.sessionId);
        }
        return { startedAtMs, carried, wasOrphaned };
    }
    sessionEpoch(sessionId) {
        return this.sessionEpochs.get(sessionId) ?? 0;
    }
    bumpSessionEpoch(sessionId) {
        this.sessionEpochs.set(sessionId, this.sessionEpoch(sessionId) + 1);
        if (this.openingResumes.has(sessionId)) {
            this.ports.continuation.cancelOpening?.(sessionId);
        }
    }
    armTimer(plan, reason, onDue) {
        this.clearTimer(plan.sessionId);
        const delayMs = Math.max(0, plan.resumeAtMs - this.ports.nowMs());
        const timers = this.ports.timers ?? defaultTimers;
        const handle = timers.setTimeout(() => {
            queueMicrotask(() => onDue(plan.sessionId));
        }, delayMs);
        handle.unref?.();
        this.timers.set(plan.sessionId, handle);
        this.log('timer_armed', {
            reason,
            session_id: plan.sessionId,
            turn_id: plan.turnId,
            resume_at_ms: plan.resumeAtMs,
            delay_ms: delayMs,
        });
    }
    tryDeletePersisted(store, sessionId, logEvent) {
        try {
            if (store.get(sessionId))
                store.delete(sessionId);
            return true;
        }
        catch (error) {
            this.logWarn(logEvent, { session_id: sessionId, error: describe(error) });
            return false;
        }
    }
    persistRescheduledPlan(store, previous, updated, isTransient) {
        if (isTransient) {
            this.unpersistedPlans.set(previous.sessionId, updated);
            return;
        }
        try {
            store.upsert(updated);
            this.unpersistedPlans.delete(previous.sessionId);
        }
        catch (error) {
            this.unpersistedPlans.set(previous.sessionId, updated);
            this.transientRecheckSessions.add(previous.sessionId);
            this.logWarn('reschedule_persist_failed', {
                session_id: previous.sessionId,
                error: describe(error),
            });
        }
    }
    stageTransientFallback(plan) {
        const now = this.ports.nowMs();
        this.confirmedSessions.delete(plan.sessionId);
        this.earlyResetSessions.delete(plan.sessionId);
        const fallback = {
            ...plan,
            resumeAtMs: now + QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS,
            updatedAtMs: now,
        };
        this.unpersistedPlans.set(plan.sessionId, fallback);
        this.transientRecheckSessions.add(plan.sessionId);
        return fallback;
    }
    clearTimer(sessionId) {
        const handle = this.timers.get(sessionId);
        if (handle === undefined)
            return;
        this.timers.delete(sessionId);
        (this.ports.timers ?? defaultTimers).clearTimeout(handle);
    }
    clearAllTimers() {
        for (const sessionId of [...this.timers.keys()]) {
            this.clearTimer(sessionId);
        }
    }
    clearSessionCoordinationFlags(sessionId) {
        this.unpersistedPlans.delete(sessionId);
        this.transientRecheckSessions.delete(sessionId);
        this.createdInThisProcess.delete(sessionId);
        this.confirmedSessions.delete(sessionId);
        this.earlyResetSessions.delete(sessionId);
    }
    clearAllCoordinationFlags() {
        this.unpersistedPlans.clear();
        this.transientRecheckSessions.clear();
        this.createdInThisProcess.clear();
        this.confirmedSessions.clear();
        this.earlyResetSessions.clear();
    }
    resetOnClose() {
        this.clearAllTimers();
        for (const sessionId of [...this.openingResumes.keys()]) {
            this.ports.continuation.cancelOpening?.(sessionId);
        }
        this.clearAllCoordinationFlags();
        this.autoResumeTurns.clear();
        this.orphanedTurns.clear();
        this.preparingSerial.clear();
        this.rescheduling.clear();
        this.turnStartedAt.clear();
        this.openingResumes.clear();
    }
    async read(load, fallback) {
        try {
            return await load();
        }
        catch (error) {
            this.logWarn('read_failed', { error: describe(error) });
            return fallback;
        }
    }
    async readQuota(sessionId, turnId, modelName, options) {
        const result = await this.read(() => options ? this.ports.quota.read(modelName, options) : this.ports.quota.read(modelName), {
            status: 'unknown',
            reason: 'quota-request-unavailable',
        });
        if (result.status !== 'available') {
            this.logWarn('quota_unreadable', {
                session_id: sessionId,
                turn_id: turnId,
                status: result.status,
            });
        }
        return result;
    }
    skip(sessionId, turnId, reason, modelSource) {
        this.log('skipped', {
            session_id: sessionId,
            turn_id: turnId,
            reason,
            ...(modelSource ? { model_source: modelSource } : {}),
        });
    }
    logDelete(plan, reason) {
        this.log('plan_deleted', {
            session_id: plan.sessionId,
            turn_id: plan.turnId,
            resume_at_ms: plan.resumeAtMs,
            reason,
        });
    }
    log(event, fields) {
        try {
            this.ports.logger?.info({ event: `quota_auto_resume_${event}`, ...fields }, '[quota-auto-resume]');
        }
        catch {
            // Diagnostics must never change a Turn outcome or a plan.
        }
    }
    logWarn(event, fields) {
        try {
            this.ports.logger?.warn({ event: `quota_auto_resume_${event}`, ...fields }, '[quota-auto-resume]');
        }
        catch {
            // Diagnostics must never change a Turn outcome or a plan.
        }
    }
}
//# sourceMappingURL=turn-tracker.js.map