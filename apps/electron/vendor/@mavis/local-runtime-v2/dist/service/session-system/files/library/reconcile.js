import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq, inArray, ne, notInArray } from 'drizzle-orm';
import { bunnyAssignmentTasks, bunnySpaces, bunnySpaceSessions, } from '../../../../infra/db/schema/bunny-store.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { logger } from '../../../../infra/logging/logger.js';
import { createMainSessionIndex, sweepSessionOrphans, } from '../../sessions/lifecycle/orphan-sweep.js';
import { relocatePathPrefix } from './atomic-ops/space-ledger.js';
import { clearPendingTaskDirectoryMoves, isTaskTurnRunning, readPendingTaskDirectoryMoves, rebindSessionDatabasePaths, renameToFreeEntry, resolveOwnedTaskDirectory, } from './atomic-ops/task-relocation.js';
import { SPACE_ARTIFACTS_DIR, SPACE_STAGING_PREFIX, spacesRoot, trashRoot, } from './space-directory.js';
import { readSpaceMeta, unclaimedSpaceDirectories } from './space-meta.js';
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
async function tryRealpath(target) {
    try {
        return await realpath(target);
    }
    catch {
        return undefined;
    }
}
function findUnclaimedPendingDirectory(pendingToDir, ownerArtifactsDir, unclaimedSpacesRoot) {
    if (!unclaimedSpacesRoot)
        return undefined;
    if (ownerArtifactsDir && resolveOwnedTaskDirectory(pendingToDir, ownerArtifactsDir)) {
        return undefined;
    }
    if (!resolveOwnedTaskDirectory(pendingToDir, unclaimedSpacesRoot))
        return undefined;
    const unclaimedSpaceDir = path.basename(path.dirname(path.dirname(pendingToDir)));
    return { spaceId: unclaimedSpaceDir || '__unclaimed__', dir: pendingToDir };
}
function findPendingMovedDirectory(input) {
    const { pendingToDir, ownerSpaceId, artifactsDirBySpace, unclaimedSpacesRoot } = input;
    if (!pendingToDir || !existsSync(pendingToDir))
        return undefined;
    for (const [candidateSpaceId, candidateArtifactsDir] of artifactsDirBySpace) {
        if (candidateSpaceId === ownerSpaceId)
            continue;
        if (resolveOwnedTaskDirectory(pendingToDir, candidateArtifactsDir)) {
            return { spaceId: candidateSpaceId, dir: pendingToDir };
        }
    }
    return findUnclaimedPendingDirectory(pendingToDir, artifactsDirBySpace.get(ownerSpaceId), unclaimedSpacesRoot);
}
function findPreCommitRenamedDirectory(workspaceDir, ownerSpaceId, artifactsDirBySpace) {
    const ownerArtifactsDir = artifactsDirBySpace.get(ownerSpaceId);
    const missingOwnedDir = ownerArtifactsDir
        ? resolveOwnedTaskDirectory(workspaceDir, ownerArtifactsDir)
        : undefined;
    if (!missingOwnedDir || existsSync(missingOwnedDir))
        return undefined;
    const baseName = path.basename(missingOwnedDir);
    for (const [candidateSpaceId, candidateArtifactsDir] of artifactsDirBySpace) {
        if (candidateSpaceId === ownerSpaceId)
            continue;
        const candidateDir = path.join(candidateArtifactsDir, baseName);
        if (existsSync(candidateDir)) {
            return {
                spaceId: candidateSpaceId,
                dir: candidateDir,
                restoreExactPath: missingOwnedDir,
            };
        }
    }
    return undefined;
}
function findMisplacedTaskDirectory(input) {
    const { workspaceDir, ownerSpaceId, artifactsDirBySpace, pendingToDir, unclaimedSpacesRoot } = input;
    const pendingHit = findPendingMovedDirectory({
        pendingToDir,
        ownerSpaceId,
        artifactsDirBySpace,
        unclaimedSpacesRoot,
    });
    if (pendingHit)
        return pendingHit;
    for (const [candidateSpaceId, candidateArtifactsDir] of artifactsDirBySpace) {
        if (candidateSpaceId === ownerSpaceId)
            continue;
        const owned = resolveOwnedTaskDirectory(workspaceDir, candidateArtifactsDir);
        if (owned && existsSync(owned)) {
            return { spaceId: candidateSpaceId, dir: owned };
        }
    }
    // Pre-AppDb-commit crash window (F-02590f / F-25c000): workspaceDir still names ownerSpace's
    // task directory, which no longer exists on disk because rename() already moved it to another space.
    return findPreCommitRenamedDirectory(workspaceDir, ownerSpaceId, artifactsDirBySpace);
}
async function restoreMisplacedTaskDirectory(input) {
    const { db, bunnyDb, sessionId, ownerSpaceId, ownerArtifactsDir, misplacedSpaceId, fromDir, restoreExactPath, spaceWrites, isSessionTurnActive, } = input;
    await spaceWrites.runMany([ownerSpaceId, misplacedSpaceId], async () => {
        if (!existsSync(fromDir))
            return;
        try {
            await mkdir(ownerArtifactsDir, { recursive: true });
            const latestSession = db
                .select({ sessionId: sessions.sessionId, status: sessions.status })
                .from(sessions)
                .where(eq(sessions.sessionId, sessionId))
                .get();
            if (!latestSession || isTaskTurnRunning(latestSession, isSessionTurnActive))
                return;
            const realOld = await tryRealpath(fromDir);
            let restoredDir;
            if (restoreExactPath && !existsSync(restoreExactPath)) {
                await rename(fromDir, restoreExactPath);
                restoredDir = restoreExactPath;
            }
            else {
                restoredDir = await renameToFreeEntry(fromDir, ownerArtifactsDir, path.basename(fromDir));
            }
            const realNew = await tryRealpath(restoredDir);
            try {
                rebindSessionDatabasePaths(db, sessionId, (value) => {
                    const primary = relocatePathPrefix(value, fromDir, restoredDir);
                    if (primary !== value || !realOld || !realNew || realOld === fromDir)
                        return primary;
                    return relocatePathPrefix(value, realOld, realNew);
                }, Date.now());
            }
            catch (rebindError) {
                if (existsSync(restoredDir) && !existsSync(fromDir)) {
                    await rename(restoredDir, fromDir);
                }
                throw rebindError;
            }
            clearPendingTaskDirectoryMoves(bunnyDb, [sessionId]);
            logger.info({ sessionId, spaceId: ownerSpaceId, fromDir, restoredDir }, 'Reconciled cross-store task directory back to its committed owning space');
        }
        catch (error) {
            logger.warn({ sessionId, spaceId: ownerSpaceId, error: errorMessage(error) }, 'Failed to reconcile cross-store task directory; will retry on next startup');
        }
    });
}
function resolveReconcileCandidate(ownerArtifactsDir, sessionRow, hasPendingMove = false) {
    if (!ownerArtifactsDir || !sessionRow?.workspaceDir)
        return undefined;
    if (sessionRow.status === 'started' || sessionRow.status === 'running')
        return undefined;
    const ownedInOwner = resolveOwnedTaskDirectory(sessionRow.workspaceDir, ownerArtifactsDir);
    if (ownedInOwner && existsSync(ownedInOwner) && !hasPendingMove)
        return undefined;
    return { ownerArtifactsDir, workspaceDir: sessionRow.workspaceDir };
}
function isSettledPendingMove(pending, ownerArtifactsDir, workspaceDir) {
    if (!pending || !ownerArtifactsDir || !workspaceDir)
        return false;
    const ownedNow = resolveOwnedTaskDirectory(workspaceDir, ownerArtifactsDir);
    return Boolean(ownedNow && existsSync(ownedNow));
}
async function reconcileSingleTaskLink(ctx) {
    if (ctx.sessionRow && isTaskTurnRunning(ctx.sessionRow, ctx.isSessionTurnActive))
        return;
    const ownerArtifactsDir = ctx.artifactsDirBySpace.get(ctx.link.spaceId);
    if (isSettledPendingMove(ctx.hasPending, ownerArtifactsDir, ctx.sessionRow?.workspaceDir)) {
        clearPendingTaskDirectoryMoves(ctx.bunnyDb, [ctx.link.sessionId]);
        return;
    }
    const target = resolveReconcileCandidate(ownerArtifactsDir, ctx.sessionRow, ctx.hasPending);
    if (!target)
        return;
    const misplaced = findMisplacedTaskDirectory({
        workspaceDir: target.workspaceDir,
        ownerSpaceId: ctx.link.spaceId,
        artifactsDirBySpace: ctx.artifactsDirBySpace,
        pendingToDir: ctx.pendingToDir,
        unclaimedSpacesRoot: ctx.unclaimedSpacesRoot,
    });
    if (!misplaced)
        return;
    await restoreMisplacedTaskDirectory({
        db: ctx.db,
        bunnyDb: ctx.bunnyDb,
        sessionId: ctx.link.sessionId,
        ownerSpaceId: ctx.link.spaceId,
        ownerArtifactsDir: target.ownerArtifactsDir,
        misplacedSpaceId: misplaced.spaceId,
        fromDir: misplaced.dir,
        ...(misplaced.restoreExactPath ? { restoreExactPath: misplaced.restoreExactPath } : {}),
        spaceWrites: ctx.spaceWrites,
        isSessionTurnActive: ctx.isSessionTurnActive,
    });
}
async function reconcileDispatchedTaskWorkspacePaths(input) {
    const { db, bunnyDb: bunny, dataDir, spaces, spaceWrites, directoryOf, isSessionTurnActive, } = input;
    const pendingMoves = readPendingTaskDirectoryMoves(bunny);
    if (spaces.length < 2 && Object.keys(pendingMoves).length === 0)
        return;
    const assignedIds = new Set(bunny
        .select({ sessionId: bunnyAssignmentTasks.sessionId })
        .from(bunnyAssignmentTasks)
        .all()
        .map((r) => r.sessionId));
    if (assignedIds.size === 0)
        return;
    const links = bunny
        .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
        .from(bunnySpaceSessions)
        .all()
        .filter((row) => assignedIds.has(row.sessionId));
    if (links.length === 0)
        return;
    const sessionById = new Map(db
        .select({
        sessionId: sessions.sessionId,
        workspaceDir: sessions.workspaceDir,
        status: sessions.status,
    })
        .from(sessions)
        .where(inArray(sessions.sessionId, links.map((l) => l.sessionId)))
        .all()
        .map((row) => [row.sessionId, row]));
    const artifactsDirBySpace = new Map(spaces.map((space) => [space.id, path.join(directoryOf(space.id), SPACE_ARTIFACTS_DIR)]));
    const unclaimedSpacesRoot = spacesRoot(dataDir);
    for (const link of links) {
        const pending = pendingMoves[link.sessionId];
        await reconcileSingleTaskLink({
            db,
            bunnyDb: bunny,
            link,
            sessionRow: sessionById.get(link.sessionId),
            pendingToDir: pending?.toDir,
            hasPending: Boolean(pending),
            artifactsDirBySpace,
            unclaimedSpacesRoot,
            spaceWrites,
            isSessionTurnActive,
        });
    }
}
async function moveToTrash(dataDir, directory) {
    if (!existsSync(directory))
        return undefined;
    const target = path.join(trashRoot(dataDir), `${Date.now()}-space-${path.basename(directory)}`);
    try {
        await mkdir(path.dirname(target), { recursive: true });
        await rename(directory, target);
        return target;
    }
    catch (error) {
        logger.warn({ directory, target, error: errorMessage(error) }, 'Deleted space directory could not be moved to the trash; startup reconciliation retries');
        return undefined;
    }
}
async function reconcileOrphanDirectory(dataDir, directory) {
    const meta = readSpaceMeta(directory);
    const deleting = meta?.status === 'deleting';
    if (deleting) {
        const moved = await moveToTrash(dataDir, directory);
        if (moved) {
            logger.info({ directory, trash: moved }, 'Moved the directory of a deleted space to the trash');
            return true;
        }
    }
    logger.warn({ directory, deleting }, deleting
        ? 'Space directory outlived its interrupted deletion; left in place'
        : 'Space directory has no space in the database; left in place');
    return false;
}
async function clearLeftoverStaging(dataDir, spaceWrites) {
    const root = spacesRoot(dataDir);
    let entries;
    try {
        entries = await readdir(root);
    }
    catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.startsWith(SPACE_STAGING_PREFIX))
            continue;
        const id = entry.slice(SPACE_STAGING_PREFIX.length) || entry;
        await spaceWrites.run(id, async () => {
            await rm(path.join(root, entry), { recursive: true, force: true });
            logger.info({ staging: entry }, 'Removed a left-over space staging directory');
        });
    }
}
async function sweepSpaceSessionLinks(db, bunny, guard) {
    try {
        const outcome = await sweepSessionOrphans({
            guard,
            sessions: createMainSessionIndex(db),
            rows: {
                listSessionIds: async () => bunny
                    .select({ sessionId: bunnySpaceSessions.sessionId })
                    .from(bunnySpaceSessions)
                    // 外派任务没有本机 Session，仍需保留其事项关联。
                    .where(notInArray(bunnySpaceSessions.sessionId, bunny
                    .select({ sessionId: bunnyAssignmentTasks.sessionId })
                    .from(bunnyAssignmentTasks)
                    .where(ne(bunnyAssignmentTasks.executorRuntimeId, 'local'))))
                    .all()
                    .map((row) => row.sessionId),
                deleteForSessions: async (sessionIds) => bunny
                    .delete(bunnySpaceSessions)
                    .where(inArray(bunnySpaceSessions.sessionId, [...sessionIds]))
                    .run().changes,
            },
        });
        if (outcome.status === 'skipped')
            logger.info({ reason: outcome.reason }, 'Space session link orphan sweep skipped');
        else if (outcome.deleted > 0)
            logger.info(outcome, 'Removed space links to deleted Sessions');
        return outcome;
    }
    catch (error) {
        logger.warn({ error: errorMessage(error) }, 'Space session link orphan sweep failed; it runs again at the next startup');
        return undefined;
    }
}
export async function executeReconcileSpaceMirrors(input) {
    const { db, bunnyDb: bunny, dataDir, spaceWrites, sessionLinks: guard, directoryOf, reconcileSpace, reloadLinkedSessions, } = input;
    await clearLeftoverStaging(dataDir, spaceWrites);
    const spaces = bunny.select().from(bunnySpaces).all();
    const rewritten = [];
    for (const space of spaces) {
        await spaceWrites.run(space.id, async () => {
            if (await reconcileSpace(space))
                rewritten.push(space.id);
        });
    }
    await reconcileDispatchedTaskWorkspacePaths({
        db,
        bunnyDb: bunny,
        dataDir,
        spaces,
        spaceWrites,
        directoryOf,
        isSessionTurnActive: input.isSessionTurnActive,
    });
    const { orphans, duplicates } = unclaimedSpaceDirectories(dataDir, new Set(spaces.map((space) => space.id)));
    const kept = [];
    for (const directory of orphans) {
        if (!(await reconcileOrphanDirectory(dataDir, directory)))
            kept.push(directory);
    }
    for (const [id, directories] of duplicates) {
        logger.error({ spaceId: id, directories, chosen: directoryOf(id) }, 'Several directories claim one space; left in place');
    }
    const sessionLinks = guard ? await sweepSpaceSessionLinks(db, bunny, guard) : undefined;
    reloadLinkedSessions();
    return {
        rewritten,
        orphans: kept,
        duplicates: [...duplicates.keys()],
        ...(sessionLinks ? { sessionLinks } : {}),
    };
}
//# sourceMappingURL=reconcile.js.map