import { escapeXmlAttribute } from '../../xml-attribute.js';
/**
 * Opening tag of the announced block. The executor matches it against the user
 * message prefix, so only a Turn that really carries the block can confirm ids.
 */
export const RESUMED_TASKS_REMINDER_TAG = '<background-task-resumed>';
const NO_RESUMED_TASKS = { block: '', taskIds: [] };
/**
 * The owner's one-shot notice about rounds the user resumed from their task
 * child Sessions. Delivered on the owner's next prompted Turn without waking it.
 */
function buildResumedTasksReminderBlock(tasks) {
    if (tasks.length === 0)
        return '';
    return [
        RESUMED_TASKS_REMINDER_TAG,
        'The user resumed these tasks from their sessions. Some are still running and some have already finished; none of them wake this session when they finish, unless you task_append into one. A finished one stays unread until you read it: check it with task_query, then read it with task_output.',
        ...tasks.map((task) => {
            const description = task.description
                ? ` description="${escapeXmlAttribute(task.description)}"`
                : '';
            return (`  <task task_id="${escapeXmlAttribute(task.taskId)}"` +
                ` resumed_from="${escapeXmlAttribute(task.resumedFromTaskId)}"` +
                ` session_id="${escapeXmlAttribute(task.childSessionId)}"` +
                ` status="${escapeXmlAttribute(task.status)}"${description}/>`);
        }),
        'Do not start new tasks for the same work. Use task_stop to stop the ones still running.',
        '</background-task-resumed>',
    ].join('\n');
}
/**
 * The owner's one-shot notice about rounds the user resumed from their task
 * child Sessions. Reading the facts marks nothing; the owner confirms
 * {@link ResumedTasksReminder.taskIds} after the Turn is durably committed, so a
 * Turn that fails before or during the model call announces them again.
 * Never fails the Turn: a host that cannot read the facts logs and announces
 * nothing.
 */
export async function buildResumedTasksReminder(input) {
    if (!input.build)
        return NO_RESUMED_TASKS;
    if (input.executionMode === 'continuation') {
        // A continuation re-enters the loop without a new user message, so a prefix
        // would never reach history or the model request. Announcing here would
        // confirm ids for a reminder nobody read; the next prompted Turn announces.
        input.logger?.debug?.({ sessionId: input.session.sessionId, reason: 'continuation-turn' }, 'background-task-resumed reminder skipped');
        return NO_RESUMED_TASKS;
    }
    try {
        const tasks = await input.build({ session: input.session });
        const block = buildResumedTasksReminderBlock(tasks);
        if (!block)
            return NO_RESUMED_TASKS;
        return { block, taskIds: tasks.map((task) => task.taskId) };
    }
    catch (error) {
        // Never silent: a dropped reminder is why the owner cannot tell a resumed
        // round from work it should start again.
        input.logger?.warn?.({
            sessionId: input.session.sessionId,
            error: error instanceof Error ? error.message : String(error),
        }, 'background-task-resumed reminder facts could not be read');
        return NO_RESUMED_TASKS;
    }
}
//# sourceMappingURL=resumed-task-reminder.js.map