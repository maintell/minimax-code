import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { BunnySpaceBriefRefresherService, matchScheduleSpaceMarker, } from '../../service/bunny/index.js';
import { readAssignmentAssets, } from '../../service/assignment/index.js';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { toAssignmentStateView } from './wire.js';
export function spaceTools(system, worklines, assignments, requireCaller) {
    return {
        listWorklines: async ({ callerSessionId }) => {
            await requireCaller(callerSessionId);
            const tasks = await assignments.list(BUNNY_AGENT_NAME, 10000);
            return {
                spaces: (await worklines.list()).map((space) => ({
                    ...space,
                    unfinishedTasks: tasks.filter((task) => task.worklineId === space.id &&
                        !task.assignment?.completion &&
                        task.state !== 'stopped').length,
                })),
            };
        },
        getWorkline: async ({ callerSessionId, spaceId }) => {
            await requireCaller(callerSessionId);
            const detail = await worklines.get(spaceId);
            const tasks = (await assignments.list(BUNNY_AGENT_NAME, 10000)).filter((task) => task.worklineId === spaceId && !task.assignment?.completion);
            const { artifacts } = await system.artifactCatalog.list({ spaceId, limit: 10 });
            return { ...detail, tasks: tasks.map(toAssignmentStateView), assets: artifacts };
        },
        readWorklineLedger: async ({ callerSessionId, spaceId, limit, cursor }) => {
            await requireCaller(callerSessionId);
            return worklines.readLedger({ spaceId, limit, cursor });
        },
    };
}
/**
 * Bunny creates or reorganizes spaces in any Turn; goals and newly created spaces it owns are
 * seeded into the delivery baseline.
 */
