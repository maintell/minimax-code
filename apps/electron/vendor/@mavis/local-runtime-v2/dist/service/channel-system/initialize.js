import { ChannelFinalReplyObserver } from './delivery/channel-final-reply-observer.js';
import { ChannelTurnLifecycle } from './delivery/channel-turn-lifecycle.js';
function initializeChannelSystem(options) {
    const turnLifecycle = new ChannelTurnLifecycle({ typing: options.product.typing });
    const terminalReplies = new ChannelFinalReplyObserver({
        messages: options.messages,
        sessions: options.sessions,
        delivery: options.product.finalReplies,
        turnLifecycle,
        ...(options.closedTaskFiles ? { closedTaskFiles: options.closedTaskFiles } : {}),
    });
    return {
        turnLifecycle,
        terminalReplies,
        finalReplies: {
            bindHandoff: (handoff) => terminalReplies.bindHandoff(handoff),
            deliverTurnEnd: (context, end) => terminalReplies.deliverTurnEnd(context, end),
            deliverFacts: (context, facts) => terminalReplies.deliverFacts(context, facts),
            resolveRoute: (context) => terminalReplies.resolveRoute(context),
        },
        resolveTurnReplyChannel: (sessionId, turnId) => terminalReplies.resolvePersistedTurnChannel(sessionId, turnId),
    };
}
export function initializeOptionalChannelSystem(enabled, options) {
    return enabled ? initializeChannelSystem(options) : undefined;
}
//# sourceMappingURL=initialize.js.map