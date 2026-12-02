/**
 * Durable mark on a terminal row whose writer deliberately scheduled no delivery.
 *
 * `persistLocalSubagentTaskTerminal`'s `undelivered` mode writes the terminal row,
 * schedules nothing and leaves `deliveredAt` open, so the result reaches its owner as
 * an unread finished task in the next turn's background reminder. The open latch is
 * exactly what the reminder reads, so it cannot also answer "does this row still owe
 * a notification?" — without this mark a terminal-but-unread row reads as `pending`
 * forever and keeps its owner's Session activity Running until a Turn reads it with
 * `task_output`.
 *
 * The user-stop cascade suppresses delivery through process-local state
 * (`control/user-stop-suppression.ts`), which a restart drops. This mark is on the row
 * instead, because the notification projection is read from durable facts and a
 * resumed round the user drove must stay settled across restarts.
 *
 * Readers that ask "can this row still wake its owner?" skip marked rows through the
 * `excludeDeliveryDeferred` task query (`storage/task-query.ts`): the worktree cleanup's
 * pending-work check, which would otherwise keep the owner busy, and the session
 * activity read, whose full-page fallback would otherwise count them. Readers of the
 * unread state — the background reminder, `task_output`, `<background-task-resumed>`
 * and the stop cascade — keep reading `deliveredAt` alone.
 */
export const DELIVERY_DEFERRED_MARK = 'deliveryDeferred';
/** True for a terminal row whose terminal write deliberately scheduled no delivery. */
export function isDeliveryDeferred(task) {
    return task.metadata?.[DELIVERY_DEFERRED_MARK] === true;
}
//# sourceMappingURL=delivery-deferral.js.map