export function worklineTools(worklines, requireCaller, absorbed) {
    const seedCreatedSpace = (spaceId) => {
        try {
            const ctx = worklines.readContext(spaceId);
            absorbed.context(spaceId, {
                summary: ctx.summary,
                revision: ctx.revision,
                goal: ctx.goal,
            });
        }
        catch {
            /* best-effort baseline seed */
        }
    };
    return {
        createWorkline: async ({ callerSessionId, ...input }) => {
            await requireCaller(callerSessionId);
            const space = await worklines.create(input);
            seedCreatedSpace(space.id);
            return { space };
        },
        updateWorkline: async ({ callerSessionId, workline_id, ...input }) => {
            await requireCaller(callerSessionId);
            const space = await worklines.update(workline_id, input);
            if (input.goal !== undefined)
                absorbed.goal(space.id, space.goal ?? '');
            return { space };
        },
        deleteWorkline: async ({ callerSessionId, spaceId }) => {
            await requireCaller(callerSessionId);
            const deleted = await worklines.delete(spaceId);
            absorbed.drop(spaceId);
            return deleted;
        },
        mergeWorklines: async ({ callerSessionId, ...input }) => {
            await requireCaller(callerSessionId);
            const merged = await worklines.merge(input);
            if (input.goal !== undefined)
                absorbed.goal(merged.space.id, merged.space.goal ?? '');
            for (const sourceId of merged.mergedSourceSpaceIds)
                absorbed.drop(sourceId);
            return merged;
        },
        splitWorkline: async ({ callerSessionId, ...input }) => {
            await requireCaller(callerSessionId);
            const split = await worklines.split(input);
            if (split.sourceDeleted) {
                absorbed.drop(split.sourceSpaceId);
            }
            else if (input.sourceGoal !== undefined && split.sourceSpace) {
                absorbed.goal(split.sourceSpace.id, split.sourceSpace.goal ?? '');
            }
            for (const target of split.targets)
                seedCreatedSpace(target.space.id);
            return split;
        },
        moveWorklineTasks: async ({ callerSessionId, ...input }) => {
            await requireCaller(callerSessionId);
            return worklines.moveTasks(input);
        },
        linkWorklineSession: async ({ callerSessionId, spaceId, sessionId }) => {
            await requireCaller(callerSessionId);
            return worklines.linkOrdinarySession(spaceId, sessionId);
        },
        unlinkWorklineSession: async ({ callerSessionId, sessionId, spaceId }) => {
            await requireCaller(callerSessionId);
            return worklines.unlinkOrdinarySession(sessionId, spaceId);
        },
    };
}
async function restoreCronSpaceMarkers(cronService, entries) {
    if (!cronService)
        return;
    for (const entry of entries) {
        await cronService.updateDefinition({ cronId: entry.cronId, prompt: entry.previousPrompt }, { mutationSource: 'system' });
    }
}
function collectMatchingSpaceCrons(cronService, fromSpaceId, toSpaceId) {
    const matched = [];
    let cursor;
    let hasMore = true;
    while (hasMore) {
        const page = cronService.listDefinitions({
            limit: 200,
            ...(cursor ? { cursor } : {}),
        });
        for (const definition of page.items) {
            const marker = matchScheduleSpaceMarker(definition.prompt);
            if (marker?.spaceId === fromSpaceId) {
                matched.push({
                    cronId: definition.cronId,
                    previousPrompt: definition.prompt,
                    nextPrompt: `<!-- bunny-space:${toSpaceId} -->${marker.newline}${definition.prompt.slice(marker.prefixLength)}`,
                });
            }
        }
        hasMore = page.hasMore && Boolean(page.nextCursor);
        cursor = page.nextCursor;
    }
    return matched;
}
async function rewriteCronSpaceMarkers(cronService, fromSpaceId, toSpaceId) {
    if (!cronService)
        return [];
    const matched = collectMatchingSpaceCrons(cronService, fromSpaceId, toSpaceId);
    const updated = [];
    try {
        for (const item of matched) {
            await cronService.updateDefinition({ cronId: item.cronId, prompt: item.nextPrompt }, { mutationSource: 'system' });
            updated.push({ cronId: item.cronId, previousPrompt: item.previousPrompt });
        }
    }
    catch (error) {
        try {
            await restoreCronSpaceMarkers(cronService, [...updated].reverse());
        }
        catch {
            /* best-effort cron prompt restore */
        }
        throw error;
    }
    return updated;
}
function createBriefRefresher(input) {
    const { options, sessionSystem, worklines, assignments, isMainTurnActive, logger, nowMs } = input;
    if (!options.briefRefresh)
        return undefined;
    return new BunnySpaceBriefRefresherService({
        spaces: {
            isActive: (spaceId) => worklines.isActive(spaceId),
            listActiveIds: () => (options.bunnyStore.hasData() ? worklines.activeIds() : []),
            readDigestedSeq: (spaceId) => options.bunnyStore.hasData() ? worklines.readBriefDigestedSeq(spaceId) : undefined,
            writeDigestedSeq: (spaceId, seq) => {
                if (options.bunnyStore.hasData())
                    worklines.writeBriefDigestedSeq(spaceId, seq);
            },
            deleteDigestedSeq: (spaceId) => {
                if (options.bunnyStore.hasData())
                    worklines.deleteBriefDigestedSeq(spaceId);
            },
            read: (spaceId) => {
                if (!worklines.isActive(spaceId))
                    return undefined;
                try {
                    const detail = sessionSystem.artifactCatalog.library.getSpace(spaceId);
                    const ctx = worklines.readContext(spaceId);
                    return {
                        id: detail.space.id,
                        name: detail.space.name,
                        goal: detail.space.objective,
                        projects: detail.space.projects,
                        summary: ctx.summary,
                        revision: ctx.revision,
                    };
                }
                catch {
                    return undefined;
                }
            },
            ledgerAfter: (spaceId, afterSeq) => worklines.ledgerAfterSeq(spaceId, afterSeq),
            tasksAndSessions: async (spaceId) => {
                const allTasks = (await assignments.service.list(BUNNY_AGENT_NAME, 10000)).filter((task) => task.worklineId === spaceId);
                const taskSessionIds = new Set(allTasks.map((t) => t.session.sessionId));
                const detail = sessionSystem.artifactCatalog.library.getSpace(spaceId);
                return {
                    tasks: allTasks.map((t) => ({
                        sessionId: t.session.sessionId,
                        title: t.session.title ?? '',
                        state: t.state,
                        ...(t.assignment?.completion
                            ? {
                                completionState: t.assignment.completion.state,
                                summary: t.assignment.completion.summary,
                            }
                            : {}),
                    })),
                    linkedSessions: detail.sessions
                        .filter((s) => !taskSessionIds.has(s.id))
                        .map((s) => ({
                        id: s.id,
                        sessionId: s.id,
                        title: s.title,
                        available: s.available,
                    })),
                };
            },
            publish: (refreshInput) => worklines.refreshContext(refreshInput),
        },
        model: options.briefRefresh.model,
        readPrompt: options.briefRefresh.readPrompt,
        isMainTurnActive,
        ...(options.briefRefresh.debounceMs !== undefined
            ? { debounceMs: options.briefRefresh.debounceMs }
            : {}),
        nowMs,
        warn: (error) => {
            options.telemetry?.failure({ scope: 'memory', error });
            logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Bunny space brief background refresh failed');
        },
    });
}
function isDispatchedBunnyTask(sessionSystem, sessionId) {
    const repo = sessionSystem.repositories.assignmentTasks;
    return (repo.assignerOf(sessionId) === BUNNY_AGENT_NAME ||
        repo.storedAssignerOf(sessionId) === BUNNY_AGENT_NAME);
}
function inspectOrdinaryTurnDelivery(input) {
    const { options, sessionSystem, worklines, logger, nowMs, sessionId, turnId } = input;
    if (!options.bunnyStore.hasData())
        return;
    if (!worklines.mayHaveLinkedSpace(sessionId))
        return;
    if (isDispatchedBunnyTask(sessionSystem, sessionId))
        return;
    const settledSpaceId = worklines.sessionSpace(sessionId);
    if (!settledSpaceId)
        return;
    const settledAtMs = nowMs();
    settleInBackground((async () => {
        try {
            await sessionSystem.files.ensureSessionFilesReady(sessionId);
            const delivered = readAssignmentAssets(options.db, sessionId, turnId);
            if (delivered.length === 0 || !options.bunnyStore.hasData())
                return;
            if (isDispatchedBunnyTask(sessionSystem, sessionId))
                return;
            if (!worklines.isActive(settledSpaceId))
                return;
            sessionSystem.artifactCatalog.library.recordSpaceEvent({
                spaceId: settledSpaceId,
                action: 'session.delivered',
                actor: 'user',
                payload: {
                    sessionId,
                    turnId,
                    paths: delivered.map((item) => item.path),
                },
                dedupeKey: `session.delivered:${sessionId}:${turnId}`,
                createdAtMs: settledAtMs,
            }, { touchSpace: true });
        }
        catch (error) {
            logger.warn({
                sessionId,
                turnId,
                error: error instanceof Error ? error.message : String(error),
            }, 'Failed to inspect ordinary linked session turn deliveries');
        }
    })());
}
const TERMINAL_SESSION_EVENTS = new Set(['session.finish', 'session.error', 'session.abort']);
const LINK_MUTATION_ACTIONS = new Set([
    'session.linked',
    'session.unlinked',
    'session.delivered',
    'task.moved_in',
    'task.moved_out',
    'space.merged',
    'space.split',
]);
export function wireBunnySpaceEventsAndRefresher(input) {
    const { options, sessionSystem, owners, bunny, worklines, assignments, isMainSession, logger, nowMs, } = input;
    const activeMainSessions = new Set();
    const isMainTurnActive = () => {
        for (const id of activeMainSessions) {
            const active = !owners.turnSystem.inspection || owners.turnSystem.inspection.activeTurnId(id);
            if (active)
                return true;
        }
        return false;
    };
    const briefRefresher = createBriefRefresher({
        options,
        sessionSystem,
        worklines,
        assignments,
        isMainTurnActive,
        logger,
        nowMs,
    });
    sessionSystem.artifactCatalog.library.bindRuntimeHooks({
        cancelSpaceOpenTasks: (spaceId, actor) => assignments.service.cancelTasksForSpaceSoftDelete(spaceId, actor),
        isSessionTurnActive: (sessionId) => owners.turnSystem.inspection?.activeTurnId(sessionId) !== undefined,
        ensureSessionFilesReady: (sessionId) => sessionSystem.files.ensureSessionFilesReady(sessionId),
        onTasksMoved: (sessionIds) => assignments.service.notifyTasksMoved(sessionIds),
        rewriteCronSpaceMarkers: (fromSpaceId, toSpaceId) => rewriteCronSpaceMarkers(owners.cron?.service, fromSpaceId, toSpaceId),
        restoreCronSpaceMarkers: (entries) => restoreCronSpaceMarkers(owners.cron?.service, entries),
        onSpaceSoftDeleted: (spaceId, spaceRow) => {
            briefRefresher?.onSpaceDeleted(spaceId);
            bunny.clearDeletedSpaceView(spaceId);
            input.absorbed?.drop(spaceId);
            assignments.stateView.rebuild();
            input.publishWorklineDeleted?.(spaceId, spaceRow);
        },
        onSpaceChanged: (change) => {
            if (LINK_MUTATION_ACTIONS.has(change.entry.action) &&
                worklines.isActive(change.entry.spaceId)) {
                input.publishWorklineUpdated?.(change.entry.spaceId);
            }
            briefRefresher?.notify(change);
        },
        onBunnyContextWritten: (spaceId, atMs) => {
            briefRefresher?.recordBunnyContextWrite(spaceId, Math.max(atMs, nowMs()));
        },
    });
    briefRefresher?.recoverPending();
    const unsubscribe = options.eventBus.subscribe({
        next: (event) => {
            if (event.type === 'session.start') {
                const { sessionId, agentName } = event.payload;
                if (agentName === BUNNY_AGENT_NAME &&
                    !sessionSystem.coordinatorOwnership.isAssignedTask(sessionId)) {
                    activeMainSessions.add(sessionId);
                }
                return;
            }
            if (!TERMINAL_SESSION_EVENTS.has(event.type))
                return;
            const { sessionId, turnId } = event.payload;
            if (activeMainSessions.delete(sessionId) || isMainSession(sessionId)) {
                briefRefresher?.onMainTurnSettled();
                return;
            }
            if (!turnId)
                return;
            inspectOrdinaryTurnDelivery({
                options,
                sessionSystem,
                worklines,
                logger,
                nowMs,
                sessionId,
                turnId,
            });
        },
    });
    return {
        close: async () => {
            unsubscribe();
            await briefRefresher?.stop();
        },
    };
}
//# sourceMappingURL=bunny-space-ops-composition.js.map