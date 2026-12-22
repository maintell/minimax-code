import { isBunnyEnabledInConfig } from '@mavis/config';
import { composeBunnyWithMemory } from './bunny-memory-composition.js';
import { startupRecoveryControls } from './runtime-services-lifecycle.js';
import { composeBunnyVariant } from '../../service/bunny-variant/index.js';
import { composeBunnyShadow, createBunnyShadowGate } from '../../service/bunny-shadow/index.js';
import { composeBunnyFirstStep } from '../../service/bunny-first-step/index.js';
import { bindBunnyStateHistory } from '../../service/bunny-state-history/index.js';
import { bindBunnyStepSnapshots } from '../../service/bunny-step-snapshot/index.js';
/** Bunny's state history and step snapshots; each only records in the builds its gate opens. */
export function bindBunnyCaptures(options, config, nowMs) {
    const input = {
        dataDir: options.dataDir,
        db: options.db,
        bunnyStore: options.bunnyStore,
        config,
        eventBus: options.eventBus,
        nowMs,
    };
    bindBunnyStateHistory({
        ...input,
        warn: (error) => options.logger?.warn({ error: String(error) }, 'bunny state history capture failed'),
    });
    bindBunnyStepSnapshots({
        ...input,
        warn: (error) => options.logger?.warn({ error: String(error) }, 'bunny step snapshot capture failed'),
    });
}
/**
 * Bunny for this run, or Bunny turned off when its store could not be opened.
 *
 * The store opens here, before Bunny is composed, when Bunny is on or the store already holds
 * data; otherwise (Bunny off and nothing stored, the production default) it stays closed and
 * the file is not created until Bunny is turned on and first used. Bunny's startup steps that
 * read the store skip a store that holds nothing.
 *
 * Turned off, no Bunny owner exists: its routes are not mounted and fall through to the v1
 * host, which refuses them; the runtime gets ready through the MiniApp owners alone and closes
 * the other owners as usual. Bunny's late-bound ports stay unbound, so a leftover Bunny
 * session's tool calls ask the user instead of following Bunny's permission mode. A store that
 * first fails later in the run is refused by the Bunny routes themselves with 503.
 */
export function composeBunnyUnlessUnavailable(...args) {
    const [input, , close] = args;
    const store = input.options.bunnyStore;
    if (isBunnyEnabledInConfig(input.product.preparation.configBuilder.config()) || store.hasData())
        store.open();
    if (store.unavailable === undefined)
        return composeBunnyWithMemory(...args);
    return {
        services: {},
        ready: () => input.owners.miniAppComposition.ready(),
        // Assignment tasks live in the Bunny store; an unavailable store has none to recover.
        recoverAssignments: async () => undefined,
        recovery: (lifecycle, beginClose) => startupRecoveryControls(lifecycle, close, beginClose),
    };
}
/** Runtime options as the Bunny composition takes them, with the late-bound Bunny ports. */
export function bunnyCompositionOptions(options, lateBunny) {
    const { backgroundTasks } = options.prepared;
    return {
        ...options,
        userInputTurns: lateBunny.userInputTurns,
        mayCoordinate: lateBunny.mayCoordinate,
        backgroundTasks: backgroundTasks.service,
        bindClosedTaskBackgroundRoute: (route) => backgroundTasks.bindClosedTaskRoute(route),
    };
}
/** What the coordinator takes from the channel system: the creator check and the final replies. */
export function coordinatorChannelPorts(channelSystem) {
    return {
        ...coordinatorChannelCreatorCheck(channelSystem),
        ...(channelSystem ? { finalReplies: channelSystem.finalReplies } : {}),
    };
}
/**
 * An IM Computer Use grant's sender check, for the Bunny composition: the address a task kept
 * from an admitted direct message must still belong to a coordinator Bot and to that Bot's
 * verified creator. Only Feishu and WeChat Bots carry a creator proof.
 */
function coordinatorChannelCreatorCheck(channelSystem) {
    if (!channelSystem)
        return {};
    const infra = channelSystem.subsystem.wired.channelBridgeInfra;
    return {
        verifyCoordinatorChannelCreator: async (channel) => {
            if (channel.platform !== 'feishu' && channel.platform !== 'wechat')
                return false;
            if (!channel.senderId)
                return false;
            return infra.isVerifiedCoordinatorCreator({
                platform: channel.platform,
                clientName: channel.clientName,
                chatId: channel.chatId,
                chatType: channel.chatType,
                senderId: channel.senderId,
            });
        },
    };
}
/**
 * The replay engine, 「先看第一步」 and 影子 Bunny with the gate of their routes. The runtime config
 * is read for production parity, which closes 影子 Bunny like a production build.
 */
export function composeBunnyReplayServices(input) {
    return {
        ...composeBunnyFirstStep({ ...input, bunnyVariant: composeBunnyVariant(input).bunnyVariant }),
        ...composeBunnyShadow(input),
        bunnyShadowGate: createBunnyShadowGate(input.config),
    };
}
//# sourceMappingURL=bunny-availability.js.map