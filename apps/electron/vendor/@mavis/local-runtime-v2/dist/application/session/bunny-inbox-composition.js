import { randomUUID } from 'node:crypto';
import { ConversationTurnRejectedError, } from '@mavis/conversation-contract';
import { createBunnyInboxHand, initializeBunnyInbox, } from '../../service/bunny-inbox/index.js';
import { submittedRequest, } from '../../service/session-system/index.js';
import { composeBunnyUserInputInbox } from './bunny-user-input-composition.js';
/**
 * Bunny's inbox and the wake sources of the main conversation that reach it through the neutral
 * ports their generic owners expose (spec 2.1, 4.4): schedules and self-reminders, peer messages
 * and the main conversation's own finished background tasks. Task reports and verdict wakes are
 * written by the assignment services themselves. Each source's own delivery runs as before, so
 * whether an event starts a Turn, joins one or waits, and every retry, stay as they were; only
 * the main conversation of a coordinator goes through the inbox, every other Session as before.
 */
export function composeBunnyInbox(input) {
    const isMain = (sessionId) => input.mainConversations.isMain(sessionId);
    const inbox = initializeBunnyInbox({
        bunnyDb: input.bunnyDb,
        nowMs: input.nowMs,
        logger: input.logger,
        ...(input.telemetry ? { telemetry: input.telemetry.inbox } : {}),
        ...(input.fault ? { fault: input.fault } : {}),
    });
    const telemetry = input.telemetry;
    let ready = false;
    let redeliverBackground;
    const hand = createBunnyInboxHand(inbox, {
        peer_message: (event) => resubmitPeerMessage(input, event),
        // The source re-reads the tasks and hands what is still undelivered through the inbox again.
        background_task_ended: async (event) => {
            if (!redeliverBackground)
                throw new Error('Background task delivery is not bound yet');
            redeliverBackground(taskIdsOf(event));
            return { kind: 'skipped', reason: 'handed_back' };
        },
    }, () => ready);
    // Only the main conversation's input goes through the inbox (spec 5.2).
    const userInput = composeBunnyUserInputInbox({
        inbox,
        // Until the inbox takes events up, nothing is written and nothing waits.
        accepts: (sessionId) => ready && isMain(sessionId),
        logger: input.logger,
        nowMs: input.nowMs,
        ...(telemetry ? { telemetry: telemetry.userInput } : {}),
        ...(input.fault ? { fault: input.fault } : {}),
    });
    registerSchedules(input, inbox, isMain);
    registerPeerMessages(input, hand, isMain);
    input.bindUserInputInbox?.(userInput);
    // A compaction or a context reset holds the Session and ends without a Turn end (spec 3.7).
    const settled = (sessionId, compactionId) => {
        if (!isMain(sessionId))
            return;
        try {
            inbox.append({
                type: 'context_settled',
                producer: 'runtime',
                targetSessionId: sessionId,
                dedupeKey: `context_settled:${sessionId}:${compactionId}`,
                payload: { compactionId },
            });
        }
        catch {
            // The Session's next Turn end takes what waits for it up anyway.
        }
    };
    const unsubscribe = input.eventBus.subscribe({
        next: (event) => {
            if (event.type === 'session.compaction.completed' ||
                event.type === 'session.compaction.failed')
                settled(event.payload.sessionId, event.payload.compactionId);
        },
    });
    return {
        inbox,
        /** Readiness: events written from now on are taken up, and the writers that wait use it. */
        ready(options) {
            inbox.ready(options);
            ready = true;
        },
        /**
         * A context reset of a main conversation ended, completed or failed, and released it: its idle
         * signal, under the ID a completed reset answered with (spec 2.1, 3.7).
         */
        contextResetEnded: (reset) => settled(reset.sessionId, reset.compactionId ?? reset.turnId),
        /** The writers that wait for their delivery: a closed task's background wake (spec 2.1). */
        hand,
        /** The main conversation's own finished background tasks (spec 2.1, 3.5). */
        backgroundDelivery: {
            accepts: (ownerSessionId) => isMain(ownerSessionId),
            /** How the source delivers again the tasks of an event the previous process left open. */
            bindRedelivery: (redeliver) => {
                redeliverBackground = redeliver;
            },
            hand: (ownerSessionId, taskIds, deliver) => hand.hand({
                type: 'background_task_ended',
                producer: 'runtime',
                targetSessionId: ownerSessionId,
                dedupeKey: `background_task_ended:${ownerSessionId}:${[...taskIds].sort().join(',')}:${randomUUID()}`,
                payload: { taskIds: [...taskIds] },
            }, deliver, (result) => result === 'delivered' ? { kind: 'done' } : { kind: 'skipped', reason: result }),
        },
        close: async () => {
            unsubscribe();
            await inbox.close();
        },
    };
}
/**
 * Schedules and self-reminders into a main conversation (spec 3.5): the run is written once and
 * the Worker delivers it through the executor, which keeps its own checks and retry budget. A
 * busy Session defers it as the run's next retry (1 s doubling to 30 s, at most 8), due when the
 * executor says; a run 30 minutes past its planned moment, or out of retries, is settled.
 */
