import { backgroundTaskNotificationReceiptId } from '@mavis/agent-tools/desktop';
import { isDeliveryDeferred } from '../../service/background-task/index.js';
const TERMINAL_BACKGROUND_TASK_STATUSES = new Set(['succeeded', 'failed', 'canceled', 'lost']);
/**
 * Derives each terminal Task's notification state from durable facts only: the Task row and
 * the Turn ingress receipt its delivery bound to the admitting Turn. User-stop suppression is
 * the one process-local input, and it can only end a notification, never start one.
 *
 * An open `deliveredAt` latch alone does not mean a notification is owed: a terminal writer
 * can deliberately schedule none and leave the row unread for the next turn's background
 * reminder. That row carries `metadata.deliveryDeferred` and is settled here, so it never
 * pins its owner's Session activity to Running while it waits to be read.
 */
export function createBackgroundTaskNotificationProjection(api) {
    let receipts;
    return {
        bind: (next) => {
            receipts = next;
        },
        annotate: async (ownerSessionId, tasks) => {
            const terminal = tasks.filter((task) => TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status));
            if (!receipts || terminal.length === 0)
                return tasks;
            const receiptIds = terminal.map(({ taskId }) => backgroundTaskNotificationReceiptId(taskId));
            let bindings;
            try {
                bindings = await receipts.findClientRequestBindings({
                    sessionId: ownerSessionId,
                    clientRequestIds: receiptIds,
                });
            }
            catch (error) {
                try {
                    api.matrixLogger?.warn({ sessionId: ownerSessionId, turnId: 'background-task-notification' }, `Background Task notification receipts could not be read: ${String(error)}`);
                }
                catch {
                    // Diagnostics are best-effort.
                }
                return tasks; // Unreadable ledger: state stays unknown (absent), read as settled.
            }
            const byReceiptId = new Map(bindings.map((binding) => [binding.clientRequestId, binding]));
            return tasks.map((task) => {
                if (!TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status))
                    return task;
                const binding = byReceiptId.get(backgroundTaskNotificationReceiptId(task.taskId));
                return { ...task, notification: backgroundTaskNotificationState(api, task, binding) };
            });
        },
    };
}
function backgroundTaskNotificationState(api, task, binding) {
    // Steered into a running Turn or admitted as a new one: the owner has it, however long it runs.
    if (binding)
        return { state: 'settled', turnId: binding.turnId };
    // A result already read by a completed Turn, or a stop the user asked for, never wakes it.
    if (task.deliveredAt !== undefined || api.backgroundTasks.isDeliverySuppressed(task.taskId)) {
        return { state: 'settled' };
    }
    // A terminal write that deliberately scheduled no delivery owes nobody a notification,
    // however long its result stays unread for the next turn's background reminder.
    if (isDeliveryDeferred(task))
        return { state: 'settled' };
    return { state: 'pending' };
}
//# sourceMappingURL=background-task-notifications.js.map