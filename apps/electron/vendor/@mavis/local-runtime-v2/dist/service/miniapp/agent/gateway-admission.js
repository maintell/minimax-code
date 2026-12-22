/**
 * Admission state shared by the Mini App Agent gateway's turns and its session reads: the
 * per-plugin arenas and budgets, the caller's access, and the audited refusals.
 */
import { MINIAPP_AGENT_CAPABILITIES, MINIAPP_SWITCH_BY_CAPABILITY, } from '@mavis/shared/miniapp-surface';
import { MINIAPP_AGENT_MAX_STARTS_PER_MINUTE, MINIAPP_AGENT_RATE_PER_SLOT, MINIAPP_AGENT_RATE_WINDOW_MS, MiniAppAgentError, } from './contracts.js';
import { hasFreeSlot, joinSlot, occupy, runningSlot, slotsOf, } from './run-slots.js';
import { markPendingGrants } from '../grant/index.js';
/** The single place that turns a bound gateway plus an arena into access views. */
export function accessOf(state, caller) {
    const arena = state.ports ? state.arenas.get(caller.pluginId) : undefined;
    if (!arena)
        return undefined;
    const declared = (access) => declares(arena.policy, access);
    const has = (access) => declared(access) && judgeAccess(state, caller.pluginId, access) === 'allow';
    const open = (access) => declared(access) && judgeAccess(state, caller.pluginId, access) !== 'deny';
    return { arena, declared, has, open };
}
export const AUDIT_MESSAGE = 'Mini App Agent run';
export const RUN_PERMISSION = MINIAPP_SWITCH_BY_CAPABILITY['agent.run'];
export const READ_PERMISSION = MINIAPP_SWITCH_BY_CAPABILITY['session.read'];
export const SESSION_RUN_PERMISSION = MINIAPP_SWITCH_BY_CAPABILITY['session.run'];
export function judgeAccess(state, pluginId, access) {
    return state.grants?.judge(pluginId, MINIAPP_SWITCH_BY_CAPABILITY[access]) ?? 'allow';
}
export function reject(state, caller, error, fields = {}) {
    state.options.logger.warn({
        pluginId: caller.pluginId,
        processGeneration: caller.processGeneration,
        source: caller.source,
        phase: 'rejected',
        errorCode: error.code,
        ...fields,
    }, AUDIT_MESSAGE);
    return error;
}
/**
 * Fails closed until bound, then checks the caller's arena and its policy. A caller of an
 * older generation (its page `runId` is stale or the Node process restarted) is unavailable,
 * not refused: the current generation may run.
 */
export function authorize(state, caller, 
/**
 * The rule of this very operation and target, so a refusal names the grant it needs and a
 * wait is only ever for a grant whose approval can let it through.
 */
permits = allowsRun, { undecided = 'wait', } = {}) {
    if (!state.ports) {
        throw new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent is not available');
    }
    const access = accessOf(state, caller);
    // No arena: never authorized, or retired / revoked.
    if (!access)
        throw refuse(state, caller, 'NOT_PERMITTED', 'no-arena');
    const { arena, declared, has, open } = access;
    const stale = arena.processGeneration !== caller.processGeneration;
    if (!permits(has)) {
        if (!permits(declared))
            throw refuse(state, caller, 'NOT_PERMITTED', 'policy');
        if (!permits(open))
            throw refuse(state, caller, 'PERMISSION_DENIED', 'switched-off');
        // A caller of an ended generation must never get an error it could wait on: its waits
        // were already swept when the generation ended.
        if (stale)
            throw outOfDate(state, caller);
        if (undecided === 'wait')
            throw approvalRequired(state, caller, pendingOf(access, permits));
    }
    if (stale)
        throw outOfDate(state, caller);
    const allowed = new Set(MINIAPP_AGENT_CAPABILITIES.filter(has));
    const pool = state.pools.get(caller.pluginId);
    // `registerArena` creates the pool before the arena; an arena without one is a broken state.
    if (!pool)
        throw new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent is not available');
    return { bound: state.ports, arena, pool, accountEpoch: state.accountEpoch, has, open, allowed };
}
/**
 * The grants `rule` accepts among those allowed at admission: what admitted the call. Narrowing
 * a set with a stricter rule only ever removes grants; nothing is added after admission.
 */
