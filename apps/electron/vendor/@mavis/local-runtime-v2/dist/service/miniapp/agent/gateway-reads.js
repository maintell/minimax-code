/** The gateway's session reads and observers: `sessions`, `session` and `observe`. */
import { readMiniAppAgentObserveTarget } from '@mavis/shared/miniapp-surface';
import { MINIAPP_AGENT_MAX_OBSERVERS_PER_PLUGIN, MiniAppAgentError, } from './contracts.js';
import { AUDIT_MESSAGE, BUSY_MESSAGES, allowsRead, allowsRunOrRead, accessOf, authorize, readRefused, reject, refuse, unavailable, } from './gateway-admission.js';
import { isId } from './gateway-input.js';
export function endObservers(state, pluginId, permission) {
    const observers = state.observers.get(pluginId);
    if (!observers?.size)
        return;
    const ended = observers.size;
    for (const controller of observers)
        controller.abort();
    state.options.logger.info({ pluginId, permission, endedObservers: ended }, 'Mini App Agent observers ended by a permission switch');
}
function auditRead(state, caller, fields) {
    state.options.logger.info({
        pluginId: caller.pluginId,
        processGeneration: caller.processGeneration,
        source: caller.source,
        ...fields,
    }, AUDIT_MESSAGE);
}
/**
 * The Mini App's own session is readable with either capability; any other session needs
 * `session.read` and must be a visible root. Missing or switched-off access is refused
 * regardless of whether the session exists.
 */
async function readableSession(state, admitted, caller, sessionId) {
    let view;
    try {
        view = await admitted.bound.findSession(sessionId);
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'session-lookup', sessionId });
    }
    if (view && view.ownerPluginId === caller.pluginId)
        return view;
    if (!admitted.has('session.read'))
        throw readRefused(state, caller, admitted);
    if (!view?.listed) {
        throw reject(state, caller, new MiniAppAgentError('SESSION_NOT_FOUND', 'Mini App Agent session not found'), { sessionId });
    }
    return view;
}
/**
 * Re-checks an admission after an await, before anything reaches the caller: its arena must
 * still be the one admitted (a released or replaced generation gets nothing more, retryable
 * AGENT_UNAVAILABLE) and the access must still be on (PERMISSION_DENIED once switched off).
 */
function confirmAdmission(state, caller, admitted, permits) {
    if (state.arenas.get(caller.pluginId) !== admitted.arena) {
        throw reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent caller is out of date', true), { reason: 'arena-released' });
    }
    if (!permits(admitted.has)) {
        throw refuse(state, caller, 'PERMISSION_DENIED', 'switched-off');
    }
}
/** The Mini App's own session is readable with either access; any other needs `session.read`. */
function readRule(view, caller) {
    return view.ownerPluginId === caller.pluginId ? allowsRunOrRead : allowsRead;
}
/**
 * The refusal code of a read must name the grant the target needs, not an unrelated switch: when
 * the union gate fails while `session.read` is undeclared, a target that cannot be the caller's
 * own refuses as `NOT_PERMITTED` (declare `session.read`), while the caller's own session keeps
 * naming the switched-off `agent.run`. `session.read` declared is `PERMISSION_DENIED` either way.
 */
