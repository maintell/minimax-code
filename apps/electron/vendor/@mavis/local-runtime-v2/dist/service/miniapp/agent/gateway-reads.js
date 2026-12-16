import { readMiniAppAgentObserveTarget, } from '@mavis/shared/miniapp-surface';
import { MINIAPP_AGENT_MAX_OBSERVERS_PER_PLUGIN, MiniAppAgentError, } from './contracts.js';
import { AUDIT_MESSAGE, BUSY_MESSAGES, admittedBy, allowsRead, allowsRunOrRead, accessOf, authorize, reject, refuse, unavailable, } from './gateway-admission.js';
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
function throwIfAccountSwitched(state, caller, accountEpoch) {
    if (state.accountEpoch === accountEpoch)
        return;
    throw reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent read is unavailable after an account switch', true), { reason: 'account-switch' });
}
/**
 * Re-checks an admission after an await, before anything reaches the caller: its arena must
 * still be the one admitted (a released or replaced generation, or account switch, gets nothing
 * more, retryable AGENT_UNAVAILABLE), and at least one grant that admitted it must not have been
 * denied since (PERMISSION_DENIED). A grant that did not admit it cannot keep it alive, whatever
 * its state.
 */
function confirmAdmission(state, caller, admitted, by) {
    if (state.arenas.get(caller.pluginId) !== admitted.arena) {
        throw reject(state, caller, new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent caller is out of date', true), { reason: 'arena-released' });
    }
    throwIfAccountSwitched(state, caller, admitted.accountEpoch);
    // Only a deny stops admitted work; switching back to "not chosen yet" does not.
    if (![...by].some(admitted.open)) {
        throw refuse(state, caller, 'PERMISSION_DENIED', 'switched-off');
    }
}
function readRule(own) {
    return own ? allowsRunOrRead : allowsRead;
}
async function findView(state, caller, bound, sessionId) {
    try {
        return await bound.findSession(sessionId);
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'session-lookup', sessionId });
    }
}
/**
 * Admits a read of `sessionId` under the rule of its target; without an id the read reaches
 * beyond the Mini App's own sessions, so it needs `session.read`. The target's owner is looked
 * up first only when the two rules can disagree (`agent.run` declared, `session.read` not
 * allowed): any other target needs `session.read`, so a refusal names that grant and a wait is
 * only ever for one whose approval can admit the read. A missing session reads as not the
 * Mini App's own, so a refusal never tells whether it exists.
 */
async function admitRead(state, caller, sessionId) {
    const accountEpoch = state.accountEpoch;
    const access = accessOf(state, caller);
    const ports = state.ports;
    const lookup = sessionId !== undefined &&
        isId(sessionId) &&
        ports !== undefined &&
        access?.declared('agent.run') === true &&
        !access.has('session.read');
    const view = lookup ? await findView(state, caller, ports, sessionId) : undefined;
    // The preliminary lookup ran under the previous account; do not admit or prompt under the new one.
    throwIfAccountSwitched(state, caller, accountEpoch);
    const admitted = authorize(state, caller, readRule(view?.ownerPluginId === caller.pluginId));
    // A read admitted without looking its target up may still turn out to be of an own session.
    const ownerUnknown = !lookup && sessionId !== undefined && isId(sessionId);
    const rule = ownerUnknown ? allowsRunOrRead : readRule(view?.ownerPluginId === caller.pluginId);
    return { admitted, by: admittedBy(admitted.allowed, rule), ...(view ? { view } : {}) };
}
/**
 * The target of an admitted read and the grants that admitted it. Access was decided at
 * admission: the Mini App's own session needed either grant, anything else `session.read`,
 * which the admission already holds, so nothing here judges a grant again. A target that is
 * not the Mini App's own narrows the grants to `session.read`. Any other session must be a
 * visible root.
 */
async function readableSession(state, caller, admission, sessionId) {
    const view = admission.view ?? (await findView(state, caller, admission.admitted.bound, sessionId));
    if (view && view.ownerPluginId === caller.pluginId) {
        return { view, by: admission.by };
    }
    if (!view?.listed) {
        throw reject(state, caller, new MiniAppAgentError('SESSION_NOT_FOUND', 'Mini App Agent session not found'), { sessionId });
    }
    return { view, by: admittedBy(admission.by, readRule(false)) };
}
export async function listSessions(state, caller) {
    const admitted = authorize(state, caller, allowsRead);
    const by = admittedBy(admitted.allowed, allowsRead);
    let sessions;
    try {
        sessions = await admitted.bound.listSessions();
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'sessions-list' });
    }
    confirmAdmission(state, caller, admitted, by);
    auditRead(state, caller, { operation: 'sessions', count: sessions.length });
    return { sessions };
}
/**
 * A page in no chat learns only that there is none, so it never waits. It is answered as it was
 * before grants had three states, reading "switched on" as "not denied": either grant declared
 * and not denied passes. A refusal names `session.read` while it is undeclared.
 */
function admitUnhosted(state, caller) {
    const access = accessOf(state, caller);
    const rule = access && !access.declared('session.read') && !allowsRunOrRead(access.open)
        ? allowsRead
        : allowsRunOrRead;
    authorize(state, caller, rule, { undecided: 'pass' });
}
export async function getSession(state, caller, input) {
    // Like `models().host`, the host chat comes from the tab Main resolved, never from the page.
    const forHost = input?.sessionId === undefined && caller.source === 'page';
    if (forHost && caller.hostSessionId === undefined) {
        admitUnhosted(state, caller);
        return undefined;
    }
    // The host chat is read like an explicit id: the rule follows its owner.
    const sessionId = forHost ? caller.hostSessionId : input?.sessionId;
    const admission = await admitRead(state, caller, sessionId);
    const { admitted } = admission;
    if (!isId(sessionId)) {
        throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent session needs a sessionId'));
    }
    const { view, by } = await readableSession(state, caller, admission, sessionId);
    // Nothing more of the session is read once what admitted the read is denied.
    confirmAdmission(state, caller, admitted, by);
    let text;
    try {
        text = await admitted.bound.lastAssistantText(sessionId);
    }
    catch (error) {
        throw unavailable(state, caller, error, { stage: 'session-reply', sessionId });
    }
    confirmAdmission(state, caller, admitted, by);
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
    const admission = await admitRead(state, caller, sessionId);
    const onEvent = options?.onEvent;
    if (!target || (sessionId !== undefined && !isId(sessionId)) || typeof onEvent !== 'function') {
        throw reject(state, caller, new MiniAppAgentError('INVALID_ARGUMENTS', 'Mini App Agent observe needs onEvent and either a sessionId or all: true'));
    }
    if (sessionId === undefined) {
        // `all: true` was admitted under `session.read` itself.
        return { admitted: admission.admitted, sessionId, onEvent, by: admission.by };
    }
    const { by } = await readableSession(state, caller, admission, sessionId);
    return { admitted: admission.admitted, sessionId, onEvent, by };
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
    confirmAdmission(state, caller, admitted, admission.by);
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