export function admittedBy(allowed, rule) {
    return new Set([...allowed].filter((capability) => rule((candidate) => candidate === capability)));
}
function outOfDate(state, caller) {
    return reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent caller is out of date', true), { reason: 'generation-mismatch' });
}
/**
 * The permissions `rule` can use that are declared and not chosen yet: those the user could
 * still allow to make it pass. A capability is usable by `rule` when it passes on that one alone.
 */
function pendingOf(access, rule) {
    return MINIAPP_AGENT_CAPABILITIES.filter((capability) => rule((candidate) => candidate === capability) &&
        access.open(capability) &&
        !access.has(capability)).map((capability) => MINIAPP_SWITCH_BY_CAPABILITY[capability]);
}
/** Refused only because the user has not chosen yet; marked so a caller that can ask may wait. */
function approvalRequired(state, caller, pending) {
    const error = new MiniAppAgentError('APPROVAL_REQUIRED', 'The user has not chosen yet whether the Mini App may use this Agent permission');
    return reject(state, caller, markPendingGrants(error, pending), {
        reason: 'undecided',
        pending,
    });
}
function permissionError(verdict) {
    return verdict === 'NOT_PERMITTED'
        ? new MiniAppAgentError('NOT_PERMITTED', 'Mini App is not permitted to use the Agent')
        : new MiniAppAgentError('PERMISSION_DENIED', 'The user switched this Agent permission off for the Mini App');
}
export function refuse(state, caller, verdict, reason) {
    return reject(state, caller, permissionError(verdict), { reason });
}
const revocations = new WeakSet();
const accountSwitches = new WeakSet();
/** Abort reasons created here retain their specific outcome when a controller is aborted. */
export function revocationError() {
    const error = permissionError('PERMISSION_DENIED');
    revocations.add(error);
    return error;
}
function accountSwitchError() {
    const error = new MiniAppAgentError('REQUEST_CANCELLED', 'Mini App Agent run was ended by an account switch');
    accountSwitches.add(error);
    return error;
}
export function abortError(signal) {
    const reason = signal?.reason;
    if (reason instanceof MiniAppAgentError && revocations.has(reason))
        return reason;
    if (reason instanceof MiniAppAgentError && accountSwitches.has(reason))
        return reason;
    return new MiniAppAgentError('REQUEST_CANCELLED', 'Mini App Agent run was cancelled');
}
export function onAccountReset(state) {
    state.accountEpoch += 1;
    let endedObservers = 0;
    for (const observers of state.observers.values()) {
        endedObservers += observers.size;
        for (const controller of observers)
            controller.abort();
    }
    let cancelledQueuedTurns = 0;
    let abortedRuns = 0;
    for (const pool of state.pools.values()) {
        const queued = pool.queue.splice(0);
        cancelledQueuedTurns += queued.length;
        for (const entry of queued)
            entry.cancel();
        for (const slot of slotsOf(pool, 'agent:run')) {
            abortedRuns += 1;
            slot.controller.abort(accountSwitchError());
        }
        // A turn running in the user's session is the user's; its caller only lets go of it.
        for (const slot of slotsOf(pool, 'session:run'))
            slot.detachController.abort();
    }
    if (endedObservers === 0 && cancelledQueuedTurns === 0 && abortedRuns === 0)
        return;
    state.options.logger.info({ endedObservers, cancelledQueuedTurns, abortedRuns }, 'Mini App Agent work stopped by an account switch');
}
export const BUSY_MESSAGES = {
    session_busy: 'Mini App Agent session is already running',
    queue_full: 'Too many Mini App Agent runs are waiting',
    rate_limited: 'Too many Mini App Agent runs were started in the last minute',
    observer_limit: 'Too many Mini App Agent observers',
};
export function unavailable(state, caller, error, context) {
    // Every caller fails before a turn is dispatched, so the request can be retried as a whole.
    return reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent session is unavailable', true), { ...context, errorName: errorName(error) });
}
/**
 * A failure before the session ran anything: a `MiniAppAgentError` (e.g. INVALID_ARGUMENTS) reaches
 * the caller as it is, anything else is a retryable `AGENT_UNAVAILABLE`.
 */
