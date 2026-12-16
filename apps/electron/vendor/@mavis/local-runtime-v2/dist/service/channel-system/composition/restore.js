import { migrateLegacyImCredentialsOnStartup } from '../migration/legacy-im-migration-startup.js';
import { repairPrimaryFamilySessionModels, } from '../migration/primary-family/primary-agent-session-model-repair.js';
import { migrateRootlessChannelState } from '../migration/rootless-startup-migration.js';
import { isUsableFeishuBinding } from '../transport/feishu/feishu-adapter-utils.js';
import { migrateLegacyImConnectionState, } from './legacy-connection-migration.js';
import { isUsableTelegramBinding, } from '../transport/telegram/telegram-store.js';
import { isUsableWeChatBinding } from '../transport/wechat/wechat-store.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { assertSingleEnabledRecordPerFamily, } from '../binding/family-gate.js';
import { loadPlatformRecords, restoreFeishuBindings, restoreTelegramBindings, restoreWeChatBindings, } from './restore-platforms.js';
/**
 * Restore persisted channel bindings for every already-bound agent. Exact
 * outbound clients and adapters are registered for enabled records only;
 * callers may quarantine transport startup so a copied binding does not resume
 * WS, monitor, or poller activity.
 *
 * Two gates run BEFORE anything is registered or started (plan §5.6):
 *   - a canonical-family gate — two enabled records of one Agent family on one
 *     platform fail the whole restore with `PRIMARY_AGENT_CHANNEL_CONFLICT`
 *     and zero transports, instead of letting the last writer win;
 *   - a per-record `enabled` gate — a disabled record enters neither registry
 *     and starts no inbound; an already-registered loser is unregistered.
 *
 * Store reads and transport starts are strict: an enabled binding that cannot
 * restore rejects the caller's startup instead of reporting a ready runtime
 * with an inert channel. Access-control seeding below remains best-effort.
 */
export async function restoreInboundLoops(input) {
    // Load every platform before registration so the family gate can reject
    // duplicate enabled records without starting either transport.
    const [feishuRecords, telegramRecords, wechatRecords] = await Promise.all([
        loadPlatformRecords(() => input.feishuStore.list()),
        loadPlatformRecords(() => input.telegramStore.list()),
        loadPlatformRecords(() => input.wechatStore.list()),
    ]);
    for (const [platform, loaded] of [
        ['feishu', feishuRecords],
        ['telegram', telegramRecords],
        ['wechat', wechatRecords],
    ]) {
        if (!loaded.records)
            continue;
        await assertSingleEnabledRecordPerFamily({
            platform,
            records: loaded.records,
            ...(input.resolveAgentReadScope
                ? { resolveAgentReadScope: input.resolveAgentReadScope }
                : {}),
        });
    }
    const policy = {
        startInboundLoops: input.startInboundLoops !== false,
        unregisterDisabled: (platform, clientName) => {
            input.clientRegistry?.unregister(clientName);
            input.adapterRegistry?.unregister(platform, clientName);
        },
    };
    // Restore each platform concurrently, but wait for every transport to
    // settle before surfacing a failure so caller cleanup cannot race a still-
    // starting sibling transport.
    const settled = await Promise.allSettled([
        restoreFeishuBindings({
            loaded: feishuRecords,
            registerFeishuClient: input.registerFeishuClient,
            startFeishuWs: input.startFeishuWs,
            getOrCreateFeishuAdapter: input.getOrCreateFeishuAdapter,
            policy,
            ownerStore: input.ownerStore,
        }),
        restoreWeChatBindings({
            loaded: wechatRecords,
            getOrCreateWeChatAdapter: input.getOrCreateWeChatAdapter,
            policy,
            ownerStore: input.ownerStore,
        }),
        restoreTelegramBindings({
            loaded: telegramRecords,
            registerTelegramClient: input.registerTelegramClient,
            getOrCreateTelegramAdapter: input.getOrCreateTelegramAdapter,
            policy,
            ownerStore: input.ownerStore,
            telegramStore: input.telegramStore,
        }),
    ]);
    const failure = settled.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected')
        throw failure.reason;
    // Migration doc §接入点 4: ensureDefaultPolicy must run for every
    // bound record after a desktop restart so the AC UI has a fresh
    // entry to render. Failures here degrade to "no entry written yet"
    // (the next inbound will fall through to the default policy until
    // the operator edits the YAML), which is the same behaviour as
    // before this MR — never block startup on AC seeding.
    const accessControlStore = input.accessControlStore;
    if (!accessControlStore)
        return;
    try {
        const seedAll = async (platform, clientIds) => {
            for (const clientName of clientIds) {
                await accessControlStore.ensureDefaultPolicy(platform, clientName);
            }
        };
        await Promise.all([
            seedAll('feishu', (feishuRecords.records ?? []).map((r) => r.clientId)),
            seedAll('telegram', (telegramRecords.records ?? []).map((r) => r.clientId)),
            seedAll('wechat', (wechatRecords.records ?? []).map((r) => r.clientId)),
        ]);
    }
    catch (err) {
        logger.warn({ err }, 'Channel access-control seeding failed');
    }
}
/** Ordered §5.3 pre-restore steps for one startup pass. */
export async function runChannelStartupSteps(scope) {
    const { input, channelApis, channelBridgeInfra } = scope;
    if (input.runLegacyImCredentialMigration) {
        logChannelStartupStage('legacy_credential_migration');
        await input.runLegacyImCredentialMigration(() => migrateLegacyImCredentialsOnStartup({
            dataDir: input.dataDir,
            nowMs: input.nowMs,
            agentName: input.agentName,
            feishuStore: channelApis.feishuStore,
            telegramStore: channelApis.telegramStore,
            wechatStore: channelApis.wechatStore,
            bindingStore: channelBridgeInfra.bindingStore,
            getSessionById: input.getSessionById,
        }));
    }
    if (scope.isStopped())
        return;
    if (input.rootlessV2)
        await migrateRootlessChannelStartup(scope);
    if (scope.isStopped())
        return;
    logChannelStartupStage('primary_family_convergence');
    scope.installPrimaryFamilyHooks();
    await runPrimaryFamilyConvergence(scope);
    if (scope.isStopped())
        return;
    logChannelStartupStage('restore_inbound_loops');
    const results = await Promise.allSettled([
        channelApis.restartInboundLoops(),
        scope.qqConnection?.restore(),
    ]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure)
        throw failure.reason;
}
async function migrateRootlessChannelStartup(scope) {
    const { input, channelApis, channelBridgeInfra } = scope;
    if (!input.rootlessV2)
        return;
    logChannelStartupStage('rootless_state_migration');
    await migrateRootlessChannelState({
        dataDir: input.dataDir(),
        defaultAgentName: input.agentName,
        nowMs: input.nowMs,
        bindingStore: channelBridgeInfra.bindingStore,
        getSessionById: input.getSessionById,
        rootless: input.rootlessV2,
        ...(input.resolveAgentReadScope
            ? { resolveAgentReadScope: input.resolveAgentReadScope }
            : {}),
    });
    if (scope.isStopped())
        return;
    logChannelStartupStage('legacy_connection_migration');
    await migrateLegacyImConnectionState({
        dataDir: input.dataDir(),
        bindingStore: channelBridgeInfra.bindingStore,
        imConnectionStore: channelBridgeInfra.imConnectionStore,
        rootless: input.rootlessV2,
        getSessionById: input.getSessionById,
        isUsableWeChatRoute: async (route) => {
            const legacyAgentName = route.clientName.startsWith('wechat:')
                ? route.clientName.slice('wechat:'.length).trim()
                : '';
            return isUsableWeChatBinding(await channelApis.wechatStore.get(legacyAgentName || route.agentName));
        },
        // F4: the per-agent credential stores are the single source of
        // truth for which bot is active on a channel. Same-profile
        // client conflicts in the legacy rows are arbitrated against
        // this fact instead of skipping the whole group.
        resolveActiveClient: (query) => resolveActiveChannelClient(channelApis, query),
        ...(input.resolveAgentReadScope
            ? { resolveAgentReadScope: input.resolveAgentReadScope }
            : {}),
        ...(input.legacyImCredentialAgent
            ? { legacyImCredentialAgent: input.legacyImCredentialAgent }
            : {}),
    });
}
/**
 * One fixed INFO per §5.3 step, so an uncoded startup rejection can be placed
 * after the last stage entered. Observation only: no ordering or error effect.
 */
