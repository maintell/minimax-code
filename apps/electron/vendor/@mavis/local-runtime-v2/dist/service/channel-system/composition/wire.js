/**
 * v2 channel-subsystem composition (single production owner).
 *
 * Per-platform stores and adapters preserve their existing routing and family
 * reconciliation rules. The V2 composition owns startup admission and draining;
 * the v1 shell borrows its facade and never constructs a second transport set.
 */
import { QQConnection } from '../transport/qq/qq-connection.js';
import { FeishuPairingConnection } from '../transport/feishu/pairing/feishu-pairing.js';
import { LocalChannelBridgeInfra } from '../ingress/channel-bridge-infra.js';
import { LocalChannelRunner } from '../ingress/runner.js';
import { isCoordinatorAgentName } from '../ingress/coordinator-inbound.js';
import { LocalChannelOwnerStore } from '../binding/storage/owner-store.js';
import { LocalAccessControlStore, bindAccessControlAuditLogger, } from '../access-control/access-control-store.js';
import { LocalChannelQuestionnaireBridge, projectQuestionnaireStateToAdapters, } from '../interaction/questionnaire-bridge.js';
import { ImQuestionnaireAnswerEntryRegistry } from '../interaction/questionnaire-answer-entry.js';
import { LocalChannelPermissionBridge, } from '../interaction/permission-bridge.js';
import { createFeishuCardActionHandler } from '../interaction/feishu-card-action.js';
import { PrimaryAgentFamilyReconciler } from '../migration/primary-family/primary-agent-family-reconciler.js';
import { PrimaryAgentRootReconciler, } from '../migration/primary-family/primary-agent-root-reconciler.js';
import { createChannelApis, agentNameFromClientName, markHandled, } from './channel-apis.js';
import { detach, settleQuietly } from '../settle.js';
import { runChannelStartupSteps } from './restore.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
/**
 * Idempotent startup entrypoint + readiness promise. Concurrent and repeat
 * calls share the first execution; a disabled capability policy settles
 * readiness without reading, migrating or restoring any Channel state.
 */
function buildChannelStartup(scope) {
    let stopped = false;
    let startup;
    let settleReady;
    const channelRestoreReady = new Promise((resolve, reject) => {
        settleReady = (error) => (error === undefined ? resolve() : reject(error));
    });
    markHandled(channelRestoreReady);
    const startChannelSubsystem = () => {
        if (stopped)
            return Promise.resolve();
        startup ??= (async () => {
            try {
                if (scope.input.channelCapabilityPolicy === 'disabled') {
                    logger.info({ agentName: scope.input.agentName, stage: 'channel_startup' }, 'Channel subsystem startup skipped: capability disabled');
                    settleReady();
                    return;
                }
                // Subscribe before the restore pass: cold-start recovery replays
                // pending asks, and a state that commits during it must reach the
                // adapters instead of racing an unsubscribed window.
                scope.startQuestionnaireStateSync();
                await runChannelStartupSteps({ ...scope, isStopped: () => stopped });
                settleReady();
            }
            catch (err) {
                settleReady(err);
                throw err;
            }
        })();
        return startup;
    };
    const stopChannelStartup = async () => {
        stopped = true;
        scope.setSuppressPrimaryFamilyTransportStart(true);
        // Released first: a state event must not reach adapters that are about to
        // be swept, and the subscription outlives nothing.
        scope.stopQuestionnaireStateSync();
        scope.qqConnection?.shutdown();
        // Already admitted migrations/restore must finish before the adapter sweep
        // and before the runtime closes their stores. No later startup step enters.
        if (startup) {
            try {
                await startup;
            }
            catch {
                // The startup caller owns its error; teardown must still sweep adapters.
            }
        }
        else
            settleReady();
    };
    return { startChannelSubsystem, stopChannelStartup, channelRestoreReady };
}
/** Resolve the per-channel owner store, honouring an optional test override. */
function resolveChannelOwnerStore(dataDir, nowMs, override) {
    return override ?? new LocalChannelOwnerStore(dataDir, nowMs);
}
/**
 * Resolve the per-channel Access Control store, honouring an optional
 * test override. Sits next to {@link resolveChannelOwnerStore} so the
 * wire layer + tests can stub either store independently. Returns
 * `undefined` when neither `override` nor a default is desired (e.g.
 * the AC feature is opt-out for legacy hosts that still depend on the
 * owner-gate-only behaviour).
 */
