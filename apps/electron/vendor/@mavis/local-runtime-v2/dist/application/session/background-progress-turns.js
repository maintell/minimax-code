import { readNextStepCard } from '@mavis/shared/next-step';
import { isUserSourcedWakeReason, resolveInputWakeReason, } from '../../service/turn-system/index.js';
import { ACTIVE_TASK_STATUSES, TERMINAL_TASK_STATUSES } from './activity-application.js';
import { isUserAnsweredAskUserResult } from './bunny-turn-silence.js';
import { isBackgroundTaskDeliveryTurn, } from './turn-lifecycle-event-observer.js';
/** Turns whose terminal never arrived are dropped oldest first past this many. */
const MAX_TRACKED_TURNS = 512;
/** The process-local task list caps a page at 100 rows. */
const TASK_PAGE_LIMIT = 100;
/**
 * Marks a background progress Turn on its `session.finish` (`backgroundProgress`): a
 * background Task's report woke it, it took in no user input, and when it ends its Session
 * still has a background Task of any kind (subagent, Bash, workflow) that is running or whose
 * result has not reached the Session yet. Desktop clients use the mark to leave such
 * intermediate replies un-notified. A long-running background Bash (a dev server) keeps such
 * Turns marked until it ends.
 *
 * User input is the starting batch's user wake reason, a user message steered into the
 * running Turn, or the user's answer to `ask_user` inside it, judged as Bunny's silent
 * Turns judge it.
 *
 * A Turn that ends waiting for the user (a waiting tool or a blocking Next Step card at the
 * tail of its history) is never a progress Turn, whether or not the Next Step Box is on.
 */
export class BackgroundProgressTurns {
    sources;
    userInputTurns = new Set();
    waitingTurns = new Set();
    constructor(sources) {
        this.sources = sources;
    }
    /** Steering consumption callback: a steered user message makes the Turn the user's. */
    recordConsumedSteering(input) {
        const messages = [input.message, ...(input.message.batchMembers ?? [])];
        if (messages.some(isUserSteering))
            addBounded(this.userInputTurns, turnKey(input));
    }
    /**
     * An `ask_user` answered inside the Turn never passes the steering callback. The tail of
     * the committed history says whether the Turn now waits for the user, read as the
     * lifecycle observer reads it for `waitingForUser`; a later commit with another tail
     * clears it.
     */
    observeHistoryCommitted(input) {
        const key = turnKey(input.context);
        if (input.change.messages.some(isUserAnsweredAskUserResult)) {
            addBounded(this.userInputTurns, key);
        }
        if (waitsForUser(input.change.committedMessages.at(-1)))
            addBounded(this.waitingTurns, key);
        else
            this.waitingTurns.delete(key);
    }
    payload(turn) {
        const { context } = turn;
        if (turn.status !== 'completed' || !isBackgroundTaskDeliveryTurn(context))
            return undefined;
        const key = turnKey(context);
        if (this.userInputTurns.has(key) || this.waitingTurns.has(key))
            return undefined;
        if ((context.wakeReasons ?? []).some((reason) => isUserSourcedWakeReason(reason))) {
            return undefined;
        }
        return this.progressPayload(context.sessionId);
    }
    published(turn) {
        const key = turnKey(turn.context);
        this.userInputTurns.delete(key);
        this.waitingTurns.delete(key);
    }
    async progressPayload(ownerSessionId) {
        return (await this.hasUnfinishedTask(ownerSessionId))
            ? { backgroundProgress: true }
            : undefined;
    }
    /**
     * A background Task that has not ended, or that ended with its notification still pending,
     * read as the Session activity reader reads them: a user stop settles a Task, and a managed
     * foreground Bash belongs to the Turn that runs it rather than to the background.
     */
    async hasUnfinishedTask(ownerSessionId) {
        const tasks = this.sources.backgroundTasks;
        const running = await tasks.list({
            ownerSessionId,
            statuses: ACTIVE_TASK_STATUSES,
            limit: TASK_PAGE_LIMIT,
        });
        if (running.some((task) => !isManagedForegroundBash(task)))
            return true;
        const ended = await tasks.list({
            ownerSessionId,
            statuses: TERMINAL_TASK_STATUSES,
            undeliveredOnly: true,
            excludeDeliveryDeferred: true,
            includeNotification: true,
            limit: TASK_PAGE_LIMIT,
        });
        return ended.some((task) => task.notification?.state === 'pending');
    }
}
/**
 * A committed tail that stops the Turn for the user: a blocking Next Step card, or the
 * durable marker every waiting tool publishes (ask_user, Plan review, feature enable). An
 * `ask_user` resolved inline writes `waiting_for_user: false` and does not count.
 */
function waitsForUser(tail) {
    if (!tail || typeof tail !== 'object' || Reflect.get(tail, 'role') !== 'toolResult') {
        return false;
    }
    const details = Reflect.get(tail, 'details');
    if (readNextStepCard({ details })?.blocked === true)
        return true;
    return (!!details && typeof details === 'object' && Reflect.get(details, 'waiting_for_user') === true);
}
function isManagedForegroundBash(task) {
    return task.kind === 'bash' && task.metadata?.executionMode === 'managed_foreground';
}
function addBounded(turns, key) {
    turns.add(key);
    const oldest = turns.values().next();
    if (turns.size > MAX_TRACKED_TURNS && !oldest.done)
        turns.delete(oldest.value);
}
function isUserSteering(message) {
    return isUserSourcedWakeReason(resolveInputWakeReason({ provenance: message.provenance, origin: message.message.origin }));
}
function turnKey(turn) {
    return `${turn.sessionId}\0${turn.turnId}`;
}
//# sourceMappingURL=background-progress-turns.js.map