/**
 * Admission state shared by the Mini App Agent gateway's turns and its session reads: the
 * per-plugin arenas and budgets, the caller's access, and the audited refusals.
 */
import { MINIAPP_AGENT_CAPABILITIES, MINIAPP_SWITCH_BY_CAPABILITY, } from '@mavis/shared/miniapp-surface';
import { MiniAppAgentError, } from './contracts.js';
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
    return { bound: state.ports, arena, accountEpoch: state.accountEpoch, has, open, allowed };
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
export function permissionError(verdict) {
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
    for (const arena of state.arenas.values()) {
        const queued = arena.queue.splice(0);
        cancelledQueuedTurns += queued.length;
        for (const entry of queued)
            entry.cancel();
        abortedRuns += arena.calls.size;
        for (const controller of arena.calls)
            controller.abort(accountSwitchError());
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
/** Either capability reads the Mini App's own sessions; anything else also needs `session.read`. */
export function allowsRunOrRead(has) {
    return has('agent.run') || has('session.read');
}
//# sourceMappingURL=gateway-admission.js.map