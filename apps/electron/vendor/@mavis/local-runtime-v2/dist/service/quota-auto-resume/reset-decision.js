import { QUOTA_AUTO_RESUME_JITTER_MAX_MS, QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS, } from './contracts.js';
export const defaultQuotaAutoResumeTimers = {
    setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
    clearTimeout: (handle) => clearTimeout(handle),
};
export function decideQuotaResetResume(result) {
    if (result.status === 'not-applicable')
        return { kind: 'skip', reason: 'quota-not-applicable' };
    if (result.status !== 'available')
        return { kind: 'skip', reason: 'quota-unavailable' };
    const { fiveHour, weekly } = result.windows;
    if (weekly.remainingPercent === 0)
        return { kind: 'skip', reason: 'weekly-window-exhausted' };
    if (weekly.remainingPercent === 'unknown')
        return { kind: 'skip', reason: 'quota-unavailable' };
    if (fiveHour.remainingPercent !== 0) {
        return { kind: 'skip', reason: 'five-hour-window-available' };
    }
    const delaySeconds = fiveHour.resetSeconds;
    if (delaySeconds === undefined || delaySeconds <= 0) {
        return { kind: 'skip', reason: 'reset-time-unavailable' };
    }
    return { kind: 'resume', delaySeconds };
}
export function isQuotaWindowRestored(result) {
    if (result.status !== 'available')
        return false;
    const { fiveHour, weekly } = result.windows;
    return hasRemainingQuota(fiveHour.remainingPercent) && hasRemainingQuota(weekly.remainingPercent);
}
function hasRemainingQuota(percent) {
    return percent === 'unlimited' || (typeof percent === 'number' && percent > 0);
}
export function isPersistedTransientRecheckPlan(plan) {
    return (plan.updatedAtMs > plan.interruptedAtMs &&
        plan.resumeAtMs - plan.updatedAtMs === QUOTA_AUTO_RESUME_TRANSIENT_RECHECK_MS);
}
export function shouldHoldDuePlansForConfirmation(duePlans) {
    return duePlans.length >= 2 || duePlans.some((entry) => entry.isMiniApp);
}
export function arrivalJitterMs(random) {
    const drawn = random();
    if (!Number.isFinite(drawn) || drawn <= 0)
        return 0;
    return Math.min(Math.floor(drawn * QUOTA_AUTO_RESUME_JITTER_MAX_MS), QUOTA_AUTO_RESUME_JITTER_MAX_MS - 1);
}
export function isTerminalRescheduleSkip(reason) {
    return reason === 'quota-not-applicable' || reason === 'weekly-window-exhausted';
}
export function describeQuotaAutoResumeError(error) {
    return error instanceof Error ? error.message : String(error);
}
export function evaluateSessionPlanningSkip(session, startedAtMs, deactivated, isMiniAppRunning) {
    if (deactivated && (startedAtMs === undefined || startedAtMs <= deactivated.atMs)) {
        return deactivated.reason;
    }
    if (session.miniAppPluginId && !isMiniAppRunning)
        return 'miniapp-not-running';
    if (session.archived)
        return 'session-archived';
    if (session.parentSessionId)
        return 'not-root-session';
    return undefined;
}
export function evaluateSessionGuardDropReason(plan, session, options) {
    if (!session || session.archived)
        return 'guard-session';
    if (session.miniAppPluginId && !options.canResumeMiniApp) {
        return 'guard-miniapp-not-running';
    }
    if (session.modelName?.trim() !== plan.modelName || !options.isBuiltinModel) {
        return 'guard-model';
    }
    return undefined;
}
//# sourceMappingURL=reset-decision.js.map