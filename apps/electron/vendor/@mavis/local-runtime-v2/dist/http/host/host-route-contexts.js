/**
 * Route context builders extracted from `host.ts` to keep that file under the
 * 2000-line hook ceiling. These build the per-route plumbing objects passed
 * into local service and route adapters.
 *
 * Each builder takes a tiny structural handle over the host class so this
 * file does not import `LocalRuntimeApiHost` directly (which would create a
 * cycle). The host calls every builder with `this`; the structural typing
 * keeps the contract explicit without ballooning the surface area.
 */
import { resolveLocalPermissionService, } from '../../service/permission/index.js';
import { QuestionnaireSyncWaitRegistry } from '../../infra/legacy-db/questionnaire-sync-wait-registry.js';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import { agentHomeDirectories } from '../../application/session/agent-homes.js';
// preview_train read this from the v1 agent templates module, which the Agent
// cutover deletes. `resolveLocalRuntimeLocale` is the surviving byte-identical
// implementation.
import { resolveLocalRuntimeLocale } from '../../infra/config/locale.js';
import { servesDesktopClients } from '../../application/session/runtime-client-capabilities.js';
import { createChannelQuestionnaireStatePort, } from './questionnaire-state-port.js';
import { forgetDeliveredTaskChannelQuestionnaire, hasDeliveredTaskChannelQuestionnaire, } from './interaction/host-questionnaire-delivery.js';
const questionnaireOwnedActionBindings = new WeakMap();
/**
 * One RUNTIME-INTERNAL committed-questionnaire-state hub per host.
 *
 * The public `questionnaire.state` global event carries no skip reason (only
 * the IM adapters read it, and a shared product event may only carry fields a
 * product front end consumes). This hub is where the reason travels instead,
 * in the SAME notification as the state it explains, so an IM surface can never
 * see the state first and the reason later.
 *
 * Per-host for the same reason as the sync-wait table below: questionnaire deps
 * are rebuilt on every call, so the hub has to outlive any single deps object.
 */
const questionnaireStateHubs = new WeakMap();
function questionnaireStateHubFor(host) {
    let handlers = questionnaireStateHubs.get(host);
    if (!handlers) {
        handlers = new Set();
        questionnaireStateHubs.set(host, handlers);
    }
    return handlers;
}
/** Binds the host's committed questionnaire state to the IM answer and update port. */
export function createHostQuestionnaireStatePort(context, resolveTaskChannel) {
    return createChannelQuestionnaireStatePort({
        questionnaireServiceDeps: () => buildQuestionnaireServiceDeps(context),
        subscribeQuestionnaireStates: (handler) => subscribeHostQuestionnaireStates(context, handler),
        resolveTaskChannel,
        wasDeliveredToTaskChannel: hasDeliveredTaskChannelQuestionnaire,
        forgetDeliveredTaskChannel: forgetDeliveredTaskChannelQuestionnaire,
    });
}
/** Subscribe half of the hub; the returned function detaches this handler. */
function subscribeHostQuestionnaireStates(host, handler) {
    const handlers = questionnaireStateHubFor(host);
    handlers.add(handler);
    return () => {
        handlers.delete(handler);
    };
}
/**
 * One AskUser v2 sync-wait table per host. Questionnaire deps (and the
 * service instances built from them) are recreated per call, but the ask_user
 * tool and the reply/dismiss routes must see the same waiters.
 */