function resolveChannelAccessControlStore(dataDir, nowMs, override, auditLogger) {
    return (override ??
        new LocalAccessControlStore(dataDir, nowMs, auditLogger ? { logger: auditLogger } : {}));
}
const ACCESS_CONTROL_GUIDE_URL = 'https://vrfi1sk8a0.feishu.cn/docx/Hpx4dmOawomEI9xWqFkcm1kynae';
const ACCESS_CONTROL_DENY_REPLY_ZH = [
    '无权限，无法与该 Agent 对话。请联系 owner 开通权限。',
    `配置指南：${ACCESS_CONTROL_GUIDE_URL}`,
].join('\n');
const ACCESS_CONTROL_DENY_REPLY_EN = [
    "You don't have permission to chat with this Agent. Please contact the owner to grant access.",
    `Configuration guide: ${ACCESS_CONTROL_GUIDE_URL}`,
].join('\n');
function resolveAccessControlDenyLocale() {
    const locale = (process.env.MAVIS_ELECTRON_LOCALE ?? process.env.NEXT_PUBLIC_LOCALE)
        ?.trim()
        .toLowerCase();
    return /^en(?:[-_]|$)/u.test(locale ?? '') ? 'en' : 'zh';
}
/**
 * Migration doc §接入点 7: build a short, non-leaky deny notice for
 * the sender. Never surfaces allowlist contents, the recorded owner,
 * or internal reason codes — the caller (the bridge) appends the
 * `access-control:<reason>` code to its `accessDeniedReason` for ops
 * dashboards, but the user-facing reply uses generic copy so an
 * attacker cannot probe the policy by sending crafted messages.
 */
function formatAccessControlDenyReply(reason, isP2p) {
    const base = resolveAccessControlDenyLocale() === 'en'
        ? ACCESS_CONTROL_DENY_REPLY_EN
        : ACCESS_CONTROL_DENY_REPLY_ZH;
    // Reason is logged for ops but never inlined into the user-facing
    // text — keeping the surface generic means the operator can rename
    // a reason later without migrating user-visible copy.
    void reason;
    void isP2p;
    return base;
}
/**
 * Construct the per-platform `LocalChannelBridgeInfra` wired to the host's
 * session/queue/agent-routes and the resolved owner store. The default
 * owner-gate policy is `p => p !== 'wechat'` — see plan D2; Phase 5 may
 * introduce a group allowlist.
 */