export function setupFailure(state, caller, error, context) {
    if (!(error instanceof MiniAppAgentError))
        return unavailable(state, caller, error, context);
    return reject(state, caller, error, { ...context, errorName: errorName(error) });
}
export function errorName(error) {
    return error instanceof Error ? error.name : typeof error;
}
export function declares(policy, access) {
    return policy.kind === 'allowlist' && policy.capabilities.includes(access);
}
/** Turns, session creation, `open`; discovery and `reply` pass it with undecided `pass`. */
export function allowsRun(has) {
    return has('agent.run');
}
export function allowsRead(has) {
    return has('session.read');
}
/** `session.run`: continue one of the user's sessions; needs nothing else. */
export function allowsSessionRun(has) {
    return has('session.run');
}
/** Either capability reads the Mini App's own sessions; anything else also needs `session.read`. */
export function allowsRunOrRead(has) {
    return has('agent.run') || has('session.read');
}
export function admit(state, call, invalid) {
    const { caller, sessionId } = call;
    const admitted = authorize(state, caller, ruleOf(call));
    if (invalid !== undefined) {
        throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', invalid));
    }
    if (sessionId !== undefined)
        refuseRunningSession(state, call, admitted.pool, sessionId);
    return admitted;
}
/** Without `whenBusy`, a session holding a slot refuses another call before it waits anywhere. */
export function refuseRunningSession(state, call, pool, sessionId) {
    if (call.whenBusy === undefined && pool.runningSessions.has(sessionId)) {
        throw busy(state, call, 'session_busy');
    }
}
function ruleOf(call) {
    return call.capability === 'session.run' ? allowsSessionRun : allowsRun;
}
/**
 * Caps how many turns one plugin may start per minute, counted when a slot is taken or a
 * `whenBusy` call joins one (a call that only waited or was refused does not count), so a runaway
 * page or Node loop cannot keep the Agent busy. The cap scales with `agentConcurrency`.
 */
function rateLimit(state, call, pool) {
    const { pluginId } = call.caller;
    const now = state.options.nowMs();
    const starts = state.recentStartsMs.get(pluginId) ?? [];
    let oldest = starts[0];
    while (oldest !== undefined && now - oldest >= MINIAPP_AGENT_RATE_WINDOW_MS) {
        starts.shift();
        oldest = starts[0];
    }
    const limit = Math.max(MINIAPP_AGENT_MAX_STARTS_PER_MINUTE, MINIAPP_AGENT_RATE_PER_SLOT * pool.maxConcurrent);
    if (starts.length >= limit)
        throw busy(state, call, 'rate_limited');
    starts.push(now);
    state.recentStartsMs.set(pluginId, starts);
}
function busy(state, call, reason) {
    const message = BUSY_MESSAGES[reason];
    return reject(state, call.caller, new MiniAppAgentError('BUSY', message, true, reason), {
        reason,
    });
}
export async function acquireSlot(state, pool, call) {
    const running = runningSlot(pool, call.sessionId);
    if (running)
        return joinOrBusy(state, pool, call, { session: running });
    if (hasFreeSlot(pool))
        return takeSlot(state, pool, call);
    return enqueue(state, pool, call);
}
/** Takes a free run slot; the per-minute cap is charged here, so only turns that start count. */
function takeSlot(state, pool, call, queuedAt) {
    rateLimit(state, call, pool);
    return occupy(pool, call.permission, call.sessionId, queuedAt);
}
/**
 * A `whenBusy` call shares its session's slot unless too many joined calls are in flight; joining
 * is charged to the per-minute cap like taking a slot.
 */
function joinOrBusy(state, pool, call, target) {
    if (pool.joined >= pool.maxQueued)
        throw busy(state, call, 'queue_full');
    rateLimit(state, call, pool);
    const slot = joinSlot(pool, call.permission, target.session, target.queuedAt);
    if (!slot)
        throw busy(state, call, 'queue_full');
    return slot;
}
/**
 * Waits for a slot. The slot is taken synchronously in `drain`, so no later call can overtake;
 * leaving the queue (caller abort, arena release) settles as `REQUEST_CANCELLED`.
 */
