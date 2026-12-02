import { describeUnknownError } from '../turn-execution-policy.js';
import { escapeSystemReminderTags } from './system-reminder-tags.js';
/**
 * Product state the main request carries at its tail, read again for every request.
 *
 * The executor installs it after compaction and after every durable reminder: compaction
 * never measures, summarizes or keeps it, and the history before it stays the cached
 * prefix. Each reminder is admitted against the final request and left out when it does
 * not fit; without an admission nothing is installed, as with the execution budget reminder.
 * A failed read or admission, or empty content, sends nothing; the request never fails because
 * of it. Each state gets the tool names `RequestTailReminder` describes and decides itself whether
 * to send anything: the hook filters nothing. Its text is data: no tag in it can open or close a block.
 */
export function createRequestTailReminderHook(options, turn = {}) {
    const reminders = options.requestTailReminders ?? [];
    const canAppend = options.canAppendExecutionBudgetReminder;
    if (reminders.length === 0 || !canAppend)
        return undefined;
    const now = options.nowMs ?? Date.now;
    return async (input) => {
        const toolNames = await declaredToolNames(input, turn, options.logger);
        let messages = input.messages;
        for (const reminder of reminders) {
            const content = await read(reminder, input, toolNames, options.logger);
            if (!content)
                continue;
            let marker;
            try {
                marker = {
                    role: 'user',
                    content: `<system-reminder>\n${escapeSystemReminderTags(content)}\n</system-reminder>`,
                    timestamp: now(),
                };
                if (!canAppend({ ...input, messages }, marker)) {
                    log(options.logger, 'info', 'request tail reminder skipped', {
                        ...requestFields(input),
                        reason: 'does_not_fit',
                    });
                    continue;
                }
            }
            catch (error) {
                log(options.logger, 'warn', 'request tail reminder skipped', {
                    ...requestFields(input),
                    reason: 'admission_failed',
                    error: describeUnknownError(error),
                });
                continue;
            }
            messages = [...messages, marker];
        }
        return messages === input.messages
            ? undefined
            : { type: 'replaceRequestMessages', reason: 'request-tail-reminders', messages };
    };
}
/** The tool names `RequestTailReminder` describes, for this request. */
async function declaredToolNames(input, turn, logger) {
    try {
        if ((await turn.isWorkClosed?.()) === true)
            return new Set();
    }
    catch (error) {
        // Unknown: the reminders see the tools the request was given.
        log(logger, 'warn', 'request tail reminder could not tell whether work is closed', {
            ...requestFields(input),
            error: describeUnknownError(error),
        });
    }
    return new Set((input.tools ?? []).map((tool) => tool.name));
}
async function read(reminder, input, toolNames, logger) {
    try {
        // Each state gets its own copy, so one cannot change what the next one sees.
        return (await reminder({ sessionId: input.sessionId, toolNames: new Set(toolNames) })).trim();
    }
    catch (error) {
        log(logger, 'warn', 'request tail reminder failed', {
            ...requestFields(input),
            error: describeUnknownError(error),
        });
        return '';
    }
}
function requestFields(input) {
    return { session_id: input.sessionId, turn_id: input.turnId, phase: input.phase };
}
function log(logger, level, message, fields) {
    try {
        logger?.[level]?.(fields, message);
    }
    catch {
        // A failing logger cannot report itself; the request must not depend on it.
    }
}
//# sourceMappingURL=request-tail-reminders.js.map