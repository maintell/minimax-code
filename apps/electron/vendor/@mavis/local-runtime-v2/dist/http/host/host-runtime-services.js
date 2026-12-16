/**
 * Owner-scoped Runtime services assembled by `host.ts`, extracted so that file
 * stays inside the layout line budget.
 *
 * Every handle below is read off the host's public surface only, so
 * `LocalRuntimeApiHost` keeps its private fields private and passes `this`.
 * The one exception is `resolveHostImmediateTaskAdmission`, which is a pure
 * function over the two values it needs.
 */
import { LocalPermissionApprovalService, readLocalPermissionMode, } from '../../service/permission/index.js';
import { isCliRestrictedRuntime } from '../../service/session-handoff/index.js';
import { initializeWebFetchRouter } from '../../service/web-fetch/index.js';
import { deliverQuestionnaireAskToChannel } from './interaction/host-questionnaire-delivery.js';
/**
 * One router per Runtime: its backoff, breaker, learned intranet hosts and
 * daily counts must outlive a Turn.
 */
export function buildHostWebFetchRouter(host) {
    const metricsClient = host.metricsClient;
    return initializeWebFetchRouter({
        dataDir: () => host.configGetter().dataDir,
        ...(metricsClient
            ? {
                histogram: (name, value, labels) => metricsClient.histogram(name, value, labels),
            }
            : {}),
        ...(host.fetchImpl ? { fetchImpl: host.fetchImpl } : {}),
        ...(host.authContextGetter ? { authContextGetter: host.authContextGetter } : {}),
        ...(host.authContextInvalidator ? { authContextInvalidator: host.authContextInvalidator } : {}),
        ...(host.routingContextGetter ? { routingContextGetter: host.routingContextGetter } : {}),
        ...(host.accountHoldReporter ? { accountHoldReporter: host.accountHoldReporter } : {}),
        ...(host.metrics ? { metrics: host.metrics } : {}),
        ...(host.matrixLogger ? { matrixLogger: host.matrixLogger } : {}),
    });
}
/** Owns the local permission ask lifecycle for this Runtime. */
export function createHostPermissionApprovalService(host) {
    return new LocalPermissionApprovalService({
        agentName: host.agentName,
        nowMs: host.nowMs,
        permissionRules: host.permissionRules,
        publishGlobalEvent: (event) => host.publishGlobalEvent(event),
        channelPermissionOutbound: {
            onPermissionAsk: async (event) => host
                .requireChannelPort('permission ask fan-out')
                .permissionOutbound.onPermissionAsk(await withBunnyOrigin(host, event)),
            onPermissionResolved: (requestId) => host.requireChannelPort('permission cleanup').permissionOutbound.onPermissionResolved?.(requestId),
        },
        metricsClient: host.metricsClient,
        permissionModeGetter: () => readLocalPermissionMode(host.configGetter().permissionMode),
        userInputInbox: () => host.userInputInbox,
    });
}
/**
 * Fills in the trusted IM address for an ask that carries no inbound origin.
 *
 * A task Bunny dispatched from an IM chat, and Bunny's own main conversation in a
 * system-woken Turn, both run desktop Turns: their permission asks have no origin, so
 * the bridge would drop them as `no_origin` and the work would wait for an approval
 * the user never sees. The resolver only ever names the chat the work came from; the
 * outbound gate still verifies a coordinator chat's creator before anything renders,
 * and the reply still settles the asking Session's own request — Bunny never approves
 * on the user's behalf. A lookup failure leaves the ask exactly as it was.
 */
async function withBunnyOrigin(host, event) {
    const resolve = host.bunnyPermissionAskOrigin;
    if (event.origin || !resolve)
        return event;
    let route;
    try {
        route = await resolve({ sessionId: event.sessionId, turnId: event.turnId });
    }
    catch {
        // An unreadable address proves nothing: the ask keeps its desktop-only path.
        return event;
    }
    if (!route)
        return event;
    return {
        ...event,
        origin: route.origin,
        ...(route.routeOwnerSessionId ? { routeOwnerSessionId: route.routeOwnerSessionId } : {}),
        ...(route.taskTitle ? { taskTitle: route.taskTitle } : {}),
    };
}
/** Immediate task admission follows the owner kind and the host capability profile. */
export function resolveHostImmediateTaskAdmission(lockOwner, capabilities) {
    const { ownerKind } = lockOwner;
    return ((ownerKind === 'electron' && capabilities.electronHost === true) ||
        isCliRestrictedRuntime(ownerKind, capabilities.cliEmbedded) ||
        (ownerKind === 'app-server' && capabilities.cliEmbedded === true));
}
/** Delivers a questionnaire ask to the IM channel it originated from. */
export function deliverHostQuestionnaireAskToChannel(host, record, deliveryReason) {
    return deliverQuestionnaireAskToChannel({
        sendQuestionnaireMessage: (input) => host.requireChannelPort('questionnaire ask delivery').sendQuestionnaireMessage(input),
        restoreQuestionnaireAnswerEntry: (input) => host
            .requireChannelPort('questionnaire answer entry recovery')
            .restoreQuestionnaireAnswerEntry(input),
        emitBusEvent: (type, payload) => host.emitBusEvent(type, payload),
        ...(host.metrics ? { metrics: host.metrics } : {}),
        // Read at delivery time: the Bunny composition binds it after the host exists.
        resolveTaskChannel: async (sessionId, runId) => host.questionnaireTaskChannel?.(sessionId, runId),
    }, record, deliveryReason);
}
//# sourceMappingURL=host-runtime-services.js.map