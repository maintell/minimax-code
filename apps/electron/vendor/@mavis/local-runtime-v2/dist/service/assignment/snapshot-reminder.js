import { BUNNY_AGENT_NAME, FIRST_REPORT_SECTIONS } from '../bunny/index.js';
import { appendMcodeStateLines, wrapSystemReminder } from '../coordinator-text/index.js';
import { isUserMessageId } from '../session-system/shared/user-message-id.js';
import { isStateDeltaMessage, } from '../turn-system/index.js';
import { OptionalReads, settleOwed, unreadableLine, } from './state/unreadable-items.js';
import { TASK_KEY, UNDELIVERED as UNDELIVERED_TASK } from './state/task-delta.js';
/**
 * Delivers Bunny's state through delta blocks in history (spec 8.6, 9). The
 * port renders the block for Bunny's main conversation only. The history
 * observer advances the delivery baseline once the block and the user message
 * after it are committed, and clears it when a segment rebuild commits. A Turn
 * aborted before its input reached history leaves the baseline as it was.
 */
export function createAssignmentStateDelivery(options) {
    const pending = new Map();
    const traces = new Map();
    const clear = (sessionId) => {
        pending.delete(sessionId);
        options.baseline.clear(sessionId);
    };
    const skipped = (skip) => {
        try {
            options.optionalSkipped?.(skip);
        }
        catch (error) {
            options.onError?.(error);
        }
    };
    const port = {
        prefixes: options.prefixes,
        prepare: async (input) => {
            if (input.agentName !== BUNNY_AGENT_NAME)
                return undefined;
            if (!(await options.isMainConversation(input.sessionId)))
                return undefined;
            const skip = options.skipUnreadable?.() === true;
            const preparedAtMs = options.nowMs();
            const rendered = await options.snapshots.render({
                sessionId: input.sessionId,
                turnId: input.turnId,
                wakeReasons: input.wakeReasons,
                origin: input.origin,
                userText: input.userText,
                frontContextMessageIds: input.frontContextMessageIds,
                ...(input.currentMessageIds ? { currentMessageIds: input.currentMessageIds } : {}),
                ...(skip ? { skipUnreadable: true } : {}),
            });
            const reads = new OptionalReads(skip);
            const reminders = await readReminders(options, input, rendered, reads);
            pending.set(input.sessionId, {
                turnId: input.turnId,
                updates: new Map([...rendered.updates, ...reminders.updates]),
                full: rendered.mode === 'full',
                preparedAtMs,
                deltaWritten: false,
            });
            traces.set(input.sessionId, { input, rendered, firstMeeting: isFirstUserTurn(input) });
            for (const left of [...(rendered.skipped ?? []), ...reads.skipped()])
                skipped({ sessionId: input.sessionId, turnId: input.turnId, ...left });
            const block = (lines) => [
                appendMcodeStateLines(rendered.content, [...reads.lines('reminders'), ...lines]),
                ...reminders.texts.map((text) => wrapSystemReminder(text)),
            ].join('\n\n');
            // Whether the frozen prompt leaves memory out is known once the prefix is applied.
            const memoryUnreadable = skip && options.memoryUnreadable?.(input.sessionId) === true;
            return {
                content: block([]),
                ...(memoryUnreadable ? { withoutMemory: block([unreadableLine('memory')]) } : {}),
            };
        },
        prefixApplied: (facts) => {
            if (facts.memoryLeftOut)
                skipped({ sessionId: facts.sessionId, turnId: facts.turnId, item: 'memory', count: 1 });
            const trace = traces.get(facts.sessionId);
            traces.delete(facts.sessionId);
            if (!trace || trace.input.turnId !== facts.turnId)
                return;
            options.trace?.injected({
                sessionId: facts.sessionId,
                turnId: facts.turnId,
                wakeReasons: trace.input.wakeReasons,
                ...(trace.firstMeeting ? { firstMeeting: true } : {}),
                rendered: trace.rendered,
                prefix: facts,
            });
        },
        ...(options.recallPointers
            ? { steeredRecallPointers: steeredRecallPointers(options.recallPointers, options.trace) }
            : {}),
    };
    return {
        port,
        /** Clears a conversation's baseline: a segment rebuild or a rewind (spec 9.4). */
        clear,
        /** A segment rebuild committed: full state and a fresh prefix next Turn (spec 8.3, 9.4). */
        segmentRebuilt: (sessionId) => {
            clear(sessionId);
            options.prefixes.segmentRebuilt(sessionId);
        },
        observer: {
            observeHistoryCommitted: (input) => {
                const { sessionId, turnId } = input.context;
                if (isSegmentRebuild(input.change)) {
                    // Any Session may compact; only a Bunny main conversation has a baseline to clear.
                    clear(sessionId);
                    options.prefixes.segmentRebuilt(sessionId);
                    return;
                }
                // Any other replacement (a stop or a review settling the Turn's tail, a retraction)
                // repeats the whole history: only an append holds what this Turn added.
                if (input.change.reason !== 'messageDelta')
                    return;
                options.trace?.committed(sessionId, turnId, input.change.messages);
                const delivery = pending.get(sessionId);
                if (!delivery || delivery.turnId !== turnId)
                    return;
                if (!advancesOn(delivery, input.change.messages))
                    return;
                pending.delete(sessionId);
                try {
                    options.baseline.advance(sessionId, {
                        updates: delivery.updates,
                        full: delivery.full,
                        preparedAtMs: delivery.preparedAtMs,
                        nowMs: options.nowMs(),
                    });
                    options.trace?.delivered(sessionId, turnId, deliveredTasks(delivery.updates));
                }
                catch (error) {
                    options.onError?.(error);
                }
            },
        },
    };
}
/** Tasks a delta block delivered: their baseline now holds a state, not the "pending" mark. */
function deliveredTasks(updates) {
    const sessions = [];
    for (const [key, state] of updates)
        if (key.startsWith(TASK_KEY) && state !== null && state !== UNDELIVERED_TASK)
            sessions.push(key.slice(TASK_KEY.length));
    return sessions;
}
/**
 * The user wakes this Turn, and no earlier user message is in the conversation:
 * the user is writing to Bunny for the first time. A compaction may rewrite every
 * earlier user message under new IDs, so a compacted conversation never counts.
 */
