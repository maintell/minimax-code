import { isTerminalTaskStatus, type BackgroundTask, type TaskQuery } from './domain.js';

export function matchesQuery(task: BackgroundTask, query: TaskQuery): boolean {
  if (query.taskIds && !query.taskIds.includes(task.taskId)) return false;
  if (query.ownerSessionId && task.ownerSessionId !== query.ownerSessionId) return false;
  if (query.parentTaskId !== undefined && (task.parentTaskId ?? null) !== query.parentTaskId) {
    return false;
  }
  if (query.kinds && !query.kinds.includes(task.kind)) return false;
  if (query.statuses && !query.statuses.includes(task.status)) return false;
  if (query.createdAfter !== undefined && task.createdAt < query.createdAfter) return false;
  if (query.createdBefore !== undefined && task.createdAt > query.createdBefore) return false;
  if (query.updatedAfter !== undefined && task.updatedAt < query.updatedAfter) return false;
  if (query.updatedBefore !== undefined && task.updatedAt > query.updatedBefore) return false;
  if (
    query.undeliveredOnly &&
    (!isTerminalTaskStatus(task.status) || task.deliveredAt !== undefined)
  ) {
    return false;
  }
  return true;
}

/**
 * Whether every filter of `query` is a column, so SQLite can order and page the result itself.
 * A `parentTaskId` lives only inside `record_json`: that query has to decode each matching row
 * before it can tell whether the row belongs to the page.
 */
export function isPageableQuery(query: TaskQuery): boolean {
  return query.parentTaskId === undefined;
}

/** One page drawn inside SQLite rather than in JavaScript after reading every match. */
export interface TaskListPage {
  readonly offset: number;
  readonly limit: number;
  readonly orderBy: NonNullable<TaskQuery['orderBy']>;
  readonly order: 'asc' | 'desc';
}

/** Sort keys are stored columns; a task without an end time sorts as 0, as `getOrderValue` does. */
const ORDER_COLUMNS: Record<NonNullable<TaskQuery['orderBy']>, string> = {
  created_at: 'created_at_ms',
  updated_at: 'updated_at_ms',
  completed_at: 'coalesce(ended_at_ms, 0)',
};

/** Terminal statuses, as `isTerminalTaskStatus` reads them. */
const TERMINAL_STATUS_SQL = `('succeeded', 'failed', 'canceled', 'lost')`;

/**
 * The rows a `TaskQuery` selects, as far as its filters can be expressed in SQL. Without a page
 * the caller reads and filters the result itself; with one, SQLite orders and limits it, so a
 * Session with thousands of finished Tasks stops costing a full `record_json` read per list.
 */
export function buildListSelection(
  query: TaskQuery,
  page?: TaskListPage,
): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (query.taskIds) {
    if (query.taskIds.length === 0)
      return { sql: 'SELECT record_json FROM local_runtime_background_tasks WHERE 0', params: [] };
    clauses.push(`task_id IN (${query.taskIds.map(() => '?').join(', ')})`);
    params.push(...query.taskIds);
  }
  if (query.ownerSessionId) {
    clauses.push('owner_session_id = ?');
    params.push(query.ownerSessionId);
  }
  if (query.kinds) {
    if (query.kinds.length === 0)
      return { sql: 'SELECT record_json FROM local_runtime_background_tasks WHERE 0', params: [] };
    clauses.push(`kind IN (${query.kinds.map(() => '?').join(', ')})`);
    params.push(...query.kinds);
  }
  if (query.statuses) {
    if (query.statuses.length === 0)
      return { sql: 'SELECT record_json FROM local_runtime_background_tasks WHERE 0', params: [] };
    clauses.push(`status IN (${query.statuses.map(() => '?').join(', ')})`);
    params.push(...query.statuses);
  }
  if (query.createdAfter !== undefined) {
    clauses.push('created_at_ms >= ?');
    params.push(query.createdAfter);
  }
  if (query.createdBefore !== undefined) {
    clauses.push('created_at_ms <= ?');
    params.push(query.createdBefore);
  }
  if (query.updatedAfter !== undefined) {
    clauses.push('updated_at_ms >= ?');
    params.push(query.updatedAfter);
  }
  if (query.updatedBefore !== undefined) {
    clauses.push('updated_at_ms <= ?');
    params.push(query.updatedBefore);
  }
  if (query.undeliveredOnly) {
    // Only a finished Task can be undelivered; a running one is not a candidate yet.
    clauses.push('delivered_at_ms IS NULL');
    clauses.push(`status IN ${TERMINAL_STATUS_SQL}`);
  }

  const selection = `SELECT record_json FROM local_runtime_background_tasks${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`;
  if (!page) return { sql: selection, params };

  const direction = page.order === 'asc' ? 'ASC' : 'DESC';
  // `task_id` breaks ties so two pages never overlap or skip rows that share a millisecond.
  return {
    sql: `${selection} ORDER BY ${ORDER_COLUMNS[page.orderBy]} ${direction}, task_id ASC LIMIT ? OFFSET ?`,
    params: [...params, page.limit, page.offset],
  };
}

export function getOrderValue(
  task: BackgroundTask,
  orderBy: NonNullable<TaskQuery['orderBy']>,
): number {
  if (orderBy === 'updated_at') return task.updatedAt;
  if (orderBy === 'completed_at') return task.endedAt ?? 0;
  return task.createdAt;
}