const questionnaireSyncWaits = new WeakMap();
function syncWaitsFor(host) {
    let registry = questionnaireSyncWaits.get(host);
    if (!registry) {
        registry = new QuestionnaireSyncWaitRegistry();
        questionnaireSyncWaits.set(host, registry);
    }
    return registry;
}
/** Same per-host sharing for the async countdown releases (dismiss writes, queue gate reads). */
const questionnaireAsyncCountdownReleases = new WeakMap();
function asyncCountdownReleasesFor(host) {
    let releases = questionnaireAsyncCountdownReleases.get(host);
    if (!releases) {
        releases = new Map();
        questionnaireAsyncCountdownReleases.set(host, releases);
    }
    return releases;
}
const questionnaireRequestAdmissionBindings = new WeakMap();
export function createQuestionnaireOwnedActionBinder(host) {
    return (...[ownedActionHandler, onFailure]) => {
        questionnaireOwnedActionBindings.set(host, {
            ownedActionHandler,
            ...(onFailure ? { onFailure } : {}),
        });
    };
}
export function createQuestionnaireRequestAdmissionBinder(host) {
    return (...[requestAdmission]) => {
        questionnaireRequestAdmissionBindings.set(host, requestAdmission);
    };
}
export function createHostRouteContext(host) {
    return {
        get agentName() {
            return host.agentName;
        },
        get nowMs() {
            return host.nowMs;
        },
        configGetter: () => ({ ...host.configGetter() }),
        configUpdater: (body) => host.configUpdater(body),
        get authContextGetter() {
            return host.authContextGetter;
        },
        get routingContextGetter() {
            return host.routingContextGetter;
        },
        get accountHoldReporter() {
            return host.accountHoldReporter;
        },
        get pluginHookPermissionStore() {
            return host.pluginHookPermissionStore;
        },
        get shellFamily() {
            return host.shellFamily;
        },
        isShuttingDown: () => host.isShuttingDown?.() === true,
        get skipWindowsHardSafetyChecks() {
            return host.skipWindowsHardSafetyChecks;
        },
        get messageStore() {
            return host.messageStore;
        },
        get coordinatorRoster() {
            return host.coordinatorRoster;
        },
        get assignmentTools() {
            return host.assignmentTools;
        },
        get permissionRules() {
            return host.permissionRules;
        },
        get permissionApprovalService() {
            return host.permissionApprovalService;
        },
        channelPermissionBridge: undefined,
        get metricsClient() {
            return host.metricsClient;
        },
        get questionnaireStore() {
            return host.questionnaireStore;
        },
        // Goal owner 与问卷探针都在 Host 构造后才绑定，必须按需读取最新值。
        get questionnaireWorkOwner() {
            return host.questionnaireWorkOwner;
        },
        get isQuestionnaireGoalActive() {
            return host.isQuestionnaireGoalActive;
        },
        get hasPendingUserSteeringProbe() {
            return host.hasPendingUserSteeringProbe;
        },
        get isQuestionnaireOriginTurnRunning() {
            return host.isQuestionnaireOriginTurnRunning;
        },
        get hasQueuedUserInputSinceProbe() {
            return host.hasQueuedUserInputSinceProbe;
        },
        get activeTurnChannelProbe() {
            return host.activeTurnChannelProbe;
        },
        get runtimeConversation() {
            return host.runtimeConversation;
        },
        // A coordinator binds it after the Host is built (event-driven spec 5): read at each call.
        get userInputInbox() {
            return host.userInputInbox;
        },
        get agentRuntimePort() {
            return host.agentRuntimePort;
        },
        get agentRoutes() {
            return host.agentRoutes;
        },
        getSessionById: (id) => host.getSessionById(id),
        getRuntimeOwnerKind: () => host.getRuntimeOwnerKind?.() ?? 'runtime',
        emitBusEvent: (type, payload) => host.emitBusEvent(type, payload),
        publishGlobalEvent: (event) => host.publishGlobalEvent(event),
        deliverQuestionnaireAskToChannel(record, deliveryReason) {
            return host.deliverQuestionnaireAskToChannel?.(record, deliveryReason);
        },
    };
}
export function buildPermissionRouteContext(host) {
    return {
        agentName: host.agentName,
        configGetter: host.configGetter,
        nowMs: host.nowMs,
        permissionRules: host.permissionRules,
        permissionService: resolveLocalPermissionService(host),
        agentHomeDirectories: (agentName) => host.coordinatorRoster
            ? agentHomeDirectories(host.coordinatorRoster, host.configGetter().dataDir, agentName)
            : [],
        approvalService: host.permissionApprovalService,
        publishGlobalEvent: (event) => host.publishGlobalEvent(event),
        channelPermissionOutbound: host.channelPermissionBridge,
        metricsClient: host.metricsClient,
    };
}
export function buildQuestionnaireServiceDeps(host) {
    const deps = {
        userInputInbox: () => host.userInputInbox,
        store: host.questionnaireStore,
        nowMs: host.nowMs,
        primaryAgentName: host.agentName,
        configGetter: host.configGetter,
        getSessionById: (sessionId) => host.getSessionById(sessionId),
        ...(host.runtimeConversation ? { conversation: host.runtimeConversation } : {}),
        emitBusEvent: (type, payload) => host.emitBusEvent(type, payload),
        publishGlobalEvent: (event) => host.publishGlobalEvent(event),
        resolveLocale: () => resolveLocalRuntimeLocale(),
        isGoalActive: (sessionId) => host.isQuestionnaireGoalActive?.(sessionId) ?? Promise.resolve(false),
        isCoordinatorAgent: async (agentName, sessionId) => {
            if (!isCoordinatorAgent(host.coordinatorRoster?.coordinationOf(agentName)))
                return false;
            if (!sessionId)
                return true;
            if (host.assignmentTools?.isBunnyTask?.(sessionId) === true)
                return false;
            if ((await host.assignmentTools?.confirmBunnyTask?.(sessionId)) === true)
                return false;
            const session = await host.getSessionById(sessionId);
            if (session &&
                (session.archived ||
                    session.sessionType !== 'root' ||
                    (session.sessionKind !== undefined && session.sessionKind !== 'conversation'))) {
                return false;
            }
            return true;
        },
        hasPendingUserSteering: (sessionId) => host.hasPendingUserSteeringProbe?.(sessionId) ?? false,
        hasQueuedUserInputSince: async (sessionId, sinceMs) => (await host.hasQueuedUserInputSinceProbe?.(sessionId, sinceMs)) ?? false,
        // AskUser v2 is a Desktop protocol: the Electron-owned runtime and the SSH
        // app-server (served to Desktop) create sync/async questionnaires. CLI/TUI-owned
        // runtimes keep the legacy turn-ending lifecycle. An IM-originated Turn inside the
        // Desktop runtime asks a v2 questionnaire like any other Turn.
        ...(servesDesktopClients(host.getRuntimeOwnerKind?.()) ? { responseModeEnabled: true } : {}),
        syncWaits: syncWaitsFor(host),
        asyncCountdownReleases: asyncCountdownReleasesFor(host),
        // Runtime-internal committed-state channel (see the hub above): the public
        // questionnaire.state event stays free of the skip reason.
        emitQuestionnaireState: (input) => {
            for (const handler of [...questionnaireStateHubFor(host)])
                handler(input);
        },
        subscribeQuestionnaireState: (handler) => subscribeHostQuestionnaireStates(host, handler),
        // Drives the queue drain after a questionnaire dismiss so messages the
        // user enqueued while the ask_user card was pending get promoted instead
        // of stalling in SQLite. Dismiss injects no synthetic turn by design
        // ("close is silent"), so nothing else kicks the queue. v1 fanned this out
        // through `host.notifySessionTurnFinished`, which died with the v1 Session
        // routes — kick the surviving owner's ingress directly, the same port the
        // local-runtime-v2 Goal kickoff host uses. Left undefined for headless callers
        // with no conversation wired.
        ...(host.runtimeConversation
            ? {
                notifySessionTurnFinished: (sessionId) => {
                    if (!host.runtimeConversation)
                        return;
                    settleInBackground(host.runtimeConversation.ingress.dispatchQueue(sessionId));
                },
            }
            : {}),
        ...(host.deliverQuestionnaireAskToChannel
            ? {
                onQuestionnaireAsk: (record, deliveryReason) => host.deliverQuestionnaireAskToChannel(record, deliveryReason),
            }
            : {}),
    };
    // The Goal owner binds after TUI facades captured these deps, so read it live.
    Object.defineProperties(deps, {
        // Peripheral facades are created before the Turn owner binds this probe.
        isOriginTurnRunning: {
            enumerable: true,
            get: () => host.isQuestionnaireOriginTurnRunning,
        },
        // Bound after the Turn and Channel owners exist, so read it per call.
        activeTurnChannelProbe: {
            enumerable: true,
            get: () => host.activeTurnChannelProbe,
        },
        workOwner: { enumerable: true, get: () => host.questionnaireWorkOwner },
        autoReplyScheduler: {
            enumerable: true,
            get: () => host.questionnaireWorkOwner?.autoReplies,
        },
    });
    Object.defineProperty(deps, 'requestAdmission', {
        enumerable: true,
        get: () => questionnaireRequestAdmissionBindings.get(host),
    });
    // Long-lived facades (Electron/TUI/CLI/app-server peripheral questionnaires)
    // are assembled before Plan registers its owner. Resolve both the handler and
    // its recovery hook at use time so a live reply reaches the owning workflow
    // instead of waiting for startup reconciliation.
    Object.defineProperties(deps, {
        ownedActionHandler: {
            enumerable: true,
            get: () => questionnaireOwnedActionBindings.get(host)?.ownedActionHandler,
        },
        onOwnedActionFailure: {
            enumerable: true,
            get: () => questionnaireOwnedActionBindings.get(host)?.onFailure,
        },
    });
    return deps;
}
//# sourceMappingURL=host-route-contexts.js.map