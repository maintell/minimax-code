import { inArray } from 'drizzle-orm';
import { queueItems } from './schema/queue.js';
// Older runtimes select a Session by its exact id and recover only the original
// queue statuses. Keep their queries from discovering or executing QQ rows.
const QQ_QUEUE_PREFIX = 'qq-queue/';
export function queueStorageSessionId(sessionId, qq) {
    return qq ? `${QQ_QUEUE_PREFIX}${sessionId}` : sessionId;
}
export function queueSessionIdFromStorage(sessionId) {
    return sessionId.startsWith(QQ_QUEUE_PREFIX) ? sessionId.slice(QQ_QUEUE_PREFIX.length) : sessionId;
}
export function queueStorageStatus(status, qq) {
    return qq ? `${QQ_QUEUE_PREFIX}${status}` : status;
}
export function queueSessionFilter(sessionId) {
    return inArray(queueItems.sessionId, [sessionId, queueStorageSessionId(sessionId, true)]);
}
export function queueStatusFilter(...statuses) {
    return inArray(queueItems.status, statuses.flatMap((status) => [status, queueStorageStatus(status, true)]));
}
//# sourceMappingURL=queue-storage.js.map