function createChannelBridgeInfra(input) {
    if (input.override)
        return input.override;
    return new LocalChannelBridgeInfra({
        dataDir: input.dataDir,
        defaultAgentName: input.defaultAgentName,
        nowMs: input.nowMs,
        resolveDefaultWorkspaceDir: input.resolveDefaultWorkspaceDir,
        getSessionById: input.getSessionById,
        listSessions: input.listSessions,
        createSession: input.createSession,
        enqueueMessage: input.enqueueMessage,
        abortSession: input.abortSession,
        ownerStore: input.ownerStore,
        requiresOwnerGate: (p) => p !== 'qq' && (input.requiresOwnerGate?.(p) ?? p !== 'wechat'),
        ...optionalSessionInfraOptions(input),
        ...optionalRuntimeInfraOptions(input),
    });
}
function optionalSessionInfraOptions(input) {
    return {
        ...(input.resolveAgentReadScope ? { resolveAgentReadScope: input.resolveAgentReadScope } : {}),
        ...(input.resolveAgentWriteTarget
            ? { resolveAgentWriteTarget: input.resolveAgentWriteTarget }
            : {}),
        ...(input.revealMigratedSession ? { revealMigratedSession: input.revealMigratedSession } : {}),
        ...(input.createRootSession ? { createRootSession: input.createRootSession } : {}),
        ...(input.resolveCoordinatorMainSession
            ? { resolveCoordinatorMainSession: input.resolveCoordinatorMainSession }
            : {}),
        ...(input.rootlessV2 ? { rootlessV2: input.rootlessV2 } : {}),
        ...(input.imConversationModel ? { imConversationModel: true } : {}),
    };
}
/** Optional runtime/observability wiring, spread only when supplied. */
function optionalRuntimeInfraOptions(input) {
    return {
        ...(input.emitBusEvent ? { emitBusEvent: input.emitBusEvent } : {}),
        ...(input.metrics ? { metrics: input.metrics } : {}),
        ...(input.requestCompaction ? { requestCompaction: input.requestCompaction } : {}),
        ...(input.accessControlStore ? { accessControlStore: input.accessControlStore } : {}),
    };
}
/** Root reconciler exists only for rooted hosts with the family + session ports. */
function buildPrimaryRootReconciler(input, primaryFamilyReconciler) {
    return !input.rootlessV2 &&
        primaryFamilyReconciler &&
        input.resolveAgentReadScope &&
        input.primaryFamilyRootSessions
        ? new PrimaryAgentRootReconciler({
            resolveAgentReadScope: input.resolveAgentReadScope,
            sessions: input.primaryFamilyRootSessions,
        })
        : undefined;
}
/**
 * MR-D2: platform-agnostic permission bridge. Shares the same binding store +
 * adapter registry as the questionnaire bridge so a single bound IM
 * conversation can carry both ask_user cards and permission cards. The host
 * wires it into `LocalPermissionRouteContext.channelPermissionOutbound` so
 * the approval service fans the ask out fire-and-forget (the bridge owns its
 * own try/catch). The V2 IM Connection store (present only when rootlessV2 +
 * imConversationModel are on) is handed over as the route port because
 * sessions created by a V2 Binding have no legacy binding row to prove the
 * origin chat is bound.
 */
function buildChannelPermissionBridge(input, channelBridgeInfra) {
    const imRoutes = channelBridgeInfra.imConnectionStore;
    return new LocalChannelPermissionBridge({
        bindingStore: channelBridgeInfra.bindingStore,
        adapterRegistry: channelBridgeInfra.adapterRegistry,
        canDeliverToChannel: (ctx, sessionId) => channelBridgeInfra.canDeliverToChannel(ctx, sessionId),
        authorizeAction: (authInput) => channelBridgeInfra.authorizeInteractiveAction(authInput),
        nowMs: input.nowMs,
        ...(imRoutes ? { imRoutes } : {}),
        ...(input.resolveChannelTurnOrigin ? { resolveOrigin: input.resolveChannelTurnOrigin } : {}),
        ...(input.metricsReporter ? { metrics: input.metricsReporter } : {}),
    });
}
/**
 * Card-action seam construction. Same host seam MR-1 wired for the runner's
 * Telegram inbound path: Feishu card clicks arrive on the card-action HTTP
 * endpoint (not dispatchInbound), so the permission branch settles them
 * through the applier directly.
 */