function isFirstUserTurn(input) {
    if (input.compacted || !input.wakeReasons.includes('user'))
        return false;
    const current = new Set(input.currentMessageIds ?? []);
    return !input.frontContextMessageIds.some((id) => !current.has(id) && isUserMessageId(id));
}
/**
 * The onboarding reminder that follows the delta block. It holds the sections
 * for the user's first message on that Turn, and the sections for the first
 * uses that have not happened yet after a full block. Either part that a Turn
 * could not read while unreadable parts are skipped is owed, and comes on the
 * next Turn it is due again (emergency rebuild spec 7.2).
 */
function resolveOnboardingDue(input, rendered, owed) {
    const meetingDue = isFirstUserTurn(input) || (owed.has('first_meeting') && input.wakeReasons.includes('user'));
    // Full blocks carry all pending first uses (conversation open and post-compaction).
    // Delta task_report turns carry pending first-report sections so the first report
    // receives <first_report> and <closing_offer> without waiting for a full snapshot.
    const firstUseDue = rendered.mode === 'full' || owed.has('first_use');
    const reportDue = !firstUseDue && input.wakeReasons.includes('task_report');
    return {
        meetingDue,
        firstUseDue,
        reportDue,
        anyDue: meetingDue || firstUseDue || reportDue,
        anyFirstUseDue: firstUseDue || reportDue,
    };
}
async function readReminders(options, input, rendered, reads) {
    const owed = rendered.owed ?? new Set();
    const due = resolveOnboardingDue(input, rendered, owed);
    const reminder = due.anyDue
        ? await readReminder(options, reads, async () => renderDueOnboarding(options.onboarding, due))
        : undefined;
    const delivered = reminder?.ok === true;
    const updates = new Map();
    settleOwed(updates, 'first_meeting', {
        due: due.meetingDue,
        delivered,
        owed: owed.has('first_meeting'),
        skip: reads.skip,
    });
    settleOwed(updates, 'first_use', {
        due: due.anyFirstUseDue,
        delivered,
        owed: owed.has('first_use'),
        skip: reads.skip,
    });
    const text = delivered ? reminder.value : undefined;
    return { texts: text ? [text] : [], updates };
}
async function renderDueOnboarding(onboarding, due) {
    if (!onboarding)
        return undefined;
    let firstUses = [];
    if (due.firstUseDue)
        firstUses = onboarding.pendingFirstUses();
    else if (due.reportDue)
        firstUses = pendingReportSections(onboarding.pendingFirstUses());
    const sections = [...(due.meetingDue ? onboarding.firstMessage : []), ...firstUses];
    return sections.length > 0 ? await onboarding.render(sections) : undefined;
}
const FIRST_REPORT_SECTION_SET = new Set(FIRST_REPORT_SECTIONS);
/** Keeps only the report sections when the first report is still pending. */
function pendingReportSections(pending) {
    if (!pending.includes('first_report'))
        return [];
    return pending.filter((section) => FIRST_REPORT_SECTION_SET.has(section));
}
/** A reminder is guidance, not state: a failed read leaves the Turn without it. */
async function readReminder(options, reads, read) {
    try {
        return { ok: true, value: (await read())?.trim() || undefined };
    }
    catch (error) {
        options.onError?.(error);
        reads.leave('reminders');
        return { ok: false };
    }
}
/** Every committed compaction replaces the history, so it starts a segment (spec 2.2). */
function isSegmentRebuild(change) {
    return change.operation?.kind === 'compaction';
}
/** True once the delta block and then a user message are both in history. */
function advancesOn(delivery, messages) {
    for (const message of messages) {
        if (isStateDeltaMessage(message)) {
            delivery.deltaWritten = true;
            continue;
        }
        if (delivery.deltaWritten &&
            typeof message === 'object' &&
            message !== null &&
            Reflect.get(message, 'role') === 'user')
            return true;
    }
    return false;
}
/**
 * A user message steered into a busy Turn gets its own recall precheck
 * (spec 15.7); its trace is recorded like the Turn-start one (17.1).
 */
function steeredRecallPointers(recall, trace) {
    return ({ turnId, ...request }) => {
        const result = recall(request);
        if (result.trace !== undefined)
            trace?.steeredPrecheck({ sessionId: request.sessionId, turnId, precheck: result.trace });
        return result.text;
    };
}
//# sourceMappingURL=snapshot-reminder.js.map