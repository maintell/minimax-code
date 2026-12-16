import { recoverPtcCrashState, } from '../../messages/ptc/crash-recovery.js';
import { SESSION_SHUTDOWN_SOURCE } from './capabilities.js';
import { logger } from '../../../../infra/logging/logger.js';
export const SESSION_INTERRUPTION_MESSAGE = 'This session was interrupted because the previous local runtime stopped.';
/** `errorSource` of a Session whose running Turn the previous process left behind. */
const SESSION_CRASH_RECOVERY_SOURCE = 'crash-recovery';
/**
 * Whether the Session's last Turn was cut off by the app stopping, by a
 * shutdown abort or by crash recovery, and not stopped by anyone.
 */
export function stoppedByRestart(session) {
    return ((session.status === 'aborted' && session.errorSource === SESSION_SHUTDOWN_SOURCE) ||
        (session.status === 'interrupted' && session.errorSource === SESSION_CRASH_RECOVERY_SOURCE));
}
const DEFAULT_RECOVERY_BATCH_SIZE = 1000;
/**
 * One startup-only Session recovery policy.
 *
 * Runtime reads and later Turn admission never mutate stale state. The owner
 * invokes this before HTTP starts, while the new process has admitted no work.
 */
export class SessionRecoveryService {
    options;
    batchSize;
    deferredTerminalFacts = new Map();
    inFlightReadReconciles = new Map();
    constructor(options) {
        this.options = options;
        this.batchSize = normalizeBatchSize(options.batchSize);
        options.canonicalHistory?.bindBeforeSettledRead?.((sessionId) => this.reconcilePendingPtcBeforeSettledRead(sessionId));
    }
    /** Display-only: a failed fact replay must not keep this or later Sessions stale. */
    async recoverChildExecutions(sessionId) {
        try {
            await this.options.subagentExecutions?.recover(sessionId);
        }
        catch (error) {
            logger.warn({ error: error instanceof Error ? error.message : String(error), sessionId }, 'Subagent execution recovery failed; Session is still interrupted');
        }
    }
    async recoverPreviousProcess(input) {
        if (!Number.isFinite(input.processStartedAtMs)) {
            throw new TypeError('processStartedAtMs must be finite');
        }
        const interruptedSessionIds = [];
        const recoveredPtcTurnIds = new Set();
        let candidates;
        do {
            candidates = await this.options.sessions.listStalePiSessions({
                updatedBeforeMs: input.processStartedAtMs,
                ...(input.protectedSessionIds?.length
                    ? { excludedSessionIds: input.protectedSessionIds }
                    : {}),
                limit: this.batchSize,
            });
            const batchPtc = await this.recoverInterruptedPtcState({
                processStartedAtMs: input.processStartedAtMs,
                interruptedSessionIds: candidates.map((candidate) => candidate.sessionId),
                terminalFacts: input.terminalFacts,
            });
            batchPtc.recoveredTurnIds.forEach((turnId) => recoveredPtcTurnIds.add(turnId));
            this.rememberDeferredFacts(batchPtc.deferredSessionIds, input.terminalFacts);
            for (const candidate of candidates) {
                // Close exact durable child-turn markers before clearing stale Session state.
                await this.recoverChildExecutions(candidate.sessionId);
                if (await this.markSessionInterrupted(candidate.sessionId)) {
                    interruptedSessionIds.push(candidate.sessionId);
                }
            }
        } while (candidates.length === this.batchSize);
        const factPass = await this.recoverInterruptedPtcState({
            processStartedAtMs: input.processStartedAtMs,
            interruptedSessionIds: [],
            terminalFacts: input.terminalFacts,
        });
        factPass.recoveredTurnIds.forEach((turnId) => recoveredPtcTurnIds.add(turnId));
        this.rememberDeferredFacts(factPass.deferredSessionIds, input.terminalFacts);
        return {
            interruptedSessionIds,
            ...(recoveredPtcTurnIds.size > 0 ? { recoveredPtcTurnIds: [...recoveredPtcTurnIds] } : {}),
        };
    }
    reconcilePendingPtcBeforeSettledRead(sessionId) {
        const existing = this.inFlightReadReconciles.get(sessionId);
        if (existing)
            return existing;
        const run = this.runTrackedSettledReadReconcile(sessionId);
        this.inFlightReadReconciles.set(sessionId, run);
        return run;
    }
    async runTrackedSettledReadReconcile(sessionId) {
        try {
            await this.runSettledReadReconcile(sessionId);
        }
        finally {
            this.inFlightReadReconciles.delete(sessionId);
        }
    }
    async runSettledReadReconcile(sessionId) {
        const { messages, canonicalHistory } = this.options;
        if (!messages || !canonicalHistory)
            return;
        const deferredFacts = this.deferredTerminalFacts.get(sessionId);
        const session = await this.options.sessions.get?.(sessionId);
        if (session?.status === 'started' && !deferredFacts)
            return;
        await recoverPtcCrashState({ messages, history: canonicalHistory }, {
            processStartedAtMs: Date.now(),
            interruptedSessionIds: [sessionId],
            terminalFacts: deferredFacts ?? [],
            failOnAppendError: true,
        });
        this.deferredTerminalFacts.delete(sessionId);
    }
    rememberDeferredFacts(deferredSessionIds, terminalFacts) {
        for (const sessionId of deferredSessionIds) {
            const matching = (terminalFacts ?? []).filter((fact) => fact.sessionId === sessionId);
            if (matching.length > 0 || !this.deferredTerminalFacts.has(sessionId)) {
                this.deferredTerminalFacts.set(sessionId, matching);
            }
        }
    }
    async markSessionInterrupted(sessionId) {
        const updated = await this.options.sessions.update(sessionId, {
            status: 'interrupted',
            errorMessage: SESSION_INTERRUPTION_MESSAGE,
            errorCode: undefined,
            errorSource: SESSION_CRASH_RECOVERY_SOURCE,
            errorDetail: undefined,
            errorProviderId: undefined,
        });
        return updated?.status === 'interrupted';
    }
    async recoverInterruptedPtcState(input) {
        const { messages, canonicalHistory } = this.options;
        if (!messages || !canonicalHistory)
            return { recoveredTurnIds: [], deferredSessionIds: [] };
        const result = await recoverPtcCrashState({ messages, history: canonicalHistory }, input);
        return {
            recoveredTurnIds: result.recoveredTurnIds,
            deferredSessionIds: result.deferredSessionIds ?? [],
        };
    }
}
function normalizeBatchSize(value) {
    if (value === undefined)
        return DEFAULT_RECOVERY_BATCH_SIZE;
    if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError('Session recovery batchSize must be positive');
    }
    return Math.min(Math.floor(value), DEFAULT_RECOVERY_BATCH_SIZE);
}
//# sourceMappingURL=recovery-service.js.map