function buildFeishuCardActionSeam(scope) {
    const { input, channelBridgeInfra, feishuPlatformAdapter, submitQuestionnaireReply } = scope;
    const applyPermissionReply = input.applyPermissionReply;
    return createFeishuCardActionHandler({
        agentName: input.agentName,
        feishuPlatformAdapter,
        authorizeCardAction: (ctx, sessionId) => channelBridgeInfra.authorizeInteractiveAction({
            ctx,
            ...(sessionId ? { targetSessionId: sessionId } : {}),
        }),
        feishuPendingQuestionnaires: scope.feishuPendingQuestionnaires,
        feishuPendingPermissions: scope.feishuPendingPermissions,
        questionnaireBridge: scope.questionnaireBridge,
        answerEntries: scope.answerEntries,
        ...(input.questionnaireStatePort
            ? { questionnaireStatePort: input.questionnaireStatePort }
            : {}),
        ...(submitQuestionnaireReply ? { submitQuestionnaireReply } : {}),
        ...(applyPermissionReply ? { applyPermissionReply } : {}),
        getAdapter: (clientName) => channelBridgeInfra.adapterRegistry.get('feishu', clientName ?? feishuPlatformAdapter.clientName),
        ...(input.metricsReporter ? { metrics: input.metricsReporter } : {}),
    });
}
/** Assemble the CreateChannelApisInput; optional test seams spread only when set. */
function buildChannelApisInput(scope) {
    const { input, channelRunner } = scope;
    return {
        dataDir: input.dataDir,
        nowMs: input.nowMs,
        runner: channelRunner,
        agentName: input.agentName,
        answerEntries: scope.answerEntries,
        ...(input.questionnaireStatePort
            ? { questionnaireStatePort: input.questionnaireStatePort }
            : {}),
        ownerStore: scope.channelOwnerStore,
        accessControlStore: scope.channelAccessControlStore,
        taskExtraReminderFor: (clientId) => scope.channelBridgeInfra.bindingStore.getExplicitTaskExtraReminder(clientId),
        makeId: input.makeId,
        adapterRegistry: scope.channelBridgeInfra.adapterRegistry,
        preflightInbound: (preflightInput) => channelRunner.preflightInbound(preflightInput),
        fetchImpl: input.fetchImpl,
        cardActionHandlerProvider: scope.cardActionHandlerProvider,
        stores: {
            feishu: input.feishuChannelStoreOverride,
            telegram: input.telegramChannelStoreOverride,
            wechat: input.wechatChannelStoreOverride,
        },
        ...(input.telegramTokenVerifyFetcher
            ? { telegramTokenVerifyFetcher: input.telegramTokenVerifyFetcher }
            : {}),
        ...(input.wechatOnboardFetcher ? { wechatOnboardFetcher: input.wechatOnboardFetcher } : {}),
        ...(input.feishuWsEnabled === false ? { feishuWsEnabled: false } : {}),
        restoreInboundLoops: input.restoreInboundLoops,
        // The wire's startup orchestration owns the single restore pass for every
        // caller of `wireChannelSubsystem`, deferred or not.
        deferChannelStartup: true,
        ...(input.resolveAgentReadScope ? { resolveAgentReadScope: input.resolveAgentReadScope } : {}),
        ...(input.wechatRuntimeSdkOverride ? { wechatRuntimeSdk: input.wechatRuntimeSdkOverride } : {}),
    };
}
/**
 * Plan §5: converge the primary Agent family onto ONE enabled channel owner
 * per platform. Only wired when the host injected an Agent resolver — the
 * family must come from the resolver, never from a hardcoded name list here.
 */
function buildPrimaryFamilyReconciler(scope) {
    const { input, channelApis, channelBridgeInfra, channelRunner } = scope;
    if (!input.resolveAgentReadScope)
        return undefined;
    return new PrimaryAgentFamilyReconciler({
        resolveAgentReadScope: input.resolveAgentReadScope,
        stores: {
            feishu: channelApis.feishuStore,
            telegram: channelApis.telegramStore,
            wechat: channelApis.wechatStore,
        },
        bindingStore: channelBridgeInfra.bindingStore,
        ownerStore: scope.channelOwnerStore,
        accessControlStore: scope.channelAccessControlStore,
        dataDir: input.dataDir,
        nowMs: input.nowMs,
        defaultAgentName: input.agentName,
        teardownTransport: (platform, agentName) => channelApis.teardownPlatformTransport(platform, agentName),
        unregisterTransport: (platform, clientId) => {
            channelRunner.clients.unregister(clientId);
            channelBridgeInfra.adapterRegistry.unregister(platform, clientId);
        },
        startTransport: (platform, agentName) => scope.isTransportStartSuppressed()
            ? undefined
            : channelApis.startPlatformTransport(platform, agentName),
    });
}
/**
 * Migration doc §接入点 7: deliver a one-line "no permission" notice back to
 * the sender when Access Control denies an inbound. P2p always; group only
 * when the inbound explicitly @-mentioned the bot (avoids bot spam in
 * unrelated group traffic). Delivery always uses the exact platform SDK edge
 * registered for this binding.
 */
