function toGatewayCaller(caller) {
    return {
        pluginId: caller.pluginId,
        processGeneration: caller.runId,
        source: 'page',
        ...(caller.hostSessionId !== undefined ? { hostSessionId: caller.hostSessionId } : {}),
    };
}
/**
 * Page-path entry: the Electron bridge supplies the trusted tab identity, the gateway enforces
 * policy. A call that needs a grant the user has not chosen yet waits for the choice (the page is
 * open, so the user can be asked); `models`, `agents` and `reply` never wait.
 */
export function createProcessLocalMiniAppAgentApplication(gateway, waits) {
    const waiting = (caller, wait, call) => waits
        ? waits.run({
            pluginId: caller.pluginId,
            processGeneration: caller.runId,
            origin: 'page',
            ...(wait.signal ? { signal: wait.signal } : {}),
            ...(wait.onWaiting ? { onWaiting: wait.onWaiting } : {}),
        }, call)
        : call();
    return {
        run: ({ caller, text, sessionId, agent, model, whenBusy, signal, onEvent, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.run(toGatewayCaller(caller), {
            text,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(agent !== undefined ? { agent } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(whenBusy !== undefined ? { whenBusy } : {}),
        }, { ...(signal ? { signal } : {}), ...(onEvent ? { onEvent } : {}) })),
        models: ({ caller }) => gateway.models(toGatewayCaller(caller)),
        agents: ({ caller }) => gateway.agents(toGatewayCaller(caller)),
        create: ({ caller, agent, signal, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.create(toGatewayCaller(caller), agent === undefined ? undefined : { agent })),
        reply: ({ caller, sessionId, requestId, decision }) => gateway.reply(toGatewayCaller(caller), { sessionId, requestId, decision }),
        answer: ({ caller, sessionId, requestId, answers, model, signal, onEvent, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.answer(toGatewayCaller(caller), { sessionId, requestId, answers, ...(model !== undefined ? { model } : {}) }, { ...(signal ? { signal } : {}), ...(onEvent ? { onEvent } : {}) })),
        open: ({ caller, sessionId, signal, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.open(toGatewayCaller(caller), { sessionId })),
        panelOpened: async ({ sessionId, hostSessionId }) => gateway.panelOpened({ sessionId, hostSessionId }),
        panelClosed: async ({ sessionId, hostSessionId }) => gateway.panelClosed({ sessionId, hostSessionId }),
        observe: ({ caller, target, signal, onEvent, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.observe(toGatewayCaller(caller), target, {
            ...(signal ? { signal } : {}),
            onEvent,
        })),
        sessions: ({ caller, signal, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.sessions(toGatewayCaller(caller))),
        session: ({ caller, sessionId, signal, onWaiting }) => waiting(caller, { signal, onWaiting }, () => gateway.session(toGatewayCaller(caller), sessionId === undefined ? undefined : { sessionId })),
    };
}
//# sourceMappingURL=process-local-miniapp-agent-application.js.map