function enqueue(state, pool, call) {
    const signals = waitSignals(call);
    if (pool.queue.length >= pool.maxQueued) {
        throw busy(state, call, 'queue_full');
    }
    if (signals.some((signal) => signal.aborted))
        throw cancelledWhileQueued(state, call);
    const position = pool.queue.length + 1;
    return new Promise((resolve, rejectWait) => {
        const leave = () => {
            for (const signal of signals)
                signal.removeEventListener('abort', onAbort);
        };
        const entry = {
            permission: call.permission,
            dequeue() {
                leave();
                try {
                    resolve(takeDequeuedSlot(state, pool, call, position));
                }
                catch (error) {
                    rejectWait(error);
                }
            },
            cancel() {
                leave();
                rejectWait(cancelledWhileQueued(state, call));
            },
            refuse() {
                leave();
                rejectWait(reject(state, call.caller, permissionError('PERMISSION_DENIED'), {
                    reason: 'switched-off',
                    stage: 'queue',
                    operation: call.operation,
                }));
            },
        };
        const onAbort = () => {
            const index = pool.queue.indexOf(entry);
            if (index === -1)
                return;
            pool.queue.splice(index, 1);
            entry.cancel();
        };
        for (const signal of signals)
            signal.addEventListener('abort', onAbort, { once: true });
        pool.queue.push(entry);
        notifyQueued(state, call, position);
    });
}
/** What withdraws a call still waiting for a slot: a cancel, or for `sessionRun` a detach too. */
function waitSignals(call) {
    const { signal, detachSignal } = call.runOptions;
    return [signal, detachSignal].filter((entry) => entry !== undefined);
}
/**
 * A dequeued call takes the free slot, or joins its session's when an earlier call for that
 * session started meanwhile (only with `whenBusy`; otherwise it is `BUSY`).
 */
function takeDequeuedSlot(state, pool, call, position) {
    const running = runningSlot(pool, call.sessionId);
    if (!running)
        return takeSlot(state, pool, call, position);
    if (call.whenBusy === undefined)
        throw busy(state, call, 'session_busy');
    return joinOrBusy(state, pool, call, { session: running, queuedAt: position });
}
function cancelledWhileQueued(state, call) {
    return reject(state, call.caller, new MiniAppAgentError('REQUEST_CANCELLED', 'Mini App Agent run was cancelled'), {
        stage: 'queue',
        operation: call.operation,
        ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
    });
}
/** `run.queued` precedes admission, so it names a session only when the call continues one. */
function notifyQueued(state, call, position) {
    const { onQueued } = call.runOptions;
    if (!onQueued)
        return;
    const { sessionId } = call;
    try {
        onQueued({ type: 'run.queued', ...(sessionId === undefined ? {} : { sessionId }), position });
    }
    catch (error) {
        state.options.logger.warn({ pluginId: call.caller.pluginId, position, errorName: errorName(error) }, 'Mini App Agent listener threw on run.queued');
    }
}
/**
 * The call was admitted before its lookups; a switch turned off or a cancel since then must stop
 * the text before it reaches a turn.
 */
export function confirmDelivery(state, call, signal, accountEpoch) {
    if (state.accountEpoch !== accountEpoch) {
        throw abortError(signal);
    }
    // Only a deny stops admitted work; switching back to "not chosen yet" does not.
    if (judgeAccess(state, call.caller.pluginId, call.capability) === 'deny') {
        throw permissionError('PERMISSION_DENIED');
    }
    if (signal.aborted) {
        throw abortError(signal);
    }
}
export async function dispatch(state, call, admission, start) {
    const { options } = state;
    const { caller, whenBusy } = call;
    const { sessionId, agentName, model, queuedAt, joined } = admission;
    const startedAtMs = options.nowMs();
    const audit = {
        pluginId: caller.pluginId,
        processGeneration: caller.processGeneration,
        source: caller.source,
        sessionId,
        operation: call.operation,
    };
    const logTerminal = (fields) => options.logger.info({ ...audit, phase: 'terminal', ...fields, durationMs: options.nowMs() - startedAtMs }, AUDIT_MESSAGE);
    options.logger.info({
        ...audit,
        phase: 'admission',
        ...(agentName ? { agentName } : {}),
        ...(model ? { model: `${model.providerId}/${model.modelId}` } : {}),
        ...(queuedAt === undefined ? {} : { queued: true, position: queuedAt }),
        ...(whenBusy ? { whenBusy } : {}),
        ...(joined ? { joined: true } : {}),
    }, AUDIT_MESSAGE);
    try {
        const result = await start();
        logTerminal({ status: result.status });
        return { sessionId, ...result };
    }
    catch (error) {
        // The turn may already be dispatched, so an unexpected failure cannot be reported as not run.
        const failure = error instanceof MiniAppAgentError
            ? error
            : new MiniAppAgentError('AGENT_OUTCOME_UNKNOWN', 'Mini App Agent run outcome is unknown');
        logTerminal({
            status: 'error',
            stage: 'turn',
            errorCode: failure.code,
            errorName: errorName(error),
        });
        throw failure;
    }
}
//# sourceMappingURL=gateway-admission.js.map