function buildAccessControlDenyReply(channelRunner) {
    return async ({ ctx, reason }) => {
        const isP2p = !ctx.chatType || /^(p2p|private|dm)$/iu.test(ctx.chatType);
        if (!isP2p && ctx.hasMention !== true)
            return 'suppressed';
        let client;
        try {
            client = channelRunner.clients.get(ctx);
        }
        catch {
            return 'unavailable';
        }
        const text = formatAccessControlDenyReply(reason, isP2p);
        await client.sendText({ ctx, text });
        return 'sent';
    };
}
/** Non-accepted questionnaire outcomes get one metadata-only warn line. */
function wrapSubmitQuestionnaireReply(rawSubmitQuestionnaireReply) {
    if (!rawSubmitQuestionnaireReply)
        return undefined;
    return async (replyInput) => {
        const outcome = await rawSubmitQuestionnaireReply(replyInput);
        if (outcome && outcome.status !== 'accepted') {
            // Log routing and settlement metadata only; never include the user's
            // reply or answers.
            logger.warn({
                requestId: replyInput.requestId,
                agentName: replyInput.agentName,
                status: outcome.status,
                ...(outcome.code ? { code: outcome.code } : {}),
            }, 'Questionnaire reply returned non-accepted outcome');
        }
        return outcome;
    };
}
function coordinatorMainSessionOption(input) {
    return input.resolveCoordinatorMainSession
        ? { resolveCoordinatorMainSession: input.resolveCoordinatorMainSession }
        : {};
}
function buildWireBridgeInfra(input, channelOwnerStore, channelAccessControlStore) {
    return createChannelBridgeInfra({
        dataDir: input.dataDir,
        defaultAgentName: input.agentName,
        ...(input.resolveAgentReadScope ? { resolveAgentReadScope: input.resolveAgentReadScope } : {}),
        ...(input.resolveAgentWriteTarget
            ? { resolveAgentWriteTarget: input.resolveAgentWriteTarget }
            : {}),
        nowMs: input.nowMs,
        resolveDefaultWorkspaceDir: input.resolveDefaultWorkspaceDir,
        getSessionById: input.getSessionById,
        listSessions: input.listSessions,
        createSession: input.createSession,
        ...(input.revealMigratedSession ? { revealMigratedSession: input.revealMigratedSession } : {}),
        createRootSession: input.createRootSession,
        ...coordinatorMainSessionOption(input),
        ...(input.rootlessV2 ? { rootlessV2: input.rootlessV2 } : {}),
        ...(input.imConversationModel ? { imConversationModel: true } : {}),
        enqueueMessage: input.enqueueMessage,
        abortSession: input.abortSession,
        emitBusEvent: input.emitBusEvent,
        ...(input.metricsReporter ? { metrics: input.metricsReporter } : {}),
        ...(input.requestCompaction ? { requestCompaction: input.requestCompaction } : {}),
        ownerStore: channelOwnerStore,
        requiresOwnerGate: (p) => p !== 'qq' && (input.requiresOwnerGate?.(p) ?? p !== 'wechat'),
        accessControlStore: channelAccessControlStore,
        ...(input.bridgeInfraOverride ? { override: input.bridgeInfraOverride } : {}),
    });
}
/**
 * v2 runner construction. Conversation-first: the retired v1 legacy-dispatch
 * options (getSessionById / queueStore / runQueuedTurn / kickChannelDrain) do
 * not exist any more, so the runner is constructed directly; `runnerOverride`
 * stays supported for composition tests. Inbound permission interception and
 * the questionnaire reply hop mirror the v1 wiring verbatim.
 */
