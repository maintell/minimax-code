import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveWorkspaceIndexingPaths } from './workspace-indexing-paths.js';
export async function deleteLocalWorkspaceArtifacts(dataDir, semanticIndexStore, session, revisions) {
    const paths = resolveWorkspaceIndexingPaths({
        dataDir,
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
        revisionId: revisions[0]?.revisionId ?? 'none',
    });
    await semanticIndexStore.deleteRevisions({
        workspaceId: session.workspaceId,
        revisionIds: revisions.map((revision) => revision.revisionId),
    });
    await rm(paths.sessionCapturesRoot, { recursive: true, force: true });
    await pruneEmptyDirectory(paths.capturesRoot);
    await pruneEmptyDirectory(paths.indexesRoot);
    await pruneEmptyDirectory(paths.workspaceRoot);
}
/**
 * Metadata-only size of exactly what {@link deleteLocalWorkspaceArtifacts} removes:
 * the Session capture folder and the semantic index of each of its revisions.
 * Symbolic links are never followed.
 */
export async function measureLocalWorkspaceArtifacts(dataDir, session, revisions, shouldStop) {
    const pathsFor = (revisionId) => resolveWorkspaceIndexingPaths({
        dataDir,
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
        revisionId,
    });
    const roots = [
        pathsFor(revisions[0]?.revisionId ?? 'none').sessionCapturesRoot,
        ...revisions.map((revision) => pathsFor(revision.revisionId).revisionIndexRoot),
    ];
    const usage = {
        exclusiveBytes: 0,
        sharedFiles: [],
        fileCount: 0,
        partial: false,
    };
    const seen = new Set();
    const pending = [...roots];
    while (pending.length > 0) {
        if (shouldStop?.()) {
            usage.partial = true;
            break;
        }
        const current = pending.pop();
        try {
            const children = await collectWorkspaceArtifactEntry(current, usage, seen);
            if (children)
                pending.push(...children);
        }
        catch (error) {
            const code = error.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR')
                usage.partial = true;
        }
    }
    return usage;
}
/**
 * Folds one directory entry into the running usage and returns the children to
 * visit, so the walk itself stays a single loop. Symbolic links are skipped
 * rather than followed.
 */
async function collectWorkspaceArtifactEntry(current, usage, seen) {
    const info = await lstat(current, { bigint: true });
    if (info.isSymbolicLink())
        return undefined;
    if (info.isDirectory()) {
        return (await readdir(current)).map((name) => path.join(current, name));
    }
    if (!info.isFile())
        return undefined;
    const identity = `${info.dev}:${info.ino}`;
    if (seen.has(identity))
        return undefined;
    seen.add(identity);
    usage.fileCount += 1;
    if (info.nlink > 1n) {
        usage.sharedFiles.push({
            identity,
            sizeBytes: Number(info.size),
            linkCount: Number(info.nlink),
        });
    }
    else {
        usage.exclusiveBytes += Number(info.size);
    }
    return undefined;
}
export async function toWorkspaceIndexingRevisionRecord(artifact, sequence, nowMs) {
    return {
        revisionId: artifact.manifest.revisionId,
        sessionId: artifact.manifest.sessionId,
        workspaceId: artifact.manifest.workspaceId,
        sequence,
        kind: artifact.manifest.kind,
        rootHash: artifact.manifest.rootHash,
        ...(artifact.manifest.baseRevisionId
            ? { baseRevisionId: artifact.manifest.baseRevisionId }
            : {}),
        ...(artifact.manifest.baseRootHash ? { baseRootHash: artifact.manifest.baseRootHash } : {}),
        archivePath: artifact.archivePath,
        manifestPath: artifact.manifestPath,
        archiveSha256: artifact.archiveSha256,
        manifestSha256: sha256(await readFile(artifact.manifestPath)),
        remoteState: 'pending_upload',
        retryCount: 0,
        nextRetryAtMs: nowMs,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
    };
}
export async function readWorkspaceCaptureManifest(manifestPath) {
    return JSON.parse(await readFile(manifestPath, 'utf8'));
}
async function pruneEmptyDirectory(directory) {
    try {
        await rmdir(directory);
    }
    catch (error) {
        const code = error.code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST')
            throw error;
    }
}
function sha256(content) {
    return createHash('sha256').update(content).digest('hex');
}
//# sourceMappingURL=workspace-indexing-workspace-artifact-store.js.map