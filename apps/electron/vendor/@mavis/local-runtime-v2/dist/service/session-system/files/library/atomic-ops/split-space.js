import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { logger } from '../../../../../infra/logging/logger.js';
import { bunnyArtifactLibrary, bunnyAssignmentTasks, bunnySpaceLedger, bunnySpaces, bunnySpaceSessions, } from '../../../../../infra/db/schema/bunny-store.js';
import { applyStagedImportUpdatesInTx, rebindSessionsInTx, rewriteAndTrackCrons, stageItemsForSpace, } from './merge-and-split.js';
import { appendSpaceLedger, SPACE_LEDGER_COORDINATOR_ACTOR, } from './space-ledger.js';
import { commitRelocatedTaskCompletions, runActionsSafely, runUndoStack, } from './task-relocation-pending.js';
import { assertLinkableOrdinarySession, clearPendingTaskDirectoryMoves, codedCatalogError, inspectDispatchedTaskForMove, readPendingTaskDirectoryMoves, } from './task-relocation.js';
function collectTargetSessions(input) {
    const { port, sourceId, rawSessionIds, sourceLinks, seenSessions } = input;
    const taskCandidates = [];
    const ordinarySessionIds = [];
    for (const rawSid of rawSessionIds ?? []) {
        if (typeof rawSid !== 'string' || rawSid.trim().length === 0) {
            throw codedCatalogError('Each session_id in split target must be a non-empty string', 400, 'INVALID_SESSION_ID');
        }
        const sid = rawSid.trim();
        if (seenSessions.has(sid)) {
            throw codedCatalogError(`Session ${sid} is assigned to more than one split target`, 400, 'SPLIT_DUPLICATE_SESSION', { sessionId: sid });
        }
        if (!sourceLinks.has(sid)) {
            throw codedCatalogError(`Session ${sid} does not belong to source space ${sourceId}`, 400, 'SPLIT_SESSION_NOT_IN_SOURCE', { sessionId: sid, sourceSpaceId: sourceId });
        }
        seenSessions.add(sid);
        if (port.assignedSessionIds.has(sid)) {
            taskCandidates.push(inspectDispatchedTaskForMove({
                db: port.db,
                bunnyDb: port.bunnyDb,
                dataDir: port.dataDir,
                sessionId: sid,
                activeSpaceIds: port.activeSpaceIds,
                isSessionTurnActive: port.isSessionTurnActive,
            }));
        }
        else {
            assertLinkableOrdinarySession(port.db, port.bunnyDb, sid, port.rootAgents);
            ordinarySessionIds.push(sid);
        }
    }
    return { taskCandidates, ordinarySessionIds };
}
function collectTargetImports(input) {
    const { sourceId, rawImportIds, importByIdOrKey, seenImports } = input;
    const importsToMove = [];
    for (const rawImpId of rawImportIds ?? []) {
        if (typeof rawImpId !== 'string' || rawImpId.trim().length === 0) {
            throw codedCatalogError('Each import_id in split target must be a non-empty string', 400, 'INVALID_IMPORT_ID');
        }
        const impKey = rawImpId.trim();
        const impRow = importByIdOrKey.get(impKey);
        if (!impRow) {
            throw codedCatalogError(`Imported material ${impKey} does not belong to source space ${sourceId}`, 400, 'SPLIT_IMPORT_NOT_IN_SOURCE', { importId: impKey, sourceSpaceId: sourceId });
        }
        if (seenImports.has(impRow.id)) {
            throw codedCatalogError(`Imported material ${impKey} is assigned to more than one split target`, 400, 'SPLIT_DUPLICATE_IMPORT', { importId: impKey });
        }
        seenImports.add(impRow.id);
        importsToMove.push(impRow);
    }
    return importsToMove;
}
function assertNoUnallocatedOpenTasks(bunnyDb, sourceId, sourceLinks, seenSessions) {
    const sourceSessionList = [...sourceLinks];
    if (sourceSessionList.length === 0)
        return;
    const unallocatedOpenTasks = bunnyDb
        .select({
        sessionId: bunnyAssignmentTasks.sessionId,
        completionState: bunnyAssignmentTasks.completionState,
    })
        .from(bunnyAssignmentTasks)
        .where(inArray(bunnyAssignmentTasks.sessionId, sourceSessionList))
        .all()
        .filter((t) => t.completionState === null && !seenSessions.has(t.sessionId))
        .map((t) => t.sessionId);
    if (unallocatedOpenTasks.length > 0) {
        throw codedCatalogError(`Cannot delete source space ${sourceId} while unfinished tasks remain unallocated: ${unallocatedOpenTasks.join(', ')}`, 409, 'SPLIT_SOURCE_HAS_UNALLOCATED_TASKS', { sourceSpaceId: sourceId, unallocatedSessionIds: unallocatedOpenTasks });
    }
}
function buildSourceUpdateInput(source, deleteSource, sourceName, sourceGoal) {
    if (deleteSource)
        return undefined;
    if (sourceName === undefined && sourceGoal === undefined)
        return undefined;
    return {
        id: source.id,
        name: sourceName ?? source.name,
        objective: sourceGoal ?? source.objective,
    };
}
function loadSourceImportLookup(bunnyDb, sourceId) {
    const sourceImports = bunnyDb
        .select()
        .from(bunnyArtifactLibrary)
        .where(eq(bunnyArtifactLibrary.spaceId, sourceId))
        .all();
    const importByIdOrKey = new Map();
    for (const imp of sourceImports) {
        importByIdOrKey.set(imp.id, imp);
        importByIdOrKey.set(imp.assetKey, imp);
    }
    return importByIdOrKey;
}
function prepareSplitTargetsSync(input) {
    const { port, source, targets, deleteSource, sourceName, sourceGoal } = input;
    const sourceLinks = new Set(port.bunnyDb
        .select({ sessionId: bunnySpaceSessions.sessionId })
        .from(bunnySpaceSessions)
        .where(eq(bunnySpaceSessions.spaceId, source.id))
        .all()
        .map((r) => r.sessionId));
    const importByIdOrKey = loadSourceImportLookup(port.bunnyDb, source.id);
    const seenSessions = new Set();
    const seenImports = new Set();
    const seenTargetNames = new Set();
    const ignoreForNameCollision = deleteSource ? new Set([source.id]) : new Set();
    const preparedTargets = targets.map((target) => {
        const trimmedName = target.name.trim();
        if (seenTargetNames.has(trimmedName)) {
            throw codedCatalogError(`Duplicate split target name: ${trimmedName}`, 409, 'WORKLINE_ALREADY_EXISTS');
        }
        seenTargetNames.add(trimmedName);
        const saveInput = {
            name: trimmedName,
            objective: target.goal ?? '',
            projects: target.projects ?? [...source.projects],
        };
        const { taskCandidates, ordinarySessionIds } = collectTargetSessions({
            port,
            sourceId: source.id,
            rawSessionIds: target.sessionIds,
            sourceLinks,
            seenSessions,
        });
        const importsToMove = collectTargetImports({
            sourceId: source.id,
            rawImportIds: target.importIds,
            importByIdOrKey,
            seenImports,
        });
        return { saveInput, taskCandidates, ordinarySessionIds, importsToMove };
    });
    if (deleteSource) {
        assertNoUnallocatedOpenTasks(port.bunnyDb, source.id, sourceLinks, seenSessions);
    }
    const sourceUpdateInput = buildSourceUpdateInput(source, deleteSource, sourceName, sourceGoal);
    if (sourceUpdateInput && seenTargetNames.has(sourceUpdateInput.name.trim())) {
        throw codedCatalogError(`Source space name collides with split target: ${sourceUpdateInput.name.trim()}`, 409, 'WORKLINE_ALREADY_EXISTS');
    }
    return { preparedTargets, sourceUpdateInput, ignoreForNameCollision };
}
async function reviewSplitTargets(input) {
    const { port, preparedTargets, sourceUpdateInput, ignoreForNameCollision } = input;
    if (sourceUpdateInput) {
        await port.validateAndReviewSpace(sourceUpdateInput);
    }
    for (const prepared of preparedTargets) {
        await port.validateAndReviewSpace(prepared.saveInput, ignoreForNameCollision);
    }
}
function hasPendingMoveUnderDirectory(bunnyDb, targetDir) {
    const pending = readPendingTaskDirectoryMoves(bunnyDb);
    const prefix = `${targetDir}${path.sep}`;
    return Object.values(pending).some((entry) => (entry.toDir === targetDir || entry.toDir.startsWith(prefix)) && existsSync(entry.toDir));
}
async function stageSplitTarget(input) {
    const { port, sourceId, prepared, actor, ignoreForNameCollision, undos, afterCommit, onTargetStaged, } = input;
    const created = await port.saveSpaceInternal(prepared.saveInput, {
        actor,
        ignoreSpaceIds: ignoreForNameCollision,
    });
    const newId = created.space.id;
    onTargetStaged(newId);
    const targetDir = port.directoryOf(newId);
    const unrestoredTaskIds = new Set();
    undos.push(async () => {
        port.bunnyDb.transaction((tx) => {
            rebindSessionsInTx(tx, [...prepared.taskCandidates.map((t) => t.sessionId), ...prepared.ordinarySessionIds], sourceId, port.nowMs);
            tx.delete(bunnySpaceLedger).where(eq(bunnySpaceLedger.spaceId, newId)).run();
            tx.delete(bunnySpaces).where(eq(bunnySpaces.id, newId)).run();
        });
        if (unrestoredTaskIds.size > 0 || hasPendingMoveUnderDirectory(port.bunnyDb, targetDir)) {
            logger.warn({
                spaceId: newId,
                sourceSpaceId: sourceId,
                targetDir,
                unrestoredTaskIds: [...unrestoredTaskIds],
            }, 'Preserved split target directory after task rollback failure so task deliverables and pending move metadata survive for reconciliation');
            return;
        }
        await rm(targetDir, { recursive: true, force: true });
    });
    const { movedTasks, movedImports, stagedImports } = await stageItemsForSpace({
        port,
        targetSpaceId: newId,
        targetSpaceDir: targetDir,
        tasks: prepared.taskCandidates,
        imports: prepared.importsToMove,
        undos,
        afterCommit,
        onTaskUndoError: (sessionId) => {
            unrestoredTaskIds.add(sessionId);
        },
    });
    return {
        space: created.space,
        movedTaskIds: movedTasks,
        movedSessionIds: [...prepared.ordinarySessionIds],
        movedImportIds: movedImports,
        stagedImports,
    };
}
function commitSplitTablesInTx(input) {
    const { tx, port, sourceId, sourceSnapshot, deleteSource, stagedTargets, allMovedTaskIds, rewrittenCronIds, actor, nowMs, } = input;
    if (deleteSource) {
        const allocated = new Set(stagedTargets.flatMap((t) => [...t.movedTaskIds, ...t.movedSessionIds]));
        const latestSourceLinks = new Set(tx
            .select({ sessionId: bunnySpaceSessions.sessionId })
            .from(bunnySpaceSessions)
            .where(eq(bunnySpaceSessions.spaceId, sourceId))
            .all()
            .map((r) => r.sessionId));
        assertNoUnallocatedOpenTasks(tx, sourceId, latestSourceLinks, allocated);
    }
    const targetLedgers = [];
    for (const staged of stagedTargets) {
        commitRelocatedTaskCompletions(tx, staged.movedTaskIds, nowMs);
        applyStagedImportUpdatesInTx(tx, staged.stagedImports);
        rebindSessionsInTx(tx, [...staged.movedTaskIds, ...staged.movedSessionIds], staged.space.id, nowMs);
        targetLedgers.push(appendSpaceLedger(tx, {
            spaceId: staged.space.id,
            action: 'space.split',
            actor,
            payload: {
                role: 'target',
                sourceSpaceId: sourceId,
                movedTaskIds: staged.movedTaskIds,
                movedSessionIds: staged.movedSessionIds,
                movedImportIds: staged.movedImportIds,
                sourceContextSnapshots: [sourceSnapshot],
            },
            createdAtMs: nowMs,
        }).entry);
    }
    const sourceLedger = appendSpaceLedger(tx, {
        spaceId: sourceId,
        action: 'space.split',
        actor,
        payload: {
            role: 'source',
            deleteSource,
            targetSpaceIds: stagedTargets.map((t) => t.space.id),
            movedTaskIds: allMovedTaskIds,
            movedSessionIds: stagedTargets.flatMap((t) => t.movedSessionIds),
            movedImportIds: stagedTargets.flatMap((t) => t.movedImportIds),
            ...(rewrittenCronIds.length > 0 ? { movedCronIds: rewrittenCronIds } : {}),
        },
        createdAtMs: nowMs,
    }).entry;
    if (deleteSource) {
        port.softDeleteSpaceRow(tx, sourceId, nowMs);
    }
    return { targetLedgers, sourceLedger };
}
async function finalizeSplitCommit(input) {
    const { port, source, sourceSnapshot, deleteSource, sourceUpdateInput, stagedTargets, allMovedTaskIds, actor, undos, releaseStagedTargets, } = input;
    const firstTarget = stagedTargets[0];
    const rewrittenCronIds = deleteSource && stagedTargets.length === 1 && firstTarget
        ? await rewriteAndTrackCrons(port, source.id, firstTarget.space.id, undos)
        : [];
    let targetLedgers = [];
    let sourceLedger;
    let updatedSourceSpace;
    if (!deleteSource && sourceUpdateInput) {
        const saved = await port.saveSpaceInternal(sourceUpdateInput, {
            actor,
            lockAlreadyHeld: true,
            afterUpsertInTx: (tx, txNowMs) => {
                const res = commitSplitTablesInTx({
                    tx,
                    port,
                    sourceId: source.id,
                    sourceSnapshot,
                    deleteSource: false,
                    stagedTargets,
                    allMovedTaskIds,
                    rewrittenCronIds,
                    actor,
                    nowMs: txNowMs,
                });
                targetLedgers = res.targetLedgers;
                sourceLedger = res.sourceLedger;
            },
        });
        releaseStagedTargets();
        updatedSourceSpace = port.summarySpaceOf(source.id) ?? saved.space;
    }
    else {
        port.bunnyDb.transaction((tx) => {
            const res = commitSplitTablesInTx({
                tx,
                port,
                sourceId: source.id,
                sourceSnapshot,
                deleteSource,
                stagedTargets,
                allMovedTaskIds,
                rewrittenCronIds,
                actor,
                nowMs: port.nowMs,
            });
            targetLedgers = res.targetLedgers;
            sourceLedger = res.sourceLedger;
        });
        releaseStagedTargets();
        if (!deleteSource) {
            updatedSourceSpace = port.summarySpaceOf(source.id);
        }
    }
    const committedTargets = stagedTargets.map((staged, idx) => ({
        space: port.summarySpaceOf(staged.space.id) ?? staged.space,
        movedTaskIds: staged.movedTaskIds,
        movedSessionIds: staged.movedSessionIds,
        movedImportIds: staged.movedImportIds,
        ledger: targetLedgers[idx],
    }));
    return {
        committedTargets,
        sourceLedger: sourceLedger,
        ...(updatedSourceSpace ? { updatedSourceSpace } : {}),
        rewrittenCronIds,
    };
}
export async function executeSplitSpace(port, input) {
    const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
    const deleteSource = input.deleteSource === true;
    const source = port.requireSpace(input.sourceSpaceId);
    if (input.targets.length === 0) {
        throw codedCatalogError('At least one split target is required', 400, 'EMPTY_SPLIT_TARGETS');
    }
    const { preparedTargets, sourceUpdateInput, ignoreForNameCollision } = prepareSplitTargetsSync({
        port,
        source,
        targets: input.targets,
        deleteSource,
        sourceName: input.sourceName,
        sourceGoal: input.sourceGoal,
    });
    const sourceSnapshot = {
        spaceId: source.id,
        name: source.name,
        goal: source.objective,
        summary: port.readContextSummary(source.id),
    };
    const releaseRetiring = deleteSource ? port.markRetiringSpaces?.([source.id]) : undefined;
    const stagingReleasers = [];
    const releaseStagedTargets = () => {
        while (stagingReleasers.length > 0)
            stagingReleasers.pop()?.();
    };
    const stagedTargets = [];
    const allMovedTaskIds = [];
    const undos = [];
    const afterCommit = [];
    let finalized;
    try {
        await reviewSplitTargets({
            port,
            preparedTargets,
            sourceUpdateInput,
            ignoreForNameCollision,
        });
        for (const prepared of preparedTargets) {
            const staged = await stageSplitTarget({
                port,
                sourceId: source.id,
                prepared,
                actor,
                ignoreForNameCollision,
                undos,
                afterCommit,
                onTargetStaged: (newId) => {
                    const release = port.markStagingSpaces?.([newId]);
                    if (release)
                        stagingReleasers.push(release);
                },
            });
            stagedTargets.push(staged);
            allMovedTaskIds.push(...staged.movedTaskIds);
        }
        finalized = await finalizeSplitCommit({
            port,
            source,
            sourceSnapshot,
            deleteSource,
            sourceUpdateInput,
            stagedTargets,
            allMovedTaskIds,
            actor,
            undos,
            releaseStagedTargets,
        });
    }
    catch (error) {
        await runUndoStack(undos, 'split-space-rollback');
        throw error;
    }
    finally {
        releaseStagedTargets();
        releaseRetiring?.();
    }
    clearPendingTaskDirectoryMoves(port.bunnyDb, allMovedTaskIds);
    await runActionsSafely(afterCommit);
    if (deleteSource) {
        await port.mirrorDeleted(source.id);
        port.onSpaceSoftDeleted?.(source.id, {
            ...source,
            deletedAtMs: port.nowMs,
            updatedAtMs: port.nowMs,
        });
    }
    else {
        port.emitSpaceChanged(finalized.sourceLedger, false, [sourceSnapshot]);
    }
    await port.onTasksMoved?.(allMovedTaskIds);
    for (const target of finalized.committedTargets) {
        port.emitSpaceChanged(target.ledger, false, [sourceSnapshot]);
    }
    return {
        sourceSpaceId: source.id,
        sourceDeleted: deleteSource,
        ...(finalized.updatedSourceSpace ? { sourceSpace: finalized.updatedSourceSpace } : {}),
        targets: finalized.committedTargets.map((t) => ({
            space: t.space,
            movedTaskIds: t.movedTaskIds,
            movedSessionIds: t.movedSessionIds,
            movedImportIds: t.movedImportIds,
        })),
        ...(finalized.rewrittenCronIds.length > 0 ? { movedCronIds: finalized.rewrittenCronIds } : {}),
    };
}
//# sourceMappingURL=split-space.js.map