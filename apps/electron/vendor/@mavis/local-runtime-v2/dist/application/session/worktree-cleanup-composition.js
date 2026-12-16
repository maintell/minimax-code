import { getConfig } from '@mavis/config';
import { isLocalChildWorkerSession, projectWorkspaceRoots, } from '../../service/session-system/index.js';
import { WorktreeCleanupRecordStore } from '../../service/workspace/index.js';
import { ownsElectronRuntimeCapabilities } from '../agent/runtime-browser-use-composition.js';
import { ACTIVE_TASK_STATUSES, CONTINUING_GOAL_STATUSES, TERMINAL_TASK_STATUSES, } from './activity-application.js';
import { WorktreeCleanupService } from './worktree-cleanup.js';
const UNDELIVERED_TASK_PAGE_LIMIT = 100;
/**
 * Undelivered results that can still wake the Session. Child workers never get a
 * delivery Turn, so theirs do not count; neither do deferred rows, which scheduled no
 * delivery. The repository drops those before applying `limit: 1`, so one deferred row
 * cannot hide an owed result behind it.
 */
function listUndeliveredTasks(sources, session) {
    if (isLocalChildWorkerSession(session))
        return undefined;
    return sources.backgroundTasks?.list({
        ownerSessionId: session.sessionId,
        statuses: [...TERMINAL_TASK_STATUSES],
        limit: UNDELIVERED_TASK_PAGE_LIMIT,
        undeliveredOnly: true,
        excludeDeliveryDeferred: true,
        includeNotification: true,
    });
}
function taskItemsOf(result) {
    if (!result)
        return [];
    return 'items' in result ? result.items : result;
}
/**
 * True while background tasks or their undelivered results, queued messages, a
 * continuing Goal or a Cron wake still use the Session. Child workers never get a
 * delivery Turn, so their undelivered results are skipped as in the activity reader;
 * deferred or already settled notifications never schedule one, so they are skipped too.
 *
 * @internal Exported for tests.
 */
export async function hasWorktreePendingWork(sources, session) {
    const { sessionId } = session;
    if ((sources.cron?.listSessionWakes(sessionId).length ?? 0) > 0)
        return true;
    const [active, undelivered, queue, goal] = await Promise.all([
        sources.backgroundTasks?.list({
            ownerSessionId: sessionId,
            statuses: [...ACTIVE_TASK_STATUSES],
            limit: 1,
        }),
        listUndeliveredTasks(sources, session),
        sources.queue?.snapshot(sessionId),
        sources.goals?.getBySession(sessionId),
    ]);
    const terminalItems = taskItemsOf(undelivered);
    return (taskItemsOf(active).length > 0 ||
        terminalItems.some((task) => task.notification?.state !== 'settled') ||
        terminalItems.length >= UNDELIVERED_TASK_PAGE_LIMIT ||
        (queue?.pendingCount ?? 0) > 0 ||
        (goal !== undefined && CONTINUING_GOAL_STATUSES[goal.status] === true));
}
async function listKnownProjectDirectories(projects) {
    const directories = new Set();
    const seenCursors = new Set();
    let cursor;
    do {
        const page = await projects.listPage({
            includeHiddenProjects: true,
            includeEmptyProjects: true,
            limit: 100,
            ...(cursor ? { cursor } : {}),
        });
        for (const project of page.projects) {
            for (const root of projectWorkspaceRoots(project)) {
                directories.add(root);
            }
        }
        const next = page.hasMore ? page.nextCursor : undefined;
        cursor = next && !seenCursors.has(next) ? next : undefined;
        if (cursor)
            seenCursors.add(cursor);
    } while (cursor);
    return [...directories];
}
/** Builds the background worktree cleanup owner and subscribes it to committed Session facts. */
function composeWorktreeCleanup(input) {
    if (!input.enabled)
        return undefined;
    const pendingWork = input.pendingWork ?? {};
    const sessions = input.sessionSystem.repositories.sessions;
    const projects = input.sessionSystem.repositories.projects;
    const service = new WorktreeCleanupService({
        sessions: {
            list: () => sessions.list({}),
            get: (sessionId) => sessions.get(sessionId),
            setRunLocation: async (sessionId, runLocation, updatedAtMs) => {
                await sessions.update(sessionId, { runLocation, updatedAtMs });
            },
        },
        ...(projects ? { listProjectDirs: () => listKnownProjectDirectories(projects) } : {}),
        records: input.records,
        config: () => {
            const config = input.config();
            return { enabled: config.worktreeAutoCleanupEnabled, keepCount: config.worktreeKeepCount };
        },
        isPinned: (sessionId) => input.pinService.isSessionPinned(sessionId),
        hasActiveTurn: (sessionId) => input.turnSystem.inspection?.activeTurnId(sessionId) !== undefined,
        ...(input.pendingWork
            ? { hasPendingWork: (session) => hasWorktreePendingWork(pendingWork, session) }
            : {}),
        nowMs: input.nowMs,
        ...(input.logger ? { logger: input.logger } : {}),
        ...(input.subscribeConfigChanges
            ? { subscribeConfigChanges: input.subscribeConfigChanges }
            : {}),
    });
    input.bindSessionFactObserver((fact) => service.observe(fact));
    return service;
}
/** Enables cleanup only for the local Desktop runtime that recovers persisted state. */
export function composeRuntimeWorktreeCleanup(options, composition, owners) {
    return composeWorktreeCleanup({
        enabled: ownsElectronRuntimeCapabilities(options.runtimeOwnerKind) &&
            options.recoverPersistedState !== false,
        records: new WorktreeCleanupRecordStore(options.db),
        sessionSystem: composition.sessionSystem,
        pinService: composition.pinService,
        turnSystem: owners.turnSystem,
        pendingWork: runtimeCleanupPendingWorkSources(options, composition, owners),
        config: getConfig,
        nowMs: options.nowMs ?? Date.now,
        ...(options.logger ? { logger: options.logger } : {}),
        bindSessionFactObserver: composition.facts.bindSessionObserver,
        ...(options.subscribeConfigChanges
            ? { subscribeConfigChanges: options.subscribeConfigChanges }
            : {}),
    });
}
/** Shared pending-work sources for cleanup of local worktrees and indexing snapshots. */
export function runtimeCleanupPendingWorkSources(options, composition, owners) {
    const backgroundTasks = options.compatibility?.peripherals?.backgroundTasks ??
        options.prepared?.backgroundTasks?.service;
    const cron = owners.cron?.service;
    return {
        goals: composition.goalPort,
        queue: composition.sessionSystem.queue.committed,
        ...(backgroundTasks ? { backgroundTasks } : {}),
        ...(cron ? { cron } : {}),
    };
}
//# sourceMappingURL=worktree-cleanup-composition.js.map