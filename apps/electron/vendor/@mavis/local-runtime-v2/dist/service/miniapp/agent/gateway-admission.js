/**
 * Admission state shared by the Mini App Agent gateway's turns and its session reads: the
 * per-plugin arenas and budgets, the caller's access, and the audited refusals.
 */
import { MINIAPP_SWITCH_BY_CAPABILITY, miniAppPermissionVerdict, } from '@mavis/shared/miniapp-surface';
import { MiniAppAgentError, } from './contracts.js';
/** The single place that turns a bound gateway plus an arena into access views. */
export function accessOf(state, caller) {
    const arena = state.ports ? state.arenas.get(caller.pluginId) : undefined;
    if (!arena)
        return undefined;
    const declared = (access) => declares(arena.policy, access);
    const has = (access) => declared(access) && isSwitchedOn(state, caller.pluginId, access);
    return { arena, declared, has };
}
export const AUDIT_MESSAGE = 'Mini App Agent run';
export const RUN_PERMISSION = MINIAPP_SWITCH_BY_CAPABILITY['agent.run'];
export const READ_PERMISSION = MINIAPP_SWITCH_BY_CAPABILITY['session.read'];
export function isSwitchedOn(state, pluginId, access) {
    return state.switches?.isEnabled(pluginId, MINIAPP_SWITCH_BY_CAPABILITY[access]) ?? true;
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
export function authorize(state, caller, permits = allowsRun, 
/**
 * The capability whose verdict names the refusal when `permits` fails. A union gate (own
 * session: `agent.run` or `session.read`) passes when either is usable, but must not report
 * the other capability's switch: a read refused because `session.read` is undeclared is
 * `NOT_PERMITTED` even while `agent.run` is merely switched off.
 */
refusalRule = permits) {
    if (!state.ports) {
        throw new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent is not available');
    }
    const access = accessOf(state, caller);
    // No arena: never authorized, or retired / revoked.
    if (!access)
        throw refuse(state, caller, 'NOT_PERMITTED', 'no-arena');
    const { arena, declared, has } = access;
    if (miniAppPermissionVerdict({ declared: permits(declared), enabled: permits(has) }) !== null) {
        const verdict = miniAppPermissionVerdict({
            declared: refusalRule(declared),
            enabled: refusalRule(has),
        });
        throw refuse(state, caller, verdict, verdict === 'NOT_PERMITTED' ? 'policy' : 'switched-off');
    }
    if (arena.processGeneration !== caller.processGeneration) {
        throw reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent caller is out of date', true), { reason: 'generation-mismatch' });
    }
    return { bound: state.ports, arena, has };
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
/** The abort reason a revoked switch hands the arena's controllers; only it survives `abortError`. */
export function revocationError() {
    const error = permissionError('PERMISSION_DENIED');
    revocations.add(error);
    return error;
}
export function abortError(signal) {
    const reason = signal?.reason;
    return reason instanceof MiniAppAgentError && revocations.has(reason)
        ? reason
        : new MiniAppAgentError('REQUEST_CANCELLED', 'Mini App Agent run was cancelled');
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
export function errorName(error) {
    return error instanceof Error ? error.name : typeof error;
}
export function declares(policy, access) {
    return policy.kind === 'allowlist' && policy.capabilities.includes(access);
}
function allowsRun(has) {
    return has('agent.run');
}
export function allowsRead(has) {
    return has('session.read');
}
/** Either capability reads the Mini App's own sessions; anything else also needs `session.read`. */
export function allowsRunOrRead(has) {
    return has('agent.run') || has('session.read');
}
/** `session.read` is missing: never declared, or switched off by the user. */
export function readRefused(state, caller, admitted) {
    const declared = declares(admitted.arena.policy, 'session.read');
    const verdict = miniAppPermissionVerdict({ declared, enabled: false });
    return refuse(state, caller, verdict, declared ? 'switched-off' : 'policy');
}
//# sourceMappingURL=gateway-admission.js.map