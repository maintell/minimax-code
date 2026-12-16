/**
 * v1-host facade over the v2 channel subsystem (MR2 two-phase assembly).
 *
 * This is the concrete object the Local Runtime V2 composition binds into
 * `LocalRuntimeApiHost.bindExternalChannelSubsystem`. Every v1 Channel
 * touchpoint (old REST routes, hosted turn transport, session cleanup,
 * permission/questionnaire fan-out, lifecycle) lands on the SAME v2
 * instances assembled by `wireChannelSubsystem` — no store, runner or
 * platform instance exists on the v1 side.
 *
 * The port TYPE lives in the v1 package (type-only import; the value flows
 * v2 → v1 via injection, preserving the dependency direction).
 */
import { CHANNEL_CLIENT_UNAVAILABLE } from '../host-port.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { channelContextFromMessageContext } from '../channel-contracts.js';
import { listImNotifyBots, sendImNotification, } from '../notify/owner-notify.js';
import { resolveLocalImNotifySender } from '../notify/notify-sender.js';
import { json } from '../delivery/legacy-http/http-helpers.js';
/** Builds the injected port; one facade per subsystem, assembled exactly once. */
export function buildHostChannelFacadePort(input) {
    const { subsystem, wire } = input;
    const infra = subsystem.channelBridgeInfra;
    const runner = subsystem.channelRunner;
    logger.info({ agentName: wire.agentName, owner: 'local-runtime-v2' }, 'Host channel facade port assembled over the v2 subsystem');
    /**
     * One attempt at rebuilding an already-rendered ask's IM answer entry.
     *
     * `client_not_registered` is kept apart from the port's `unavailable` because
     * only that reason is a startup race a later retry may still win; the other
     * two are settled facts about this subsystem.
     */
    const attemptAnswerEntryRestore = async (scope) => {
        const { ctx: converted, questionnaire, sessionId, phase } = scope;
        // One line per refusal reason: which gate fired is the whole diagnosis
        // when a restart rebuilds no entry.
        const base = { requestId: questionnaire.id, platform: converted.platform, phase };
        let client;
        try {
            client = runner.clients.get(converted);
        }
        catch (err) {
            // `clients.get` THROWS `LocalChannelClientUnavailableError` for an absent
            // exact edge instead of returning undefined, so the port's `unavailable`
            // contract never actually held for a client that is merely not registered
            // yet — the throw used to escape to the delivery layer's catch and cost
            // the entry for the rest of the process lifetime. Reporting it as the
            // contract says is what makes one retry possible.
            //
            // Matched on the stable `code`, not `instanceof`: the port contract and
            // the ingress registry each declare their own copy of that error class,
            // and `host-routing.ts` tells them apart the same way.
            const code = err instanceof Error ? err.code : undefined;
            if (code !== CHANNEL_CLIENT_UNAVAILABLE)
                throw err;
            logger.info({ ...base, reason: 'client_not_registered' }, 'Channel questionnaire answer entry recovery unavailable');
            return 'client_not_registered';
        }
        if (!(await infra.canDeliverToChannel(converted, sessionId))) {
            logger.info({ ...base, reason: 'cannot_deliver_to_channel' }, 'Channel questionnaire answer entry recovery unavailable');
            return 'unavailable';
        }
        if (!client.restoreQuestionnaireAnswerEntry) {
            logger.info({ ...base, reason: 'client_lacks_restore' }, 'Channel questionnaire answer entry recovery unavailable');
            return 'unavailable';
        }
        await client.restoreQuestionnaireAnswerEntry({ ctx: converted, questionnaire });
        return 'restored';
    };
    // The channel restore pass registers every platform's exact outbound client,
    // and the questionnaire recovery passes are not ordered after it, so an
    // `unavailable` caused by a missing client gets exactly one more attempt
    // once that pass has settled. Desktop asks never reach this port.
    const answerEntryRetry = createAnswerEntryRetry({
        channelRestoreReady: subsystem.channelRestoreReady,
        statePort: wire.questionnaireStatePort,
        restore: async (row) => {
            const outcome = await attemptAnswerEntryRestore({
                ctx: row.ctx,
                questionnaire: row.questionnaire,
                sessionId: row.sessionId,
                phase: 'retry',
            });
            return outcome === 'restored' ? 'restored' : 'unavailable';
        },
    });
    return {
        listBindingSessionIds: async () => [
            ...new Set((await infra.bindingStore.list()).map((binding) => binding.sessionId)),
        ],
        deleteBindingsBySession: (sessionId) => infra.bindingStore.deleteBySession(sessionId),
        permissionOutbound: subsystem.channelPermissionBridge,
        forgetPermissionSession: (sessionId) => subsystem.channelPermissionBridge.forgetSession(sessionId),
        // v2 adaptation: the runner's delivery API takes an input object.
        deliverReplyFromMessages: ({ ctx, messages, sessionId, workspaceDir, error, ...scope }) => runner.deliverReplyFromMessages({
            ctx: channelContextFromMessageContext(ctx),
            messages,
            sessionId,
            ...(workspaceDir !== undefined ? { workspaceDir } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(scope.replyScope !== undefined ? { replyScope: scope.replyScope } : {}),
            ...(scope.attachments !== undefined ? { attachments: scope.attachments } : {}),
        }),
        notifyTurnStart: (ctx) => runner.notifyTurnStart(channelContextFromMessageContext(ctx)),
        notifyTurnEnd: (ctx) => runner.notifyTurnEnd(channelContextFromMessageContext(ctx)),
        sendQuestionnaireMessage: async ({ ctx, text, questionnaire, sessionId }) => {
            const converted = channelContextFromMessageContext(ctx);
            if (!(await infra.canDeliverToChannel(converted, sessionId)))
                return 'unavailable';
            const client = runner.clients.get(converted);
            if (!client?.sendMessage)
                return 'unavailable';
            await client.sendMessage({ ctx: converted, text, questionnaire, sessionId });
            return 'sent';
        },
        listImBots: (scope) => listImNotifyBots(buildOwnerNotifyDeps(subsystem, wire), scope),
        sendImNotification: (notifyInput) => sendImNotification(buildOwnerNotifyDeps(subsystem, wire), notifyInput),
        restoreQuestionnaireAnswerEntry: async ({ ctx, questionnaire, sessionId }) => {
            const converted = channelContextFromMessageContext(ctx);
            const outcome = await attemptAnswerEntryRestore({
                ctx: converted,
                questionnaire,
                sessionId,
                phase: 'initial',
            });
            if (outcome === 'client_not_registered') {
                answerEntryRetry.register({
                    requestId: questionnaire.id,
                    ctx: converted,
                    questionnaire,
                    sessionId,
                });
            }
            return outcome === 'restored' ? 'restored' : 'unavailable';
        },
        sendChannelText: async ({ ctx, text, sessionId }) => {
            if (!(await infra.canDeliverToChannel(ctx, sessionId)))
                return;
            await runner.clients.get(ctx).sendText({
                ctx,
                text,
                ...(sessionId ? { sessionId } : {}),
            });
        },
        isChannelConfigured: async (platform, agentName) => {
            const api = platformApiForConfigCheck(subsystem, platform);
            return (await api.configCheck(agentName)).configured === true;
        },
        routeAgentIm: async (agentName, method) => {
            // v2 adaptation: the copy returns the structured result; the facade
            // maps it back to the exact legacy Response at this HTTP edge.
            const result = await infra.routeAgentIm(agentName, method);
            return json(result.body, { status: result.status });
        },
        buildAgentChannelConfig: (agentName) => infra.buildAgentChannelConfig(agentName),
        startChannelSubsystem: () => subsystem.startChannelSubsystem(),
        whenAnswerEntryRetriesSettled: () => answerEntryRetry.whenIdle(),
        shutdownChannelSubsystem: async () => {
            // Mirrors the v1 shutdown helper: sweep every adapter, isolate failures.
            for (const adapter of infra.adapterRegistry.list()) {
                if (!adapter.shutdown)
                    continue;
                try {
                    await adapter.shutdown();
                }
                catch (err) {
                    logger.warn({
                        err,
                        platform: adapter.platform,
                        clientName: adapter.clientName,
                        stage: 'channel_shutdown',
                    }, 'Channel adapter shutdown failed (continuing sweep)');
                }
            }
        },
    };
}
/**
 * The narrow slice of the subsystem a proactive notification reads. Built
 * per call so a binding created after assembly is visible immediately.
 *
 * @internal Exported only for focused tests, which drive a real notification
 * through this exact wiring. Production callers go through
 * `buildHostChannelFacadePort`, whose `listImBots` / `sendImNotification` build
 * these deps per call.
 */
export function buildOwnerNotifyDeps(subsystem, wire) {
    const infra = subsystem.channelBridgeInfra;
    const runner = subsystem.channelRunner;
    return {
        listConnectionViews: async () => (await infra.imConnectionStore?.listViews()) ?? [],
        getOwner: (clientName) => subsystem.channelOwnerStore.getOwner(clientName),
        getAllowedGroups: async (platform, clientName) => (await subsystem.channelAccessControlStore.get(platform, clientName)).allowedGroups,
        canDeliver: (ctx) => infra.canDeliverToChannel(ctx),
        getSessionById: async (sessionId) => (await wire.getSessionById(sessionId)),
        findSender: (clientName) => resolveLocalImNotifySender(runner.clients.find(clientName)),
    };
}
function createAnswerEntryRetry(input) {
    const pending = new Map();
    const registered = new Set();
    let gateSettled = input.channelRestoreReady === undefined;
    // Everything the gate continuation and the drain schedule hangs off this one
    // promise, so `whenIdle` is a single await with no polling.
    let running = Promise.resolve();
    const base = (row) => ({
        requestId: row.requestId,
        platform: row.ctx.platform,
    });
    /** Re-read the row: only a still-pending, unskipped ask may reopen an entry. */
    const stillAnswerable = async (row) => {
        const port = input.statePort;
        if (!port)
            return false;
        let facts;
        try {
            facts = await port.getQuestionnaireFacts(row.requestId);
        }
        catch (err) {
            logger.warn({ ...base(row), err, reason: 'state_read_failed' }, 'Channel questionnaire answer entry retry state read failed');
            return false;
        }
        if (!facts) {
            logger.info({ ...base(row), reason: 'row_gone' }, 'Channel questionnaire answer entry retry skipped');
            return false;
        }
        if (facts.state.status !== 'pending' || facts.state.dismissedAt !== undefined) {
            logger.info({
                ...base(row),
                status: facts.state.status,
                skipped: facts.state.dismissedAt !== undefined,
                reason: 'not_answerable',
            }, 'Channel questionnaire answer entry retry skipped');
            return false;
        }
        return true;
    };
    const runRetry = async (row) => {
        if (!(await stillAnswerable(row)))
            return;
        try {
            const outcome = await input.restore(row);
            logger.info({ ...base(row), reason: outcome }, outcome === 'restored'
                ? 'Channel questionnaire answer entry retry restored'
                : 'Channel questionnaire answer entry retry unavailable');
        }
        catch (err) {
            logger.warn({ ...base(row), err, reason: 'restore_threw' }, 'Channel questionnaire answer entry retry failed');
        }
    };
    const drain = async () => {
        // Snapshot synchronously: `gateSettled` is already true here, so a row
        // registered from now on is refused instead of waiting forever.
        const rows = [...pending.values()];
        pending.clear();
        for (const row of rows)
            await runRetry(row);
    };
    const gate = input.channelRestoreReady;
    if (gate) {
        running = (async () => {
            try {
                await gate;
            }
            catch (err) {
                gateSettled = true;
                logger.info({ err, dropped: pending.size, reason: 'channel_restore_failed' }, 'Channel questionnaire answer entry retry abandoned');
                pending.clear();
                return;
            }
            // No await between the flag and `drain`'s snapshot: a row registered from
            // here on is refused by `register` instead of waiting for a drain that
            // has already taken its rows.
            gateSettled = true;
            await drain();
        })();
    }
    return {
        register(row) {
            if (gateSettled) {
                // The restore pass already finished, so a missing client is the real
                // state of the subsystem rather than a startup race.
                logger.info({ ...base(row), reason: 'channel_restore_already_settled' }, 'Channel questionnaire answer entry retry not registered');
                return;
            }
            if (!input.statePort) {
                logger.info({ ...base(row), reason: 'no_state_port' }, 'Channel questionnaire answer entry retry not registered');
                return;
            }
            if (registered.has(row.requestId)) {
                logger.info({ ...base(row), reason: 'already_registered' }, 'Channel questionnaire answer entry retry not registered');
                return;
            }
            registered.add(row.requestId);
            pending.set(row.requestId, row);
            logger.info({ ...base(row), pending: pending.size }, 'Channel questionnaire answer entry retry registered');
        },
        whenIdle: () => running,
    };
}
/** Cron config gate resolves the same per-platform legacy Api instances. */
function platformApiForConfigCheck(subsystem, platform) {
    if (platform === 'telegram')
        return subsystem.telegramChannelApi;
    if (platform === 'wechat')
        return subsystem.wechatChannelApi;
    return subsystem.feishuChannelApi;
}
//# sourceMappingURL=host-facade.js.map