import { KeyedOperationQueue } from '../../../infra/util/keyed-operation-queue.js';
import { detachWorkspacePreparation } from '../indexing/orchestration/service-helpers.js';
/** @internal Storage key shared by the V2 indexing adapter and its tests. */
export const WORKSPACE_INDEXING_ENABLED_PREFERENCE_KEY = 'workspace-indexing-enabled';
/**
 * V2 owner for workspace-indexing policy and lifecycle. The scanner/storage
 * worker sits behind a narrow injected port; HTTP and Turn lifecycle callers
 * only know this owner.
 */
export class WorkspaceIndexingServiceImpl {
    options;
    pendingPreferenceWrite = Promise.resolve();
    evalIngress = new KeyedOperationQueue();
    activeTurnTokens = new Map();
    closed = false;
    generation = 0;
    constructor(options) {
        this.options = options;
    }
    async getPreference() {
        const forced = this.options.forced === true;
        const persisted = await this.options.preferences.get(WORKSPACE_INDEXING_ENABLED_PREFERENCE_KEY);
        return { enabled: forced || persisted === true, forced };
    }
    setEnabled(enabled) {
        if (this.closed)
            return Promise.reject(new Error('workspace_indexing_closed'));
        // Invalidate admitted reads immediately, including disable→enable races.
        if (!this.options.forced)
            this.generation += 1;
        const previous = this.pendingPreferenceWrite;
        const update = async () => {
            try {
                await previous;
            }
            catch {
                // A failed preference write must not block later user changes.
            }
            if (this.closed)
                throw new Error('workspace_indexing_closed');
            if (!this.options.forced) {
                await this.options.preferences.set(WORKSPACE_INDEXING_ENABLED_PREFERENCE_KEY, enabled);
                if (this.closed)
                    throw new Error('workspace_indexing_closed');
                if (!enabled)
                    this.options.worker?.closePrewarm();
            }
            return this.getPreference();
        };
        const pending = update();
        this.pendingPreferenceWrite = pending;
        return pending;
    }
    async prewarm(workspaceDir) {
        const generation = this.generation;
        const value = workspaceDir.trim();
        if (!value || this.closed)
            return;
        try {
            if (!(await this.getPreference()).enabled)
                return;
        }
        catch {
            // Indexing is a weak dependency; a preference read failure must not
            // turn workspace selection into a failed Desktop request.
            return;
        }
        // Prewarm is advisory. Consume failures here so an indexing outage never
        // turns the Desktop request into a process-level unhandled rejection.
        // The DesktopService contract is intentionally schedule-only: scanning and
        // packaging continue in the background after the HTTP response returns.
        schedulePrewarm(this.options.worker?.prewarm ?? this.options.prewarm, value, () => this.isCurrent(generation));
    }
    async prepareSessionStart(sessionId) {
        const generation = this.generation;
        if (this.closed)
            return { status: 'disabled' };
        try {
            const preference = await this.getPreference();
            if (!preference.enabled || !this.isCurrent(generation))
                return { status: 'disabled' };
            const session = await this.options.getSession?.(sessionId);
            if (!this.isCurrent(generation))
                return { status: 'disabled' };
            if (!session)
                return { status: 'no_session' };
            if (!isEligible(session))
                return { status: 'no_workspace' };
            const worker = this.options.worker;
            if (!worker)
                return { status: 'disabled' };
            const result = await worker.prepareSessionStart({
                sessionId: session.sessionId,
                workspaceDir: session.workspaceDir,
            });
            return this.isCurrent(generation) ? result : { status: 'disabled' };
        }
        catch (error) {
            return { status: 'degraded', code: errorCode(error, 'workspace_initial_snapshot_failed') };
        }
    }
    async captureRevisionAfterTurn(sessionId) {
        const generation = this.generation;
        if (this.closed)
            return { status: 'disabled' };
        try {
            const preference = await this.getPreference();
            if (!preference.enabled || !this.isCurrent(generation))
                return { status: 'disabled' };
            const session = await this.options.getSession?.(sessionId);
            if (!this.isCurrent(generation))
                return { status: 'disabled' };
            if (!session || !isEligible(session))
                return { status: 'not_prepared' };
            const worker = this.options.worker;
            if (!worker)
                return { status: 'not_prepared' };
            const result = await worker.captureRevisionAfterTurn({
                sessionId: session.sessionId,
                workspaceDir: session.workspaceDir,
            });
            return this.isCurrent(generation) ? result : { status: 'disabled' };
        }
        catch (error) {
            return { status: 'degraded', code: errorCode(error, 'workspace_revision_capture_failed') };
        }
    }
    captureEvalTurn(sessionId, trigger) {
        if (this.closed || !this.options.worker?.captureEvalTurn)
            return;
        // Admission (`getSession` + synchronous worker enqueue) is serialized per
        // Session so `turn_end(k)` always registers before `turn_start(k+1)` flushes it.
        detachWorkspacePreparation((async () => {
            const { settled } = await this.admitEvalCapture(sessionId, trigger);
            await settled;
        })());
    }
    async captureEvalTurnBeforeStart(sessionId, turn) {
        if (this.closed || !this.options.worker?.captureEvalTurn)
            return;
        const { settled } = await this.admitEvalCapture(sessionId, { trigger: 'turn_start', turnId: turn.turnId, turnSequence: turn.turnSequence }, turn.signal);
        await settled;
    }
    admitEvalCapture(sessionId, trigger, signal) {
        return this.evalIngress.run(sessionId, async () => {
            const capture = this.options.worker?.captureEvalTurn;
            if (this.closed || !capture)
                return { settled: Promise.resolve() };
            try {
                const session = await this.options.getSession?.(sessionId);
                if (!session || !session.workspaceDir.trim() || session.parentSessionId) {
                    return { settled: Promise.resolve() };
                }
                if (session.visibility === 'hidden' && !session.sideChatOrigin) {
                    return { settled: Promise.resolve() };
                }
                const pending = capture({
                    sessionId,
                    workspaceDir: session.workspaceDir,
                    eval: trigger,
                    ...(signal ? { signal } : {}),
                });
                return { settled: consumeEvalCaptureError(pending) };
            }
            catch {
                return { settled: Promise.resolve() };
            }
        });
    }
    async beginTurn(sessionId, turnId, signal) {
        const holdTurn = this.options.worker?.holdTurn;
        if (!this.canAdmitTurnHold(holdTurn, signal))
            return;
        const turnKey = `${sessionId}:${turnId}`;
        const token = Symbol(turnKey);
        this.activeTurnTokens.set(turnKey, token);
        try {
            const workspaceDir = await this.resolveHeldTurnWorkspace(sessionId, turnKey, token, signal);
            if (!workspaceDir) {
                this.clearTurnToken(turnKey, token);
                return;
            }
            await holdTurn({ workspaceDir, turnKey });
            if (!this.ownsTurnToken(turnKey, token)) {
                this.options.worker?.releaseTurn?.(turnKey);
            }
        }
        catch {
            this.clearTurnToken(turnKey, token);
        }
    }
    canAdmitTurnHold(holdTurn, signal) {
        return !this.closed && Boolean(holdTurn) && !signal?.aborted;
    }
    ownsTurnToken(turnKey, token) {
        return !this.closed && this.activeTurnTokens.get(turnKey) === token;
    }
    clearTurnToken(turnKey, token) {
        if (this.activeTurnTokens.get(turnKey) === token) {
            this.activeTurnTokens.delete(turnKey);
        }
    }
    async resolveHeldTurnWorkspace(sessionId, turnKey, token, signal) {
        const session = await this.options.getSession?.(sessionId);
        if (signal?.aborted || !this.ownsTurnToken(turnKey, token))
            return undefined;
        return session && isEligible(session) ? session.workspaceDir : undefined;
    }
    endTurn(sessionId, turnId) {
        const turnKey = `${sessionId}:${turnId}`;
        this.activeTurnTokens.delete(turnKey);
        try {
            this.options.worker?.releaseTurn?.(turnKey);
        }
        catch {
            // Prewarm release is advisory; settlement must never throw.
        }
    }
    async deleteSession(sessionId, completeDeletion) {
        if (this.options.worker?.deleteSession) {
            await this.options.worker.deleteSession(sessionId, completeDeletion);
            return;
        }
        await completeDeletion?.();
    }
    listSnapshotSessions(options) {
        if (this.closed)
            return Promise.resolve([]);
        return this.options.worker?.listSnapshotSessions?.(options) ?? Promise.resolve([]);
    }
    reclaimSessionSnapshot(sessionId, shouldReclaim) {
        if (this.closed)
            return Promise.resolve({ status: 'skipped', reason: 'not_eligible' });
        return (this.options.worker?.reclaimSessionSnapshot?.(sessionId, shouldReclaim) ??
            Promise.resolve({ status: 'skipped', reason: 'not_found' }));
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.generation += 1;
        this.activeTurnTokens.clear();
        this.options.worker?.closePrewarm();
    }
    isCurrent(generation) {
        return !this.closed && generation === this.generation;
    }
}
function schedulePrewarm(prewarm, workspaceDir, isCurrent) {
    if (!prewarm)
        return;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- queueMicrotask is detached and runPrewarm consumes both sync and async failures
    queueMicrotask(async () => {
        if (isCurrent())
            await runPrewarm(prewarm, workspaceDir);
    });
}
async function runPrewarm(prewarm, workspaceDir) {
    try {
        await prewarm(workspaceDir);
    }
    catch {
        // Prewarm is advisory; a failed background request must not affect HTTP.
    }
}
async function consumeEvalCaptureError(pending) {
    try {
        await pending;
    }
    catch {
        // Eval captures are evidence for feedback; they never affect the Session.
    }
}
function isEligible(session) {
    return session.isDefaultWorkspace === false && session.workspaceDir.trim().length > 0;
}
function errorCode(error, fallback) {
    if (error && typeof error === 'object') {
        const code = Reflect.get(error, 'code');
        if (typeof code === 'string' && code.trim())
            return code;
    }
    if (error instanceof Error && error.name.trim())
        return error.name;
    return fallback;
}
//# sourceMappingURL=workspace-indexing.service.js.map