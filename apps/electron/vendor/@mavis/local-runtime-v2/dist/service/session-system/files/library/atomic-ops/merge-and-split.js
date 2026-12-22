import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { bunnyArtifactLibrary, bunnyAssignmentTasks, bunnySpaces, bunnySpaceSessions, } from '../../../../../infra/db/schema/bunny-store.js';
import { SPACE_ARTIFACTS_DIR, resolveSpaceImportsDir } from '../space-directory.js';
import { appendSpaceLedger, SPACE_LEDGER_COORDINATOR_ACTOR, } from './space-ledger.js';
import { commitRelocatedTaskCompletions, runActionsSafely, runUndoStack, } from './task-relocation-pending.js';
import { clearPendingTaskDirectoryMoves, codedCatalogError, formatFreeEntryName, inspectDispatchedTaskForMove, MAX_FREE_ENTRY_COPIES, relocateDispatchedTaskBatch, } from './task-relocation.js';
function pickFreeMissingImportPath(directory, name, reservedPaths) {
    for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
        const candidate = formatFreeEntryName(name, copy);
        const filePath = path.join(directory, candidate);
        if (existsSync(filePath) || reservedPaths.has(filePath))
            continue;
        reservedPaths.add(filePath);
        return { name: candidate, filePath };
    }
    throw codedCatalogError('Too many files with this name', 409, 'ENTRY_CONFLICT');
}
async function stageExistingSpaceImportCopy(input) {
    const { row, targetSpaceId, targetSpaceDir, writeUnderFreeName, nowMs, undos, afterCommit } = input;
    const importsFolder = resolveSpaceImportsDir(targetSpaceDir);
    const targetImportsDir = path.join(targetSpaceDir, SPACE_ARTIFACTS_DIR, importsFolder);
    await mkdir(targetImportsDir, { recursive: true });
    const data = await readFile(row.path);
    const written = await writeUnderFreeName(targetImportsDir, row.name, data);
    undos.push(async () => {
        if (written.filePath !== row.path)
            await rm(written.filePath, { force: true });
    });
    if (written.filePath !== row.path) {
        afterCommit.push(() => rm(row.path, { force: true }));
    }
    return {
        id: row.id,
        targetSpaceId,
        name: written.name,
        path: written.filePath,
        workspaceDir: targetImportsDir,
        updatedAtMs: nowMs,
    };
}
async function stageMissingSpaceImportRecord(input) {
    const { row, targetSpaceId, targetSpaceDir, nowMs, reservedMissingPaths } = input;
    const importsFolder = resolveSpaceImportsDir(targetSpaceDir);
    const targetImportsDir = path.join(targetSpaceDir, SPACE_ARTIFACTS_DIR, importsFolder);
    await mkdir(targetImportsDir, { recursive: true });
    const free = pickFreeMissingImportPath(targetImportsDir, row.name, reservedMissingPaths);
    return {
        id: row.id,
        targetSpaceId,
        name: free.name,
        path: free.filePath,
        workspaceDir: targetImportsDir,
        updatedAtMs: nowMs,
    };
}
async function stageImportsBatchForTarget(input) {
    const { imports, targetSpaceId, targetSpaceDir, writeUnderFreeName, nowMs, undos, afterCommit, reservedMissingPaths, } = input;
    const byId = new Map();
    const missing = [];
    for (const row of imports) {
        if (existsSync(row.path)) {
            byId.set(row.id, await stageExistingSpaceImportCopy({
                row,
                targetSpaceId,
                targetSpaceDir,
                writeUnderFreeName,
                nowMs,
                undos,
                afterCommit,
            }));
        }
        else {
            missing.push(row);
        }
    }
    for (const row of missing) {
        byId.set(row.id, await stageMissingSpaceImportRecord({
            row,
            targetSpaceId,
            targetSpaceDir,
            nowMs,
            reservedMissingPaths,
        }));
    }
    return imports.map((row) => byId.get(row.id));
}
export function applyStagedImportUpdatesInTx(tx, updates) {
    for (const update of updates) {
        tx.update(bunnyArtifactLibrary)
            .set({
            spaceId: update.targetSpaceId,
            name: update.name,
            path: update.path,
            workspaceDir: update.workspaceDir,
            updatedAtMs: update.updatedAtMs,
        })
            .where(eq(bunnyArtifactLibrary.id, update.id))
            .run();
    }
}
export async function rewriteAndTrackCrons(port, fromSpaceId, toSpaceId, undos) {
    const rewrite = port.rewriteCronSpaceMarkers;
    if (!rewrite)
        return [];
    const raw = await rewrite(fromSpaceId, toSpaceId);
    const cronIds = [];
    const restores = [];
    for (const item of raw) {
        if (typeof item === 'string') {
            cronIds.push(item);
        }
        else {
            cronIds.push(item.cronId);
            restores.push(item);
        }
    }
    if (restores.length > 0 && port.restoreCronSpaceMarkers) {
        const restore = port.restoreCronSpaceMarkers;
        undos.push(async () => {
            await restore(restores);
        });
    }
    else if (cronIds.length > 0 && restores.length === 0) {
        undos.push(async () => {
            await rewrite(toSpaceId, fromSpaceId);
        });
    }
    return cronIds;
}
function buildSourceMergePlan(port, source) {
    const links = port.bunnyDb
        .select({ sessionId: bunnySpaceSessions.sessionId })
        .from(bunnySpaceSessions)
        .where(eq(bunnySpaceSessions.spaceId, source.id))
        .all()
        .map((r) => r.sessionId);
    const taskCandidates = [];
    const ordinarySessionIds = [];
    for (const sessionId of links) {
        if (port.assignedSessionIds.has(sessionId)) {
            taskCandidates.push(inspectDispatchedTaskForMove({
                db: port.db,
                bunnyDb: port.bunnyDb,
                dataDir: port.dataDir,
                sessionId,
                activeSpaceIds: port.activeSpaceIds,
                isSessionTurnActive: port.isSessionTurnActive,
            }));
        }
        else {
            ordinarySessionIds.push(sessionId);
        }
    }
    const imports = port.bunnyDb
        .select()
        .from(bunnyArtifactLibrary)
        .where(eq(bunnyArtifactLibrary.spaceId, source.id))
        .all();
    return { source, taskCandidates, ordinarySessionIds, imports };
}
export async function stageItemsForSpace(input) {
    const { port, targetSpaceId, targetSpaceDir, tasks, imports, undos, afterCommit, onTaskUndoError, } = input;
    const movedImports = [];
    const movedTasks = await relocateDispatchedTaskBatch({
        db: port.db,
        bunnyDb: port.bunnyDb,
        dataDir: port.dataDir,
        candidates: tasks,
        targetSpaceId,
        isSessionTurnActive: port.isSessionTurnActive,
        ensureSessionFilesReady: port.ensureSessionFilesReady,
        nowMs: port.nowMs,
        undos,
        onUndoError: onTaskUndoError,
    });
    const stagedImports = await stageImportsBatchForTarget({
        imports,
        targetSpaceId,
        targetSpaceDir,
        writeUnderFreeName: port.writeUnderFreeName,
        nowMs: port.nowMs,
        undos,
        afterCommit,
        reservedMissingPaths: new Set(),
    });
    for (const staged of stagedImports)
        movedImports.push(staged.id);
    return { movedTasks, movedImports, stagedImports };
}
export function rebindSessionsInTx(tx, sessionIds, targetSpaceId, nowMs) {
    for (const sessionId of sessionIds) {
        tx.insert(bunnySpaceSessions)
            .values({ sessionId, spaceId: targetSpaceId, createdAtMs: nowMs })
            .onConflictDoUpdate({
            target: bunnySpaceSessions.sessionId,
            set: { spaceId: targetSpaceId },
        })
            .run();
    }
}
async function executeAtomicMergeCommit(input) {
    const { port, perSourcePlan, sourceIds, sourceSet, sourceSnapshots, targetId, targetSaveInput, actor, } = input;
    const targetSpaceDir = port.directoryOf(targetId);
    const allMovedTaskIds = [];
    const allMovedOrdinaryIds = [];
    const allMovedImportIds = [];
    const allMovedCronIds = [];
    const stagedSources = [];
    const undos = [];
    const afterCommit = [];
    let targetLedger;
    let savedTargetSpace;
    try {
        const perSourceTasks = [];
        for (const plan of perSourcePlan) {
            const movedTasks = await relocateDispatchedTaskBatch({
                db: port.db,
                bunnyDb: port.bunnyDb,
                dataDir: port.dataDir,
                candidates: plan.taskCandidates,
                targetSpaceId: targetId,
                isSessionTurnActive: port.isSessionTurnActive,
                ensureSessionFilesReady: port.ensureSessionFilesReady,
                nowMs: port.nowMs,
                undos,
            });
            perSourceTasks.push(movedTasks);
        }
        const combinedImports = perSourcePlan.flatMap((plan) => plan.imports);
        const allStagedImports = await stageImportsBatchForTarget({
            imports: combinedImports,
            targetSpaceId: targetId,
            targetSpaceDir,
            writeUnderFreeName: port.writeUnderFreeName,
            nowMs: port.nowMs,
            undos,
            afterCommit,
            reservedMissingPaths: new Set(),
        });
        const stagedImportById = new Map(allStagedImports.map((u) => [u.id, u]));
        for (let idx = 0; idx < perSourcePlan.length; idx += 1) {
            const plan = perSourcePlan[idx];
            const movedTasks = perSourceTasks[idx];
            const movedImports = plan.imports.map((imp) => stagedImportById.get(imp.id).id);
            const rewrittenCrons = await rewriteAndTrackCrons(port, plan.source.id, targetId, undos);
            stagedSources.push({ plan, movedTasks, movedImports, rewrittenCrons });
            allMovedTaskIds.push(...movedTasks);
            allMovedImportIds.push(...movedImports);
            allMovedCronIds.push(...rewrittenCrons);
        }
        const saved = await port.saveSpaceInternal(targetSaveInput, {
            actor,
            ignoreSpaceIds: sourceSet,
            lockAlreadyHeld: true,
            afterUpsertInTx: (tx, txNowMs) => {
                applyStagedImportUpdatesInTx(tx, allStagedImports);
                allMovedOrdinaryIds.length = 0;
                for (const staged of stagedSources) {
                    const movedTaskSet = new Set(staged.movedTasks);
                    const currentLinks = tx
                        .select({ sessionId: bunnySpaceSessions.sessionId })
                        .from(bunnySpaceSessions)
                        .where(eq(bunnySpaceSessions.spaceId, staged.plan.source.id))
                        .all()
                        .map((r) => r.sessionId);
                    const ordinarySet = new Set(staged.plan.ordinarySessionIds);
                    for (const sid of currentLinks) {
                        if (movedTaskSet.has(sid))
                            continue;
                        const isTask = port.assignedSessionIds.has(sid) ||
                            Boolean(tx
                                .select({ taskId: bunnyAssignmentTasks.taskId })
                                .from(bunnyAssignmentTasks)
                                .where(eq(bunnyAssignmentTasks.sessionId, sid))
                                .get());
                        if (isTask) {
                            throw codedCatalogError(`Source space ${staged.plan.source.id} received a new task concurrently during merge`, 409, 'SPACE_CONCURRENT_MODIFICATION');
                        }
                        ordinarySet.add(sid);
                    }
                    commitRelocatedTaskCompletions(tx, staged.movedTasks, txNowMs);
                    const finalOrdinaryForSource = [...ordinarySet];
                    allMovedOrdinaryIds.push(...finalOrdinaryForSource);
                    rebindSessionsInTx(tx, [...staged.movedTasks, ...finalOrdinaryForSource], targetId, txNowMs);
                    appendSpaceLedger(tx, {
                        spaceId: staged.plan.source.id,
                        action: 'space.merged',
                        actor,
                        payload: {
                            role: 'source',
                            targetSpaceId: targetId,
                            movedTaskIds: staged.movedTasks,
                            movedSessionIds: finalOrdinaryForSource,
                            movedImportIds: staged.movedImports,
                            ...(staged.rewrittenCrons.length > 0 ? { movedCronIds: staged.rewrittenCrons } : {}),
                        },
                        createdAtMs: txNowMs,
                    });
                    port.softDeleteSpaceRow(tx, staged.plan.source.id, txNowMs);
                }
                targetLedger = appendSpaceLedger(tx, {
                    spaceId: targetId,
                    action: 'space.merged',
                    actor,
                    payload: {
                        role: 'target',
                        sourceSpaceIds: sourceIds,
                        movedTaskIds: allMovedTaskIds,
                        movedSessionIds: allMovedOrdinaryIds,
                        movedImportIds: allMovedImportIds,
                        movedCronIds: allMovedCronIds,
                        sourceContextSnapshots: sourceSnapshots,
                    },
                    createdAtMs: txNowMs,
                }).entry;
            },
        });
        savedTargetSpace = port.summarySpaceOf(targetId) ?? saved.space;
    }
    catch (error) {
        await runUndoStack(undos);
        throw error;
    }
    clearPendingTaskDirectoryMoves(port.bunnyDb, allMovedTaskIds);
    await runActionsSafely(afterCommit);
    for (const staged of stagedSources) {
        await port.mirrorDeleted(staged.plan.source.id);
        port.onSpaceSoftDeleted?.(staged.plan.source.id, {
            ...staged.plan.source,
            deletedAtMs: port.nowMs,
            updatedAtMs: port.nowMs,
        });
    }
    return {
        savedTargetSpace: savedTargetSpace,
        targetLedger: targetLedger,
        allMovedTaskIds,
        allMovedOrdinaryIds,
        allMovedImportIds,
        allMovedCronIds,
    };
}
export async function executeMergeSpaces(port, input) {
    const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
    if (input.sourceSpaceIds.length === 0) {
        throw codedCatalogError('At least one source_space_id is required', 400, 'EMPTY_SOURCE_SPACES');
    }
    const sourceIds = [
        ...new Set(input.sourceSpaceIds.map((rawId) => {
            if (typeof rawId !== 'string' || rawId.trim().length === 0) {
                throw codedCatalogError('Each source_space_id must be a non-empty string', 400, 'INVALID_SPACE_ID');
            }
            return rawId.trim();
        })),
    ];
    const targetIdTrimmed = input.targetSpaceId.trim();
    if (!targetIdTrimmed) {
        throw codedCatalogError('target_space_id must be a non-empty string', 400, 'INVALID_SPACE_ID');
    }
    const target = port.requireSpace(targetIdTrimmed);
    if (sourceIds.includes(target.id)) {
        throw codedCatalogError('target_space_id must not appear in source_space_ids', 400, 'MERGE_TARGET_IN_SOURCES');
    }
    const sourceSpaces = sourceIds.map((id) => port.requireSpace(id));
    const sourceSet = new Set(sourceIds);
    const sourceSnapshots = sourceSpaces.map((space) => ({
        spaceId: space.id,
        name: space.name,
        goal: space.objective,
        summary: port.readContextSummary(space.id),
    }));
    const perSourcePlan = sourceSpaces.map((source) => buildSourceMergePlan(port, source));
    const mergedProjects = input.projects ?? [
        ...new Set([...target.projects, ...sourceSpaces.flatMap((s) => s.projects)]),
    ];
    const targetSaveInput = {
        id: target.id,
        name: input.name ?? target.name,
        objective: input.goal !== undefined ? input.goal : target.objective,
        projects: mergedProjects,
    };
    const releaseRetiring = port.markRetiringSpaces?.(sourceIds);
    let committed;
    try {
        await port.validateAndReviewSpace(targetSaveInput, sourceSet);
        committed = await executeAtomicMergeCommit({
            port,
            perSourcePlan,
            sourceIds,
            sourceSet,
            targetId: target.id,
            targetSaveInput,
            actor,
            sourceSnapshots,
        });
    }
    finally {
        releaseRetiring?.();
    }
    await port.onTasksMoved?.(committed.allMovedTaskIds);
    port.emitSpaceChanged(committed.targetLedger, false, sourceSnapshots);
    return {
        space: committed.savedTargetSpace,
        mergedSourceSpaceIds: sourceIds,
        movedTaskIds: committed.allMovedTaskIds,
        movedSessionIds: committed.allMovedOrdinaryIds,
        movedImportIds: committed.allMovedImportIds,
        movedCronIds: committed.allMovedCronIds,
    };
}
//# sourceMappingURL=merge-and-split.js.map