function logChannelStartupStage(stage) {
    logger.info({ stage }, 'IM startup stage entered');
}
/**
 * Plan §5.5: startup reconcile converges persisted ownership only. Root /
 * model validation must complete before the sole restore starts live
 * inbound; concurrent family binds stay gated through those checks.
 */
async function runPrimaryFamilyConvergence(scope) {
    const { input, primaryFamilyReconciler, primaryRootReconciler } = scope;
    if (!primaryFamilyReconciler)
        return;
    scope.setSuppressPrimaryFamilyTransportStart(true);
    try {
        await primaryFamilyReconciler.reconcileAll();
        if (scope.isStopped())
            return;
        if (input.conversation && !input.rootlessV2) {
            if (!primaryRootReconciler || !input.primaryFamilySessionModels || !input.configGetter) {
                throw new Error('PRIMARY_AGENT_STARTUP_PORT_UNWIRED');
            }
            const { scopedSessionIds } = await primaryRootReconciler.reconcile();
            if (scope.isStopped())
                return;
            await repairPrimaryFamilySessionModels({ config: input.configGetter, sessions: input.primaryFamilySessionModels }, scopedSessionIds);
        }
    }
    finally {
        scope.setSuppressPrimaryFamilyTransportStart(scope.isStopped());
    }
}
/** F4 arbiter: which clientId currently owns this agent's channel profile. */
async function resolveActiveChannelClient(channelApis, query) {
    if (query.channel === 'qq')
        return undefined;
    if (query.channel === 'telegram') {
        const record = await channelApis.telegramStore.get(query.agentName);
        return isUsableTelegramBinding(record) ? record.clientId : undefined;
    }
    if (query.channel === 'wechat') {
        const record = await channelApis.wechatStore.get(query.agentName);
        return isUsableWeChatBinding(record) ? record.clientId : undefined;
    }
    const record = await channelApis.feishuStore.get(query.agentName);
    return isUsableFeishuBinding(record) ? record.clientId : undefined;
}
//# sourceMappingURL=restore.js.map