function buildChannelRunner(scope) {
    const { input, channelBridgeInfra, channelPermissionBridge } = scope;
    const applyPermissionReply = input.applyPermissionReply;
    if (input.runnerOverride)
        return input.runnerOverride;
    return new LocalChannelRunner({
        infra: channelBridgeInfra,
        repliesThroughSendToUser: async (sessionId) => {
            const session = (await input.getSessionById(sessionId));
            return isCoordinatorAgentName(session?.agentName);
        },
        dataDir: input.dataDir,
        nowMs: input.nowMs,
        makeId: input.makeId,
        conversation: input.conversation,
        // Inbound permission interception (Phase 1): resolve the raw platform
        // callback against the bridge's pending map, then settle the pending
        // request through the host's `applyPermissionReply` seam. Only wired
        // when the host provides the applier — otherwise the runner never
        // consults the bridge and callbacks keep the pre-MR fallthrough.
        ...(applyPermissionReply
            ? {
                tryPermissionReply: (ctx, raw) => channelPermissionBridge.tryPermissionReply(ctx, raw),
                permissionReplyHandler: async ({ requestId, behavior, }) => {
                    await applyPermissionReply({ requestId, behavior });
                },
            }
            : {}),
        questionnaireReplyHandler: async ({ ctx, reply }) => {
            if (input.getQuestionnaireSessionId) {
                const sessionId = await input.getQuestionnaireSessionId(reply.requestId);
                if (!sessionId || !(await channelBridgeInfra.canDeliverToChannel(ctx, sessionId))) {
                    return { status: 'terminal', code: 'CHANNEL_QUESTIONNAIRE_TARGET_REVOKED' };
                }
            }
            // Mirror the Feishu card-action handler: bridge.submit lets the bridge
            // run its own bookkeeping (`submittedAt` defaulting), then we drive the
            // host's reply route so the suspended agent turn actually resumes.
            // Without the second hop the user's answer is accepted server-side but
            // the bot stays silent.
            await scope.questionnaireBridge.submit({ ctx, reply });
            if (scope.submitQuestionnaireReply) {
                // Answer as the question's own Agent, as the Feishu card path does: the adapter only
                // matched a question it sent to this chat, and the gate above checked its Session.
                const owner = await input.getQuestionnaireAgentName?.(reply.requestId);
                const resolved = await scope.submitQuestionnaireReply({
                    agentName: owner ?? agentNameFromClientName(ctx.platform, ctx.clientName, input.agentName),
                    requestId: reply.requestId,
                    reply,
                });
                return resolved ?? { status: 'accepted' };
            }
            return { status: 'accepted' };
        },
        ...(input.metricsReporter ? { metrics: input.metricsReporter } : {}),
    });
}
/**
 * Desktop AKSK pairing owner: verified credentials plus a one-time pairing
 * code sent to the bot in a direct message, so a manual bind still lands on a
 * proven owner. The temporary long connection lives only until that code
 * arrives.
 */
