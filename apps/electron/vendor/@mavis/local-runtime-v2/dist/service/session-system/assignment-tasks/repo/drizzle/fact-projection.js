import { and, asc, eq, inArray } from 'drizzle-orm';
import { bunnyAssignmentTaskEvents as assignmentTaskEvents, bunnyAssignmentTasks as assignmentTasks, } from '../../../../../infra/db/schema/bunny-store.js';
import { PROJECTED_EVENT_TYPES, decodeAssignmentTask, projectTaskFacts, } from '../codec.js';
import { chunks } from './chunks.js';
export function selectTask(db, sessionId) {
    return db.select().from(assignmentTasks).where(eq(assignmentTasks.sessionId, sessionId)).get();
}
export function readFacts(db, taskId) {
    return projectTaskFacts(projectedEvents(db, [taskId]));
}
export function readOne(db, sessionId) {
    const row = selectTask(db, sessionId);
    return row ? decodeAssignmentTask(row, readFacts(db, row.taskId)) : undefined;
}
function projectedEvents(db, taskIds) {
    const events = [];
    for (const chunk of chunks(taskIds)) {
        events.push(...db
            .select({
            taskId: assignmentTaskEvents.taskId,
            type: assignmentTaskEvents.type,
            payload: assignmentTaskEvents.payload,
            seq: assignmentTaskEvents.seq,
        })
            .from(assignmentTaskEvents)
            .where(and(inArray(assignmentTaskEvents.taskId, chunk), inArray(assignmentTaskEvents.type, [...PROJECTED_EVENT_TYPES])))
            .orderBy(asc(assignmentTaskEvents.seq))
            .all());
    }
    return events;
}
export function decodeRows(db, rows) {
    if (!rows.length)
        return [];
    const byTask = new Map();
    for (const event of projectedEvents(db, rows.map((row) => row.taskId))) {
        const list = byTask.get(event.taskId) ?? [];
        list.push(event);
        byTask.set(event.taskId, list);
    }
    return rows.map((row) => ({
        sessionId: row.sessionId,
        assignment: decodeAssignmentTask(row, projectTaskFacts(byTask.get(row.taskId) ?? [])),
    }));
}
//# sourceMappingURL=fact-projection.js.map