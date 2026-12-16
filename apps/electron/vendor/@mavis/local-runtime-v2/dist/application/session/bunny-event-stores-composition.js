/**
 * Bunny's inbox and outbox over the owners (event-driven spec 2, 6), with the test faults the live
 * config may enable for them.
 */
import { getRuntimeBuildEnv } from '@mavis/config';
import { resolveBunnyInboxFault } from '../../service/bunny-inbox/index.js';
import { resolveBunnyOutboxFault } from '../../service/bunny-outbox/index.js';
import { composeBunnyInbox } from './bunny-inbox-composition.js';
import { composeBunnyOutbox } from './bunny-outbox-composition.js';
import { createMainConversations } from './bunny-main-conversations.js';
/**
 * Which Sessions are a coordinator's main conversation, shared by the inbox and the outbox: the
 * Agent's current Root, read through the Session repository without creating one.
 */
export function composeMainConversations(options, sessionSystem) {
    return createMainConversations({
        ownership: sessionSystem.coordinatorOwnership,
        currentRoot: async (agentName) => (await sessionSystem.repositories.sessions.list({
            agentName,
            runtime: 'pi-agent',
            sessionType: 'root',
            includeSessionKinds: ['conversation'],
            archived: false,
            includeHidden: true,
        }))[0]?.sessionId,
        events: options.eventBus,
    });
}
/** A test fault section of the live config (verify-archon G3); its owner checks what it holds. */
function configuredFault(config, key) {
    const value = config && typeof config === 'object' ? Reflect.get(config, key) : undefined;
    return value && typeof value === 'object'
        ? value
        : undefined;
}
/** Bunny's outbox (event-driven spec 6): the main conversation's stream projection writes through it. */
export function composeOwnersOutbox(options, owners, sessionSystem, { nowMs, logger, telemetry, mainConversations, }) {
    const fault = resolveBunnyOutboxFault(() => configuredFault(owners.modelConfig?.(), 'bunnyOutboxFault'), getRuntimeBuildEnv());
    if (fault)
        logger.warn({ event: 'bunny_outbox_fault_enabled' }, 'Bunny outbox test fault enabled');
    const outbox = composeBunnyOutbox({
        bunnyDb: options.bunnyDb,
        nowMs,
        logger,
        ...(fault ? { fault } : {}),
        ...(telemetry ? { telemetry: telemetry.outbox, output: telemetry.output } : {}),
        mainConversations,
    });
    sessionSystem.streamProjection.wrap(outbox.isMain, outbox.wrapStream);
    if (options.finalReplies)
        outbox.attachFinalReplies(options.finalReplies);
    return outbox;
}
/**
 * Bunny's inbox over the owners (event-driven spec 2): the wakes of the main conversation go
 * through it. Readiness starts it taking up the events written from then on (older ones wait for
 * the startup recovery, which recovers the inbox after the tasks it reconciles are back; a store
 * that holds nothing has none older and is not opened for it). It closes before the assignment
 * services, which its processors call into.
 */
export function composeOwnersInbox(options, owners, sessionSystem, { nowMs, logger, telemetry, mainConversations, }) {
    const bindPeer = options.compatibility.bindQueuedPeerDelivery;
    const bindUserInput = options.compatibility.bindUserInputInbox;
    const fault = resolveBunnyInboxFault(() => configuredFault(owners.modelConfig?.(), 'bunnyInboxFault'), getRuntimeBuildEnv());
    if (fault)
        logger.warn({ event: 'bunny_inbox_fault_enabled' }, 'Bunny inbox test fault enabled');
    return composeBunnyInbox({
        bunnyDb: options.bunnyDb,
        nowMs,
        logger,
        ...(fault ? { fault } : {}),
        ...(telemetry ? { telemetry } : {}),
        mainConversations,
        conversation: owners.runtimeConversation,
        eventBus: options.eventBus,
        ...(owners.cron ? { cron: owners.cron } : {}),
        ...(bindPeer
            ? { bindQueuedPeerDelivery: (delivery) => bindPeer(delivery) }
            : {}),
        ...(bindUserInput
            ? { bindUserInputInbox: (relay) => bindUserInput(relay) }
            : {}),
    });
}
//# sourceMappingURL=bunny-event-stores-composition.js.map