function buildFeishuPairingConnection(connections, feishu, input) {
    if (!connections || input.channelCapabilityPolicy === 'disabled')
        return undefined;
    return new FeishuPairingConnection({
        connections,
        feishu,
        nowMs: input.nowMs,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
}
/**
 * The pairing socket outlives no startup step: stop it first so no late
 * pairing code can bind a transport while the subsystem is draining.
 */
function withFeishuPairingShutdown(stopSteps, pairing) {
    return async () => {
        pairing?.shutdown();
        await stopSteps();
    };
}
export function wireChannelSubsystem(input) {
    const channelOwnerStore = resolveChannelOwnerStore(input.dataDir, input.nowMs, input.ownerStoreOverride);
    const channelAccessControlStore = resolveChannelAccessControlStore(input.dataDir, input.nowMs, input.accessControlStoreOverride, bindAccessControlAuditLogger(logger));
    const channelBridgeInfra = buildWireBridgeInfra(input, channelOwnerStore, channelAccessControlStore);
    // One answer-entry view for the whole subsystem: which questionnaire a reply
    // target may answer, and which released entries still owe a one-time notice.
    const answerEntries = new ImQuestionnaireAnswerEntryRegistry();
    let unsubscribeQuestionnaireState;
    const startQuestionnaireStateSync = () => {
        const port = input.questionnaireStatePort;
        if (!port || unsubscribeQuestionnaireState)
            return;
        unsubscribeQuestionnaireState = port.subscribeQuestionnaireState((facts) => {
            // Fire-and-forget on purpose: the publisher must never wait on an IM
            // edit, and a projection failure must not surface as a state error.
            detach(settleQuietly(projectQuestionnaireStateToAdapters(channelBridgeInfra.adapterRegistry.list(), facts)));
        });
    };
    const stopQuestionnaireStateSync = () => {
        unsubscribeQuestionnaireState?.();
        unsubscribeQuestionnaireState = undefined;
    };
    // Construct the questionnaire bridge first so the channel runner can be
    // wired with `tryHandleQuestionnaireReply` interception on dispatchInbound.
    // Bridge `onSubmit` stays no-op: the Feishu card-action handler manually
    // drives `submitQuestionnaireReply` after `bridge.submit` (see below) and
    // we mirror that pattern at the runner level so the existing flow does
    // not break.
    const submitQuestionnaireReply = wrapSubmitQuestionnaireReply(input.submitQuestionnaireReply);
    const questionnaireBridge = new LocalChannelQuestionnaireBridge();
    // MR-D2: platform-agnostic permission bridge. Shares the same binding
    // store + adapter registry as the questionnaire bridge so a single bound
    // IM conversation can carry both ask_user cards and permission cards.
    // The host wires it into `LocalPermissionRouteContext.channelPermissionOutbound`
    // so the approval service fans the ask out to
    // bound conversations fire-and-forget (the bridge owns its own try/catch).
    // Constructed BEFORE the runner so `dispatchInbound` can consult
    // `tryPermissionReply` on every inbound (inbound wiring, Phase 1).
    const channelPermissionBridge = buildChannelPermissionBridge(input, channelBridgeInfra);
    const channelRunner = buildChannelRunner({
        input,
        channelBridgeInfra,
        channelPermissionBridge,
        questionnaireBridge,
        submitQuestionnaireReply,
    });
    // Migration doc §接入点 7: deliver a one-line "no permission" notice
    // back to the sender when Access Control denies an inbound. P2p
    // always; group only when the inbound explicitly @-mentioned the
    // bot (avoids bot spam in unrelated group traffic). Delivery always uses
    // the exact platform SDK edge registered for this binding.
    channelBridgeInfra.accessControlDenyReply = buildAccessControlDenyReply(channelRunner);
    const channelApis = createChannelApis(buildChannelApisInput({
        input,
        channelRunner,
        channelOwnerStore,
        channelAccessControlStore,
        channelBridgeInfra,
        answerEntries,
        // Lazy provider so the WS dispatcher can route Feishu `card.action.trigger`
        // events through the same handler that the public webhook uses. v2
        // adaptation: the handler lives in this composition (the v2 infra copy
        // deliberately dropped the `feishuCardActionHandler` HTTP seam), assigned
        // a few lines below. WS only starts after a bind, so by the time it fires
        // the handler is wired.
        cardActionHandlerProvider: () => feishuCardActionHandler,
    }));
    // MR-C: register the unified FeishuPlatformAdapter against the shared
    // LocalFeishuChannelStore so the legacy LocalFeishuChannelApi and the new
    // adapter agree on a single set of persisted bindings. The questionnaire
    // bridge stays stateless and is shared across all adapters; the
    // `feishuCardActionHandler` decodes Feishu card callbacks into a structured
    // reply payload before handing them to the bridge's submit hook (which the
    // host wires later when the questionnaire store is plumbed in).
    const connections = channelBridgeInfra.imConnectionStore;
    const qqConnection = connections && input.channelCapabilityPolicy !== 'disabled' &&
        input.restoreInboundLoops !== false
        ? new QQConnection({
            connections,
            dataDir: input.dataDir,
            nowMs: input.nowMs,
            runner: channelRunner,
            adapters: channelBridgeInfra.adapterRegistry,
            answerEntries,
            ...(input.questionnaireStatePort ? { questionnaireStatePort: input.questionnaireStatePort } : {}),
        })
        : undefined;
    const feishuPairing = buildFeishuPairingConnection(connections, channelApis.feishu, input);
    const hasActiveBinding = channelRunner.hasActiveChannelBinding;
    channelRunner.hasActiveChannelBinding = async (ctx) => ctx.platform === 'qq'
        ? qqConnection?.checkPeer(ctx, 'inbound') === true
        : (await hasActiveBinding?.(ctx)) ?? true;
    channelBridgeInfra.checkCoordinatorCreator = async (ctx, mode) => {
        switch (ctx.platform) {
            case 'qq':
                return mode !== 'grant' && qqConnection?.checkPeer(ctx, mode === 'inbound' ? 'inbound' : 'outbound') === true;
            case 'wechat':
                return channelApis.wechatStore.checkCreator(ctx, mode);
            case 'feishu':
                return channelApis.feishuStore.checkCreator(ctx, mode);
            case 'telegram':
                return channelApis.telegramStore.checkCreator(ctx, mode);
        }
    };
    const feishuPlatformAdapter = channelApis.feishuAdapter;
    const feishuPendingQuestionnaires = channelApis.feishuPendingQuestionnaires;
    const feishuPendingPermissions = channelApis.feishuPendingPermissions;
    // Shared card-action handler for both the HTTP facade and WS dispatcher (§6.4).
    const feishuCardActionHandler = buildFeishuCardActionSeam({
        input,
        channelBridgeInfra,
        feishuPlatformAdapter,
        feishuPendingQuestionnaires,
        feishuPendingPermissions,
        questionnaireBridge,
        answerEntries,
        submitQuestionnaireReply,
    });
    // Expose the bridge + adapter via private fields on the infra so tests can
    // reach into them without an extra wiring seam; production callers should
    // go through `channelBridgeInfra.adapterRegistry.get(...)`.
    // (channelPermissionBridge is constructed above, before the runner, so the
    // runner's inbound permission interception can reference it.)
    // One-time forward-compat: migrate legacy per-agent IM credentials
    // (`<dataDir>/credentials/<agent>/{feishu,telegram,wechat}.json`) into the
    // current channel stores + routes. The import writes state only — the single
    // restore pass that `startChannelSubsystem()` runs afterwards is what brings
    // the migrated Telegram/WeChat records online in THIS boot.
    // Plan §5: converge the primary Agent family onto ONE enabled channel owner
    // per platform. Only wired when the host injected an Agent resolver — the
    // family must come from the resolver, never from a hardcoded name list here.
    let suppressPrimaryFamilyTransportStart = false;
    const primaryFamilyReconciler = buildPrimaryFamilyReconciler({
        input,
        channelApis,
        channelBridgeInfra,
        channelRunner,
        channelOwnerStore,
        channelAccessControlStore,
        isTransportStartSuppressed: () => suppressPrimaryFamilyTransportStart,
    });
    const installPrimaryFamilyHooks = () => {
        if (!primaryFamilyReconciler)
            return;
        channelApis.feishuStore.setFamilyMutationHook(primaryFamilyReconciler.mutationHook('feishu'));
        channelApis.telegramStore.setFamilyMutationHook(primaryFamilyReconciler.mutationHook('telegram'));
        channelApis.wechatStore.setFamilyMutationHook(primaryFamilyReconciler.mutationHook('wechat'));
    };
    const primaryRootReconciler = buildPrimaryRootReconciler(input, primaryFamilyReconciler);
    const { startChannelSubsystem, stopChannelStartup: stopChannelStartupSteps, channelRestoreReady, } = buildChannelStartup({
        input,
        ...(qqConnection ? { qqConnection } : {}),
        channelApis,
        channelBridgeInfra,
        installPrimaryFamilyHooks,
        primaryFamilyReconciler,
        primaryRootReconciler,
        setSuppressPrimaryFamilyTransportStart: (value) => {
            suppressPrimaryFamilyTransportStart = value;
        },
        startQuestionnaireStateSync,
        stopQuestionnaireStateSync,
    });
    const stopChannelStartup = withFeishuPairingShutdown(stopChannelStartupSteps, feishuPairing);
    if (input.deferChannelStartup !== true) {
        detach((async () => {
            try {
                await startChannelSubsystem();
            }
            catch (err) {
                logger.error({ err }, 'Channel subsystem startup failed');
            }
        })());
    }
    return {
        channelOwnerStore,
        channelAccessControlStore,
        channelBridgeInfra,
        channelRunner,
        channelPermissionBridge,
        answerEntries,
        feishuChannelApi: channelApis.feishu,
        telegramChannelApi: channelApis.telegram,
        wechatChannelApi: channelApis.wechat,
        ...(qqConnection ? { qqConnection } : {}),
        ...(feishuPairing ? { feishuPairing } : {}),
        feishuCardActionHandler,
        startChannelSubsystem,
        stopChannelStartup,
        channelRestoreReady,
    };
}
//# sourceMappingURL=wire.js.map