function registerSchedules(input, inbox, isMain) {
    const cron = input.cron;
    if (!cron?.service.deliverHandedOffRun || !cron.bindDeliveryHandoff)
        return;
    const deliver = cron.service.deliverHandedOffRun.bind(cron.service);
    const processor = {
        process: async (events) => {
            const outcomes = [];
            for (const event of events)
                outcomes.push(scheduleOutcome(await deliver(runIdOf(event))));
            return outcomes;
        },
    };
    inbox.register('schedule_fired', processor);
    inbox.register('reminder_fired', processor);
    cron.bindDeliveryHandoff({
        accepts: isMain,
        // A run the executor hands off again (startup recovery of a run still pending) whose row was
        // given up is written again under a new generation of its key (spec 3.6).
        handOff: (run) => {
            const type = run.selfReminder ? 'reminder_fired' : 'schedule_fired';
            inbox.append({
                type,
                producer: 'scheduler',
                targetSessionId: run.sessionId,
                dedupeKey: `${type}:${run.runId}`,
                payload: {
                    cronId: run.cronId,
                    runId: run.runId,
                    ...(run.scheduledForMs === undefined ? {} : { plannedAtMs: run.scheduledForMs }),
                },
            }, { renew: true });
        },
    });
}
function scheduleOutcome(delivery) {
    switch (delivery.result) {
        case 'delivered':
            return { kind: 'done' };
        case 'busy':
            return { kind: 'later', atMs: delivery.retryAtMs };
        case 'expired':
        case 'exhausted':
            return { kind: 'expired', reason: delivery.result };
        case 'withdrawn':
        case 'failed':
        case 'settled':
            return { kind: 'skipped', reason: delivery.result };
    }
}
/**
 * Peer messages queued for a main conversation: the Worker submits each into its input queue as
 * the sender did, and the sender gets the admission or the refusal (spec 3.5).
 */
function registerPeerMessages(input, hand, isMain) {
    input.bindQueuedPeerDelivery?.({
        deliver: ({ callerSessionId, ...submission }) => {
            if (!isMain(submission.sessionId))
                return input.conversation.ingress.submit(submission);
            const dedupeKey = `peer_message:${randomUUID()}`;
            // The queue knows the message by this identity: a delivery again after a restart is the same.
            const identified = {
                ...submission,
                clientRequestId: submission.clientRequestId ?? dedupeKey,
            };
            return hand.hand({
                type: 'peer_message',
                producer: 'session',
                targetSessionId: submission.sessionId,
                dedupeKey,
                // The message as sent, so a restart can deliver it again (spec 3.3).
                payload: { callerSessionId, submission: submittedRequest(identified) },
            }, () => input.conversation.ingress.submit(identified), peerOutcome, isRefusal);
        },
    });
}
/** A peer message the previous process left open: submitted again as it was sent. */
async function resubmitPeerMessage(input, event) {
    const submission = event.payload['submission'];
    if (!submission || typeof submission !== 'object')
        return { kind: 'skipped', reason: 'writer-gone' };
    try {
        await input.conversation.ingress.submit(submission);
        return peerOutcome();
    }
    catch (error) {
        if (isRefusal(error))
            return { kind: 'skipped', reason: 'refused' };
        throw error;
    }
}
/** A peer message admitted, into a Turn or the input queue, is handed over (spec 3.5). */
function peerOutcome() {
    return { kind: 'done' };
}
/** The queue's refusal is its answer to the sender, as before; never tried again. */
function isRefusal(error) {
    return error instanceof ConversationTurnRejectedError;
}
function taskIdsOf(event) {
    const ids = event.payload['taskIds'];
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
}
function runIdOf(event) {
    const runId = event.payload['runId'];
    return typeof runId === 'string' ? runId : '';
}
//# sourceMappingURL=bunny-inbox-composition.js.map