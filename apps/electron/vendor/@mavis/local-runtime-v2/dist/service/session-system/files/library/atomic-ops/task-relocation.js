import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { clearPendingTaskDirectoryMoves, collectSessionsSharingTaskDirectory, commitRelocatedTaskCompletions, tryRealpathSync, readPendingTaskDirectoryMoves, recordPendingTaskDirectoryMove, runUndoStack, } from './task-relocation-pending.js';
import { bunnyAssignmentTasks, bunnySpaceSessions, } from '../../../../../infra/db/schema/bunny-store.js';
import { sessionAssets } from '../../../../../infra/db/schema/messages.js';
import { sessionFileSyncs } from '../../../../../infra/db/schema/session-file-sync.js';
import { sessions } from '../../../../../infra/db/schema/sessions.js';
import { assertLinkableOrdinarySession, executeLinkOrdinarySession, executeUnlinkOrdinarySession, } from './ordinary-session-links.js';
import { markAssetIndexCurrent, reconcileForkDisplayAssets, } from '../../repo/fork-copy-projection.js';
import { isRemoteAssignment } from '../../../assignment-tasks/repo/contract.js';
import { ArtifactCatalogError, codedCatalogError } from '../errors.js';
import { SPACE_ARTIFACTS_DIR, resolveSpaceDirectory } from '../space-directory.js';
import { appendSpaceLedger, relocatePathPrefix, SPACE_LEDGER_COORDINATOR_ACTOR, } from './space-ledger.js';
export function readOpenDispatchedTaskIdsInSpace(bunnyDb, spaceId) {
    const linkedIds = bunnyDb
        .select({ sessionId: bunnySpaceSessions.sessionId })
        .from(bunnySpaceSessions)
        .where(eq(bunnySpaceSessions.spaceId, spaceId))
        .all()
        .map((row) => row.sessionId);
    if (linkedIds.length === 0)
        return [];
    return bunnyDb
        .select({
        sessionId: bunnyAssignmentTasks.sessionId,
        completionState: bunnyAssignmentTasks.completionState,
    })
        .from(bunnyAssignmentTasks)
        .where(inArray(bunnyAssignmentTasks.sessionId, linkedIds))
        .all()
        .filter((row) => row.completionState === null)
        .map((row) => row.sessionId);
}
export { codedCatalogError };
export { assertLinkableOrdinarySession };
async function tryRealpathAsync(target) {
    try {
        return await realpath(target);
    }
    catch {
        return undefined;
    }
}
function directArtifactsChild(workspaceDir, artifactsDir, canonicalArtifactsDir) {
    const rel = path.relative(artifactsDir, workspaceDir);
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel))
        return undefined;
    const entry = rel.split(/[\\/]/u)[0];
    return entry ? path.join(canonicalArtifactsDir, entry) : undefined;
}
export function resolveOwnedTaskDirectory(workspaceDir, sourceArtifactsDir) {
    if (!workspaceDir)
        return undefined;
    const direct = directArtifactsChild(workspaceDir, sourceArtifactsDir, sourceArtifactsDir);
    if (direct)
        return direct;
    const realWorkspace = tryRealpathSync(workspaceDir);
    const realArtifacts = tryRealpathSync(sourceArtifactsDir);
    if (!realWorkspace || !realArtifacts)
        return undefined;
    return directArtifactsChild(realWorkspace, realArtifacts, sourceArtifactsDir);
}
function extractRemoteTaskTitle(executorViewJson) {
    if (!executorViewJson)
        return undefined;
    try {
        const parsed = JSON.parse(executorViewJson);
        const raw = typeof parsed.title === 'string' ? parsed.title : parsed.session?.title;
        return typeof raw === 'string' ? raw.trim() || undefined : undefined;
    }
    catch {
        return undefined;
    }
}
function requireDispatchedTaskSession(db, bunnyDb, sessionId) {
    const task = bunnyDb
        .select()
        .from(bunnyAssignmentTasks)
        .where(eq(bunnyAssignmentTasks.sessionId, sessionId))
        .get();
    // SSH tasks only move coordinator-owned links; their workspace belongs to the executor.
    if (task && isRemoteAssignment(task)) {
        return {
            session: undefined,
            title: extractRemoteTaskTitle(task.executorViewJson),
        };
    }
    const session = db
        .select()
        .from(sessions)
        .where(and(eq(sessions.sessionId, sessionId), eq(sessions.columnarVersion, 3)))
        .get();
    if (!task && session) {
        throw codedCatalogError(`Session ${sessionId} is an ordinary conversation; use bunny_task_space_link_session instead`, 400, 'SESSION_NOT_ASSIGNMENT_TASK', { sessionId });
    }
    if (!task || !session) {
        throw codedCatalogError(`Task session not found: ${sessionId}`, 404, 'SESSION_NOT_FOUND', {
            sessionId,
        });
    }
    return {
        session,
        title: session.title?.trim() || undefined,
    };
}
export function isTaskTurnRunning(session, isSessionTurnActive) {
    return (isSessionTurnActive?.(session.sessionId) === true ||
        session.status === 'started' ||
        session.status === 'running');
}
export const MAX_FREE_ENTRY_COPIES = 999;
function resolveEntryExtension(name, explicitExt) {
    if (explicitExt !== undefined) {
        return name.endsWith(explicitExt) ? explicitExt : '';
    }
    return path.extname(name);
}
export function formatFreeEntryName(name, copy, explicitExt) {
    if (copy === 0)
        return name;
    const ext = resolveEntryExtension(name, explicitExt);
    const stem = ext ? name.slice(0, name.length - ext.length) : name;
    return `${stem} (${copy})${ext}`;
}
function freeEntryNameTooLongError(copy) {
    return new ArtifactCatalogError(copy === 0
        ? 'File name is too long for the file system'
        : `File name is too long to add the " (${copy})" that a same-name import needs`);
}
export async function writeUnderFreeName(directory, name, data) {
    for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
        const candidate = formatFreeEntryName(name, copy);
        const filePath = path.join(directory, candidate);
        try {
            await writeFile(filePath, data, { flag: 'wx' });
            return { name: candidate, filePath };
        }
        catch (error) {
            const code = error.code;
            if (code === 'ENAMETOOLONG')
                throw freeEntryNameTooLongError(copy);
            if (code !== 'EEXIST')
                throw error;
        }
    }
    throw new ArtifactCatalogError('Too many files with this name', 409);
}
export async function runLockedLinkOrdinarySession(input) {
    const targetId = input.spaceId.trim();
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const prevId = input.rawSessionSpace(input.sessionId);
        const lockKeys = new Set(targetId ? [targetId] : []);
        if (prevId)
            lockKeys.add(prevId);
        const outcome = await input.spaceWrites.runMany(lockKeys, async () => {
            const latestPrev = input.rawSessionSpace(input.sessionId);
            if (latestPrev && !lockKeys.has(latestPrev))
                return { retry: true };
            input.requireSpace(targetId);
            const result = executeLinkOrdinarySession({
                db: input.db,
                bunnyDb: input.bunnyDb,
                rootAgents: input.rootAgents,
                isActiveSpace: input.isActiveSpace,
                touchSpaceRow: input.touchSpaceRow,
                emitChanged: input.emitChanged,
                nowMs: input.nowMs(),
                spaceId: targetId,
                sessionId: input.sessionId,
                actor: input.actor,
            });
            if (result.changed) {
                await input.mirrorSpaces?.([
                    targetId,
                    ...(result.previousSpaceId ? [result.previousSpaceId] : []),
                ]);
            }
            input.onLinked(input.sessionId);
            return { retry: false, result };
        });
        if (!outcome.retry)
            return outcome.result;
    }
    throw codedCatalogError('Concurrent session link contention; retry', 409, 'SPACE_LINK_CONTENTION');
}
export async function runLockedUnlinkOrdinarySession(input) {
    const expectedTrimmed = input.expectedSpaceId?.trim();
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const prevId = input.rawSessionSpace(input.sessionId);
        const lockKeys = new Set();
        if (expectedTrimmed)
            lockKeys.add(expectedTrimmed);
        if (prevId)
            lockKeys.add(prevId);
        const outcome = await input.spaceWrites.runMany(lockKeys, async () => {
            const latestPrev = input.rawSessionSpace(input.sessionId);
            if (latestPrev && !lockKeys.has(latestPrev))
                return { retry: true };
            const result = executeUnlinkOrdinarySession({
                db: input.db,
                bunnyDb: input.bunnyDb,
                isActiveSpace: input.isActiveSpace,
                requireActiveSpace: input.requireSpace,
                touchSpaceRow: input.touchSpaceRow,
                emitChanged: input.emitChanged,
                nowMs: input.nowMs(),
                sessionId: input.sessionId,
                expectedSpaceId: expectedTrimmed,
                actor: input.actor,
            });
            if (result.unlinked && result.previousSpaceId) {
                await input.mirrorSpaces?.([result.previousSpaceId]);
            }
            input.onUnlinked(input.sessionId);
            return { retry: false, result };
        });
        if (!outcome.retry)
            return outcome.result;
    }
    throw codedCatalogError('Concurrent session unlink contention; retry', 409, 'SPACE_LINK_CONTENTION');
}
function isRenameTargetCollision(code) {
    return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR';
}
export { clearPendingTaskDirectoryMoves, readPendingTaskDirectoryMoves };
export async function renameToFreeEntry(sourcePath, parentDir, baseName, extOrOptions) {
    const explicitExt = typeof extOrOptions === 'string' ? extOrOptions : extOrOptions?.explicitExt;
    const beforeRename = typeof extOrOptions === 'object' ? extOrOptions?.beforeRename : undefined;
    for (let copy = 0; copy <= MAX_FREE_ENTRY_COPIES; copy += 1) {
        const candidate = path.join(parentDir, formatFreeEntryName(baseName, copy, explicitExt));
        if (existsSync(candidate))
            continue;
        if (!existsSync(sourcePath))
            return candidate;
        try {
            beforeRename?.(candidate);
            await rename(sourcePath, candidate);
            return candidate;
        }
        catch (error) {
            const code = error.code;
            if (code === 'ENAMETOOLONG')
                throw freeEntryNameTooLongError(copy);
            if (!isRenameTargetCollision(code))
                throw error;
        }
    }
    throw codedCatalogError('Too many files with this name', 409, 'ENTRY_CONFLICT');
}
export function inspectDispatchedTaskForMove(input) {
    const { db, bunnyDb, dataDir, sessionId, activeSpaceIds, targetSpaceId, isSessionTurnActive } = input;
    const { session, title } = requireDispatchedTaskSession(db, bunnyDb, sessionId);
    const sourceSpaceId = requireActiveTaskSpaceId(bunnyDb, sessionId, activeSpaceIds);
    if (!session || targetSpaceId === sourceSpaceId) {
        return {
            sessionId,
            sourceSpaceId,
            session,
            ...(title ? { title } : {}),
        };
    }
    const sourceArtifactsDir = path.join(resolveSpaceDirectory(dataDir, sourceSpaceId), SPACE_ARTIFACTS_DIR);
    const oldTaskDir = resolveOwnedTaskDirectory(session.workspaceDir ?? '', sourceArtifactsDir);
    if (oldTaskDir) {
        assertOwnedTaskDirectoryIdle({
            db,
            sessionId,
            oldTaskDir,
            spaceId: sourceSpaceId,
            isSessionTurnActive,
        });
    }
    return {
        sessionId,
        sourceSpaceId,
        session,
        ...(title ? { title } : {}),
        ...(oldTaskDir ? { oldTaskDir } : {}),
    };
}
function requireActiveTaskSpaceId(bunnyDb, sessionId, activeSpaceIds) {
    const link = bunnyDb
        .select()
        .from(bunnySpaceSessions)
        .where(eq(bunnySpaceSessions.sessionId, sessionId))
        .get();
    if (!link || !activeSpaceIds.has(link.spaceId)) {
        throw codedCatalogError(`Task ${sessionId} does not belong to an active space`, 404, 'SPACE_NOT_FOUND', { sessionId });
    }
    return link.spaceId;
}
function assertOwnedTaskDirectoryIdle(input) {
    const { db, sessionId, oldTaskDir, spaceId, isSessionTurnActive } = input;
    const sharing = collectSessionsSharingTaskDirectory(db, sessionId, oldTaskDir);
    const activeRow = sharing.find((row) => isTaskTurnRunning(row, isSessionTurnActive));
    if (activeRow) {
        throw codedCatalogError(`Cannot move workspace-directory task ${sessionId} while its turn (or child session ${activeRow.sessionId}) is active; stop or wait for the current turn to finish first`, 409, 'TASK_MOVE_RUNNING_WORKSPACE', { sessionId, activeSessionId: activeRow.sessionId, spaceId });
    }
}
function remapJsonStrings(rawJson, remap) {
    try {
        const parsed = JSON.parse(rawJson);
        let mutated = false;
        const visit = (node) => {
            if (typeof node === 'string') {
                const next = remap(node);
                if (next !== node)
                    mutated = true;
                return next;
            }
            if (Array.isArray(node))
                return node.map(visit);
            if (node && typeof node === 'object') {
                return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v)]));
            }
            return node;
        };
        const updated = visit(parsed);
        return mutated ? JSON.stringify(updated) : rawJson;
    }
    catch {
        return rawJson;
    }
}
function rebindSingleSessionPaths(ctx) {
    const { tx, targetSid, remap, nowMs, prevWorkspaces, prevAssetsBySession, prevSyncs } = ctx;
    const latestSession = tx
        .select({ workspaceDir: sessions.workspaceDir })
        .from(sessions)
        .where(eq(sessions.sessionId, targetSid))
        .get();
    if (latestSession?.workspaceDir) {
        const nextWorkspace = remap(latestSession.workspaceDir);
        if (nextWorkspace !== latestSession.workspaceDir) {
            prevWorkspaces.push({ sessionId: targetSid, workspaceDir: latestSession.workspaceDir });
            tx.update(sessions)
                .set({ workspaceDir: nextWorkspace })
                .where(eq(sessions.sessionId, targetSid))
                .run();
        }
    }
    const assetRows = tx
        .select()
        .from(sessionAssets)
        .where(eq(sessionAssets.sessionId, targetSid))
        .all();
    const outcomes = [];
    for (const row of assetRows) {
        const nextPath = remap(row.path);
        const nextKey = remap(row.assetKey);
        const nextData = remapJsonStrings(row.dataJson, remap);
        if (nextPath !== row.path || nextKey !== row.assetKey || nextData !== row.dataJson) {
            const list = prevAssetsBySession.get(targetSid) ?? [];
            list.push(row);
            prevAssetsBySession.set(targetSid, list);
            outcomes.push({ messageId: row.messageId, assetKey: row.assetKey, targetPath: nextPath });
            tx.update(sessionAssets)
                .set({ path: nextPath, assetKey: nextKey, dataJson: nextData, updatedAtMs: nowMs })
                .where(eq(sessionAssets.id, row.id))
                .run();
        }
    }
    if (outcomes.length > 0) {
        reconcileForkDisplayAssets(tx, targetSid, outcomes);
        markAssetIndexCurrent(tx, targetSid, nowMs);
    }
    rebindSingleSessionFileSyncs({ tx, targetSid, remap, nowMs, prevSyncs });
}
function rebindSingleSessionFileSyncs(ctx) {
    const { tx, targetSid, remap, nowMs, prevSyncs } = ctx;
    const syncRows = tx
        .select()
        .from(sessionFileSyncs)
        .where(eq(sessionFileSyncs.sessionId, targetSid))
        .all();
    for (const syncRow of syncRows) {
        const nextSyncPath = remap(syncRow.path);
        if (nextSyncPath === syncRow.path)
            continue;
        prevSyncs.push({ oldRow: syncRow, newPath: nextSyncPath });
        tx.delete(sessionFileSyncs)
            .where(and(eq(sessionFileSyncs.sessionId, targetSid), eq(sessionFileSyncs.path, syncRow.path)))
            .run();
        const nextUpdatedAtMs = Math.max(syncRow.updatedAtMs + 1, nowMs);
        tx.insert(sessionFileSyncs)
            .values({ ...syncRow, path: nextSyncPath, updatedAtMs: nextUpdatedAtMs })
            .onConflictDoUpdate({
            target: [sessionFileSyncs.sessionId, sessionFileSyncs.path],
            set: {
                nodeId: syncRow.nodeId,
                accountId: syncRow.accountId,
                sha256: syncRow.sha256,
                size: syncRow.size,
                mtimeMs: syncRow.mtimeMs,
                drivePath: syncRow.drivePath,
                updatedAtMs: nextUpdatedAtMs,
            },
        })
            .run();
    }
}
export function rebindSessionDatabasePaths(db, sessionId, remap, nowOrOptions) {
    const nowMs = typeof nowOrOptions === 'number' ? nowOrOptions : nowOrOptions.nowMs;
    const additionalSessionIds = typeof nowOrOptions === 'number' ? [] : (nowOrOptions.additionalSessionIds ?? []);
    const prevWorkspaces = [];
    const prevAssetsBySession = new Map();
    const prevSyncs = [];
    db.transaction((tx) => {
        const targetIds = new Set([sessionId, ...additionalSessionIds]);
        for (const row of tx
            .select({ sessionId: sessions.sessionId, workspaceDir: sessions.workspaceDir })
            .from(sessions)
            .all()) {
            if (row.workspaceDir && remap(row.workspaceDir) !== row.workspaceDir) {
                targetIds.add(row.sessionId);
            }
        }
        for (const targetSid of targetIds) {
            rebindSingleSessionPaths({
                tx,
                targetSid,
                remap,
                nowMs,
                prevWorkspaces,
                prevAssetsBySession,
                prevSyncs,
            });
        }
    }, { behavior: 'immediate' });
    return () => {
        restoreSessionDatabasePaths(db, nowMs, { prevWorkspaces, prevAssetsBySession, prevSyncs });
    };
}
function restoreSessionDatabasePaths(db, nowMs, saved) {
    const { prevWorkspaces, prevAssetsBySession, prevSyncs } = saved;
    if (prevWorkspaces.length === 0 && prevAssetsBySession.size === 0 && prevSyncs.length === 0) {
        return;
    }
    db.transaction((tx) => {
        for (const item of prevWorkspaces) {
            tx.update(sessions)
                .set({ workspaceDir: item.workspaceDir })
                .where(eq(sessions.sessionId, item.sessionId))
                .run();
        }
        for (const [targetSid, prevAssets] of prevAssetsBySession) {
            if (prevAssets.length === 0)
                continue;
            const currentById = new Map(tx
                .select({ id: sessionAssets.id, assetKey: sessionAssets.assetKey })
                .from(sessionAssets)
                .where(eq(sessionAssets.sessionId, targetSid))
                .all()
                .map((r) => [r.id, r.assetKey]));
            const undoOutcomes = [];
            for (const old of prevAssets) {
                const curKey = currentById.get(old.id) ?? old.assetKey;
                undoOutcomes.push({ messageId: old.messageId, assetKey: curKey, targetPath: old.path });
                tx.update(sessionAssets)
                    .set({
                    path: old.path,
                    assetKey: old.assetKey,
                    dataJson: old.dataJson,
                    updatedAtMs: old.updatedAtMs,
                })
                    .where(eq(sessionAssets.id, old.id))
                    .run();
            }
            reconcileForkDisplayAssets(tx, targetSid, undoOutcomes);
            markAssetIndexCurrent(tx, targetSid, nowMs);
        }
        for (const { oldRow, newPath } of prevSyncs) {
            tx.delete(sessionFileSyncs)
                .where(and(eq(sessionFileSyncs.sessionId, oldRow.sessionId), eq(sessionFileSyncs.path, newPath)))
                .run();
            tx.insert(sessionFileSyncs).values(oldRow).onConflictDoNothing().run();
        }
    }, { behavior: 'immediate' });
}
async function relocateOwnedTaskDirectory(input) {
    const { db, bunnyDb, sessionId, oldTaskDir, targetArtifactsDir, isSessionTurnActive, ensureSessionFilesReady, nowMs, } = input;
    await ensureSessionFilesReady?.(sessionId);
    await mkdir(targetArtifactsDir, { recursive: true });
    const sourceExisted = existsSync(oldTaskDir);
    const realOldDir = sourceExisted ? await tryRealpathAsync(oldTaskDir) : undefined;
    const sharingSessions = collectSessionsSharingTaskDirectory(db, sessionId, oldTaskDir, realOldDir);
    for (const shared of sharingSessions) {
        if (shared.sessionId !== sessionId) {
            await ensureSessionFilesReady?.(shared.sessionId);
        }
    }
    const refreshedSharing = collectSessionsSharingTaskDirectory(db, sessionId, oldTaskDir, realOldDir);
    const activeShared = refreshedSharing.find((row) => isTaskTurnRunning(row, isSessionTurnActive));
    if (activeShared) {
        throw codedCatalogError(`Cannot move workspace-directory task ${sessionId} while its turn (or child session ${activeShared.sessionId}) is active; stop or wait for the current turn to finish first`, 409, 'TASK_MOVE_RUNNING_WORKSPACE', { sessionId, activeSessionId: activeShared.sessionId });
    }
    const newTaskDir = await renameToFreeEntry(oldTaskDir, targetArtifactsDir, path.basename(oldTaskDir), {
        beforeRename: (candidatePath) => {
            recordPendingTaskDirectoryMove(bunnyDb, {
                sessionId,
                fromDir: oldTaskDir,
                ...(realOldDir && realOldDir !== oldTaskDir ? { realFromDir: realOldDir } : {}),
                toDir: candidatePath,
                recordedAtMs: nowMs,
            });
        },
    });
    const didRename = sourceExisted && existsSync(newTaskDir);
    const realNewDir = didRename ? await tryRealpathAsync(newTaskDir) : undefined;
    const remap = (value) => {
        let next = relocatePathPrefix(value, oldTaskDir, newTaskDir);
        if (next === value && realOldDir && realNewDir && realOldDir !== oldTaskDir) {
            next = relocatePathPrefix(value, realOldDir, realNewDir);
        }
        return next;
    };
    let restoreDb;
    try {
        restoreDb = rebindSessionDatabasePaths(db, sessionId, remap, {
            nowMs,
            additionalSessionIds: refreshedSharing.map((row) => row.sessionId),
        });
    }
    catch (error) {
        if (didRename && existsSync(newTaskDir))
            await rename(newTaskDir, oldTaskDir);
        clearPendingTaskDirectoryMoves(bunnyDb, [sessionId]);
        throw error;
    }
    return {
        movedEntry: newTaskDir,
        undo: async () => {
            if (didRename && existsSync(newTaskDir)) {
                await rename(newTaskDir, oldTaskDir);
            }
            restoreDb?.();
            clearPendingTaskDirectoryMoves(bunnyDb, [sessionId]);
        },
    };
}
async function matchesTaskLinkFile(fullPath, entryName, sessionId) {
    const sid8 = `${sessionId.replace(/^mvs_/u, '').slice(0, 8)}-`;
    if (entryName.startsWith(sid8))
        return true;
    try {
        const parsed = JSON.parse(await readFile(fullPath, 'utf8'));
        return parsed?.session_id === sessionId;
    }
    catch {
        return false;
    }
}
async function relocateProjectTaskLinkFiles(sourceArtifactsDir, targetArtifactsDir, sessionId) {
    let entries = [];
    try {
        entries = await readdir(sourceArtifactsDir);
    }
    catch {
        return { undo: async () => undefined };
    }
    let movedEntry;
    const movedPairs = [];
    for (const entry of entries) {
        if (!entry.endsWith('.link.json'))
            continue;
        const fullPath = path.join(sourceArtifactsDir, entry);
        if (!(await matchesTaskLinkFile(fullPath, entry, sessionId)))
            continue;
        await mkdir(targetArtifactsDir, { recursive: true });
        const destPath = await renameToFreeEntry(fullPath, targetArtifactsDir, entry, '.link.json');
        movedPairs.push([fullPath, destPath]);
        movedEntry = destPath;
    }
    const undo = async () => {
        for (const [fromPath, toPath] of [...movedPairs].reverse()) {
            if (existsSync(toPath))
                await rename(toPath, fromPath);
        }
    };
    return movedEntry ? { movedEntry, undo } : { undo };
}
async function relocateDispatchedTaskArtifacts(input) {
    const { db, bunnyDb, dataDir, candidate, targetSpaceId, isSessionTurnActive, ensureSessionFilesReady, nowMs, } = input;
    const sourceArtifactsDir = path.join(resolveSpaceDirectory(dataDir, candidate.sourceSpaceId), SPACE_ARTIFACTS_DIR);
    const targetArtifactsDir = path.join(resolveSpaceDirectory(dataDir, targetSpaceId), SPACE_ARTIFACTS_DIR);
    if (candidate.oldTaskDir) {
        return relocateOwnedTaskDirectory({
            db,
            bunnyDb,
            sessionId: candidate.sessionId,
            oldTaskDir: candidate.oldTaskDir,
            targetArtifactsDir,
            isSessionTurnActive,
            ensureSessionFilesReady,
            nowMs,
        });
    }
    return relocateProjectTaskLinkFiles(sourceArtifactsDir, targetArtifactsDir, candidate.sessionId);
}
export async function executeMoveSpaceTasks(input) {
    if (input.sessionIds.length === 0) {
        throw codedCatalogError('At least one task session_id is required', 400, 'EMPTY_SESSION_IDS');
    }
    const trimmedIds = input.sessionIds.map((rawId) => {
        if (typeof rawId !== 'string' || rawId.trim().length === 0) {
            throw codedCatalogError('Each task session_id must be a non-empty string', 400, 'INVALID_SESSION_ID');
        }
        return rawId.trim();
    });
    const uniqueIds = [...new Set(trimmedIds)];
    const candidates = uniqueIds.map((sessionId) => inspectDispatchedTaskForMove({
        db: input.db,
        bunnyDb: input.bunnyDb,
        dataDir: input.dataDir,
        sessionId,
        activeSpaceIds: input.activeSpaceIds,
        targetSpaceId: input.targetSpaceId,
        isSessionTurnActive: input.isSessionTurnActive,
    }));
    const unchangedSessionIds = [];
    const toMove = [];
    for (const candidate of candidates) {
        if (candidate.sourceSpaceId === input.targetSpaceId)
            unchangedSessionIds.push(candidate.sessionId);
        else
            toMove.push(candidate);
    }
    if (toMove.length === 0) {
        return {
            targetSpaceId: input.targetSpaceId,
            movedSessionIds: [],
            unchangedSessionIds,
        };
    }
    const actor = input.actor ?? SPACE_LEDGER_COORDINATOR_ACTOR;
    const { movedSessionIds, ledgerEntries, touchedSpaceIds } = await commitRelocatedSpaceTasks(input, toMove, actor);
    await input.mirrorSpaces?.(touchedSpaceIds);
    await input.onTasksMoved?.(movedSessionIds);
    for (const entry of ledgerEntries)
        input.emitChanged(entry);
    return { targetSpaceId: input.targetSpaceId, movedSessionIds, unchangedSessionIds };
}
export async function relocateDispatchedTaskBatch(input) {
    const movedSessionIds = [];
    for (const candidate of input.candidates) {
        const relocated = await relocateDispatchedTaskArtifacts({
            db: input.db,
            bunnyDb: input.bunnyDb,
            dataDir: input.dataDir,
            candidate,
            targetSpaceId: input.targetSpaceId,
            isSessionTurnActive: input.isSessionTurnActive,
            ensureSessionFilesReady: input.ensureSessionFilesReady,
            nowMs: input.nowMs,
        });
        input.undos.push(async () => {
            try {
                await relocated.undo();
            }
            catch (error) {
                input.onUndoError?.(candidate.sessionId, error);
                throw error;
            }
        });
        movedSessionIds.push(candidate.sessionId);
    }
    return movedSessionIds;
}
async function commitRelocatedSpaceTasks(input, toMove, actor) {
    const ledgerEntries = [];
    const touchedSpaces = new Set([input.targetSpaceId]);
    const undos = [];
    try {
        const movedSessionIds = await relocateDispatchedTaskBatch({
            db: input.db,
            bunnyDb: input.bunnyDb,
            dataDir: input.dataDir,
            candidates: toMove,
            targetSpaceId: input.targetSpaceId,
            isSessionTurnActive: input.isSessionTurnActive,
            ensureSessionFilesReady: input.ensureSessionFilesReady,
            nowMs: input.nowMs,
            undos,
        });
        input.bunnyDb.transaction((tx) => {
            commitRelocatedTaskCompletions(tx, movedSessionIds, input.nowMs);
            for (const candidate of toMove) {
                touchedSpaces.add(candidate.sourceSpaceId);
                tx.insert(bunnySpaceSessions)
                    .values({
                    sessionId: candidate.sessionId,
                    spaceId: input.targetSpaceId,
                    createdAtMs: input.nowMs,
                })
                    .onConflictDoUpdate({
                    target: bunnySpaceSessions.sessionId,
                    set: { spaceId: input.targetSpaceId },
                })
                    .run();
                ledgerEntries.push(appendSpaceLedger(tx, {
                    spaceId: candidate.sourceSpaceId,
                    action: 'task.moved_out',
                    actor,
                    payload: {
                        sessionId: candidate.sessionId,
                        ...(candidate.title ? { title: candidate.title } : {}),
                        toSpaceId: input.targetSpaceId,
                    },
                    createdAtMs: input.nowMs,
                }).entry, appendSpaceLedger(tx, {
                    spaceId: input.targetSpaceId,
                    action: 'task.moved_in',
                    actor,
                    payload: {
                        sessionId: candidate.sessionId,
                        ...(candidate.title ? { title: candidate.title } : {}),
                        fromSpaceId: candidate.sourceSpaceId,
                    },
                    createdAtMs: input.nowMs,
                }).entry);
            }
            for (const sid of touchedSpaces) {
                input.touchSpaceRow?.(tx, sid, input.nowMs);
            }
        });
        clearPendingTaskDirectoryMoves(input.bunnyDb, movedSessionIds);
        return { movedSessionIds, ledgerEntries, touchedSpaceIds: [...touchedSpaces] };
    }
    catch (error) {
        await runUndoStack(undos, 'move-space-tasks-rollback');
        throw error;
    }
}
//# sourceMappingURL=task-relocation.js.map