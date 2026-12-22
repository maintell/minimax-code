import { bunnyMessageReactionResetOwner, bunnyReadStateResetOwner, createBunnyFeedbackReport, createBunnyResetData, } from '../../service/bunny/index.js';
import { clearDeliveryBaselines, exportDeliveryBaselines, } from '../../service/assignment/index.js';
import { createBunnyBackgroundReplyChannel } from './bunny-background-reply-channel.js';
import { continuedFromTurnIdOf } from './effective-turn-source.js';
import { createBunnyTaskAskChannel, } from './bunny-task-ask-channel.js';
import { createBunnyPermissionAskOrigin, } from './bunny-permission-ask-origin.js';
import { isBunnyMainConversation } from './assignment-snapshot-product.js';
import { clearWorkingStateLedger, exportWorkingStateLedger, } from '../../service/working-state/index.js';
/**
 * Binds where a closed task's late background results go, plus the two reads that keep
 * a completion notice inside its own chat: the chat the work was started from, and the
 * source of the Turn Bunny's main conversation is currently running.
 */
export function bindClosedTaskBackground(options, route, sessionSystem, turns) {
    const { assignments, handDelivery } = route;
    const { resolveTurnSource, inspection } = turns;
    options.bindClosedTaskBackgroundRoute?.({
        deliver: async (ownerSessionId, tasks, onDelivered, readEligible) => {
            if (await route.assignmentExecutor?.recordClosedBackgroundTasks(ownerSessionId, tasks)) {
                return 'delivered';
            }
            return assignments.closedTaskBackground.deliver(ownerSessionId, tasks, onDelivered, readEligible);
        },
        continuedFromTurnId: (sessionId, turnId) => inspection?.activeTurnId(sessionId) === turnId
            ? continuedFromTurnIdOf(inspection.activeTurnProvenance?.(sessionId))
            : undefined,
        ownsUnreportedDelivery: (sessionId) => assignments.closedTaskBackground.ownsUnreportedDelivery(sessionId),
        recordedWakePage: (afterSeq, limit) => assignments.closedTaskBackground.recordedWakePage(afterSeq, limit),
        ...(handDelivery ? { handDelivery } : {}),
        replyChannel: createBunnyBackgroundReplyChannel({
            sessions: sessionSystem.repositories.sessions,
            root: sessionSystem.sessions.root,
            messages: { resolveTurnSource },
        }),
        turnSource: async (sessionId, turnId) => (await isBunnyMainConversation(sessionSystem, sessionId))
            ? resolveTurnSource(sessionId, turnId)
            : undefined,
    });
}
/**
 * Binds the two IM surfaces a Bunny Turn reaches without an inbound message of its
 * own: where an ask_user goes, and where a tool-permission ask goes.
 */
export function bindBunnyReplyChannels(options, sessionSystem, turnSource, logger) {
    const ports = {
        tasks: sessionSystem.repositories.assignmentTasks,
        sessions: sessionSystem.repositories.sessions,
        root: sessionSystem.sessions.root,
        messages: { resolveTurnSource: turnSource },
        logger,
    };
    options.compatibility.bindQuestionnaireTaskChannel?.(createBunnyTaskAskChannel(ports));
    options.compatibility.bindPermissionAskOrigin?.(createBunnyPermissionAskOrigin(ports));
}
export function composeBunnyFeedback(options, sessionSystem, owners, nowMs) {
    return createBunnyFeedbackReport({
        db: options.db,
        bunnyDb: options.bunnyDb,
        dataDir: options.dataDir,
        system: sessionSystem,
        latestTurnActivity: (sessionId) => owners.turnSystem.inspection?.latestTurnActivity?.(sessionId) ?? Promise.resolve(undefined),
        handoffHeader: options.handoffHeader,
        ...(options.trace ? { trace: options.trace } : {}),
        nowMs,
    });
}
/** What Bunny initialization stops, backs up and clears (spec 2.3). */
export function composeBunnyResetData(options, sessionSystem, owners) {
    return createBunnyResetData({ db: options.db, bunnyStore: options.bunnyStore, dataDir: options.dataDir }, sessionSystem, async (sessionId) => {
        const result = await owners.turnSystem.turns.abort({ sessionId, reason: 'bunny-reset' });
        if (result.status === 'abort-timeout' || result.status === 'turn-mismatch')
            throw new Error(`Bunny reset could not stop session: ${sessionId} (${result.status})`);
    }, {
        deleteRoutine: owners.cron
            ? async (cronId) => owners.cron.service.deleteDefinition({ cronId }, { mutationSource: 'system' })
            : undefined,
        restoreRoutine: owners.cron
            ? (command) => owners.cron.service.createDefinition(command, { mutationSource: 'system' })
            : undefined,
        owners: [
            ...(options.workingState
                ? [
                    {
                        name: 'workingState',
                        snapshot: () => exportWorkingStateLedger(options.bunnyDb),
                        clear: clearWorkingStateLedger,
                    },
                ]
                : []),
            {
                name: 'deliveryBaseline',
                snapshot: () => exportDeliveryBaselines(options.bunnyDb),
                clear: clearDeliveryBaselines,
            },
            bunnyMessageReactionResetOwner(options.bunnyDb),
            bunnyReadStateResetOwner(options.bunnyDb),
        ],
    });
}
//# sourceMappingURL=bunny-composition-assignments.js.map