function readRefusalRule(access, own) {
    return own === false && !access.declared('session.read') ? allowsRead : allowsRunOrRead;
}
async function targetOwnership(state, caller, access, sessionId) {
    // The lookup can only change the code when the union gate already fails and the two rules
    // disagree: `session.read` undeclared while `agent.run` is declared.
    if (sessionId === undefined || allowsRunOrRead(access.has))
        return undefined;
    if (access.declared('session.read') || !access.declared('agent.run'))
        return undefined;
    try {
        const view = await state.ports?.findSession(sessionId);
        return view?.ownerPluginId === caller.pluginId;
    }
    catch {
        return undefined;
    }
}
export async function listSessions(state, caller) {
    const admitted = authorize(state, caller, allowsRead);
    let sessions;
    try {
        sessions = await admitted.bound.listSessions();
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'sessions-list' });
    }
    confirmAdmission(state, caller, admitted, allowsRead);
    auditRead(state, caller, { operation: 'sessions', count: sessions.length });
    return { sessions };
}
/** Admits a session read with the refusal code its target earns. */
async function admitRead(state, caller, requested) {
    const access = accessOf(state, caller);
    // No id reads the host chat (or every session), never the caller's own: it refuses with the
    // read grant's code.
    const own = requested === undefined
        ? false
        : access && (await targetOwnership(state, caller, access, requested));
    return authorize(state, caller, allowsRunOrRead, access ? readRefusalRule(access, own) : allowsRunOrRead);
}
export async function getSession(state, caller, input) {
    // Like `models().host`, the host chat comes from the tab Main resolved, never from the page.
    const forHost = input?.sessionId === undefined && caller.source === 'page';
    const sessionId = forHost ? caller.hostSessionId : input?.sessionId;
    const admitted = await admitRead(state, caller, input?.sessionId);
    if (forHost && caller.hostSessionId === undefined)
        return undefined;
    if (!isId(sessionId)) {
        throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent session needs a sessionId'));
    }
    const view = await readableSession(state, admitted, caller, sessionId);
    let text;
    try {
        text = await admitted.bound.lastAssistantText(sessionId);
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'session-reply', sessionId });
    }
    confirmAdmission(state, caller, admitted, readRule(view, caller));
    auditRead(state, caller, {
        operation: 'session',
        sessionId,
        ...(forHost ? { target: 'host' } : {}),
    });
    return { ...view.summary, ...view.detail, ...(text ? { lastAssistantText: text } : {}) };
}
/** Checks arguments and read access of one `observe` call before it takes a slot. */
async function admitObserver(state, caller, input, options) {
    const target = readMiniAppAgentObserveTarget(input);
    const sessionId = target && 'sessionId' in target ? target.sessionId : undefined;
    const admitted = await admitRead(state, caller, sessionId);
    const onEvent = options?.onEvent;
    if (!target || (sessionId !== undefined && !isId(sessionId)) || typeof onEvent !== 'function') {
        throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent observe needs onEvent and either a sessionId or all: true'));
    }
    if (sessionId === undefined) {
        if (!admitted.has('session.read'))
            throw readRefused(state, caller, admitted);
        return { admitted, sessionId, onEvent, rule: allowsRead };
    }
    const view = await readableSession(state, admitted, caller, sessionId);
    return { admitted, sessionId, onEvent, rule: readRule(view, caller) };
}
/**
 * Observers are kept apart from `listeners` and from the run slots: watching a session never
 * answers its asks, and does not count toward the per-minute start limit.
 */
export async function observe(state, caller, input, options) {
    const admission = await admitObserver(state, caller, input, options);
    const { admitted, sessionId, onEvent } = admission;
    const { arena, bound } = admitted;
    // The arena may have been released or the access switched off during the session lookup.
    confirmAdmission(state, caller, admitted, admission.rule);
    const observers = state.observers.get(caller.pluginId) ?? new Set();
    if (observers.size >= MINIAPP_AGENT_MAX_OBSERVERS_PER_PLUGIN) {
        throw reject(state, caller, new MiniAppAgentError('BUSY', BUSY_MESSAGES.observer_limit, true, 'observer_limit'), { reason: 'observer_limit' });
    }
    const controller = new AbortController();
    observers.add(controller);
    state.observers.set(caller.pluginId, observers);
    arena.observers.add(controller);
    const signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
    const scope = sessionId === undefined ? { scope: 'all' } : { scope: 'session', sessionId };
    auditRead(state, caller, { operation: 'observe', phase: 'admission', ...scope });
    try {
        if (sessionId === undefined)
            await bound.observeSessions({ signal, onEvent });
        else
            await bound.observeSession({ sessionId, signal, onEvent });
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'observe', ...scope });
    }
    finally {
        arena.observers.delete(controller);
        observers.delete(controller);
        if (observers.size === 0 && state.observers.get(caller.pluginId) === observers) {
            state.observers.delete(caller.pluginId);
        }
    }
    auditRead(state, caller, { operation: 'observe', phase: 'terminal', ...scope });
}
//# sourceMappingURL=gateway-reads.js.map