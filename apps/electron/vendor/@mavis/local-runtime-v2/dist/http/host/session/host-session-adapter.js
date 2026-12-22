import { buildMavisSessionAdapter, createRemoteSessionReader, toAgentMessages, } from '../../../service/session-system/index.js';
import { managedBackendRoutingHeaders } from '../../../infra/config/routing-headers.js';
import { preForkConclusions, preForkOpenTaskReader, preForkSendRecorder, preForkTaskReader, } from '../../../service/bunny-shadow/index.js';
/** 每个 Host 一个远端会话读取器：路由表要跨 Turn 保留。 */
const remoteSessionReaders = new WeakMap();
function hostRemoteSessions(host) {
    let reader = remoteSessionReaders.get(host);
    if (!reader) {
        reader = createRemoteSessionReader({
            login: {
                authContextGetter: host.authContextGetter ?? (() => undefined),
                authContextInvalidator: host.authContextInvalidator,
                // The v2 wrapper reads MAVIS_BUILD_ENV; the agent-tools helper sends no lane without it.
                routingHeadersGetter: () => managedBackendRoutingHeaders(host.routingContextGetter?.()),
                fetchImpl: host.fetchImpl,
            },
            ...(host.remoteSessionHost ? { host: host.remoteSessionHost } : {}),
            ...(host.peerRuntimeHost ? { peerRuntimeHost: host.peerRuntimeHost } : {}),
        });
        remoteSessionReaders.set(host, reader);
    }
    return reader;
}
/** Session 工具的消息和生命周期均进入同一 Conversation owner。 */
export function buildHostMavisSessionAdapter(host, conversation, serializers) {
    // Only a shadow host (BUNNY_SHADOW_RUN_DIR) has these: a send to a pre-fork task is only
    // recorded, a conclusion is accepted, reads answer from the task row, other writes are refused.
    const isPreForkTask = preForkTaskReader();
    const isOpenPreForkTask = preForkOpenTaskReader();
    const recordPreForkSend = preForkSendRecorder();
    const conclusions = preForkConclusions();
    return buildMavisSessionAdapter({
        ...(isPreForkTask ? { isPreForkTask } : {}),
        ...(isOpenPreForkTask ? { isOpenPreForkTask } : {}),
        ...(recordPreForkSend ? { recordPreForkSend } : {}),
        ...(conclusions
            ? {
                recordPreForkConclusion: (sessionId) => conclusions.record(sessionId, Date.now()),
            }
            : {}),
        remoteSessions: hostRemoteSessions(host),
        ...(host.metricsClient ? { metrics: host.metricsClient } : {}),
        conversation,
        assignmentTools: host.assignmentTools,
        coordinationOf: (agentName) => host.coordinatorRoster?.coordinationOf(agentName),
        queuedPeerDelivery: () => host.queuedPeerDelivery,
        subSessionRoundAttribution: () => host.subSessionRoundAttribution,
        turnOwnedByOtherRuntime: async (sessionId) => (await host.isTurnOwnedByOtherRuntime?.(sessionId)) === true,
        listAllSessions: (agentName, options) => host.listAllSessions(agentName, options),
        getSessionById: (sessionId) => host.getSessionById(sessionId),
        ...serializers,
        updateSession: (sessionId, fields) => conversation.lifecycle.updateSession(sessionId, fields),
        listDisplayMessages: async (sessionId, options) => {
            const page = await conversation.query.listMessages(sessionId, options);
            return {
                messages: toAgentMessages(page.messages),
                hasMore: page.hasMore,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            };
        },
    });
}
//# sourceMappingURL=host-session-adapter.js.map