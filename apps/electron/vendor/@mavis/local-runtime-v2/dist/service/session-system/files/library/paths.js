import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isHttpUrl } from '@mavis/shared/asset-markup';
/** @internal Exported only for focused path-boundary tests. */
export function resolveArtifactPath(workspace, file, platform = process.platform) {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    if (!workspace || !paths.isAbsolute(workspace) || !file || /^(https?:|data:|drive:)/iu.test(file))
        return { path: file, allowed: false };
    const resolved = paths.resolve(workspace, file);
    const relative = paths.relative(workspace, resolved);
    const allowed = relative !== '' &&
        !paths.isAbsolute(relative) &&
        relative !== '..' &&
        !relative.startsWith(`..${paths.sep}`);
    return { path: resolved, allowed };
}
async function fileStatus(workspace, file) {
    try {
        const [root, resolved] = await Promise.all([realpath(workspace), realpath(file)]);
        if (!resolveArtifactPath(root, resolved).allowed)
            return 'unavailable';
        return (await stat(resolved)).isFile() ? 'available' : 'unavailable';
    }
    catch (error) {
        return error.code === 'ENOENT' ||
            error.code === 'ENOTDIR'
            ? 'missing'
            : 'unavailable';
    }
}
export function artifactId(sessionId, assetKey) {
    return Buffer.from(JSON.stringify([sessionId, assetKey])).toString('base64url');
}
export function parseArtifactId(id) {
    let parts;
    try {
        parts = JSON.parse(Buffer.from(id, 'base64url').toString());
    }
    catch {
        return undefined;
    }
    if (!Array.isArray(parts) ||
        parts.length !== 2 ||
        typeof parts[0] !== 'string' ||
        typeof parts[1] !== 'string' ||
        artifactId(parts[0], parts[1]) !== id) {
        return undefined;
    }
    return [parts[0], parts[1]];
}
/**
 * One catalog row as listed. `role` is set for Bunny's work only. A delivered link keeps its URL
 * as the path, under the `link` category, and is always reachable.
 */
export async function artifactView(row, role) {
    if (isHttpUrl(row.path))
        return {
            ...rowFields(row, role),
            path: row.path,
            extension: '',
            category: 'link',
            workspaceDir: row.workspaceDir ?? '',
            fileStatus: 'available',
        };
    // Explicit Bunny deliveries may reference a single file outside the session workspace.
    const workspaceDir = row.externalDelivery && path.isAbsolute(row.path)
        ? path.dirname(row.path)
        : (row.workspaceDir ?? '');
    const target = resolveArtifactPath(workspaceDir, row.path);
    return {
        ...rowFields(row, role),
        path: target.path,
        extension: path.extname(target.path).slice(1).toLowerCase(),
        category: row.category,
        workspaceDir,
        fileStatus: target.allowed ? await fileStatus(workspaceDir, target.path) : 'unavailable',
    };
}
/** What a listed row carries whether it is a file or a link. */
function rowFields(row, role) {
    return {
        id: artifactId(row.sessionId, row.assetKey),
        name: row.name,
        sessionId: row.sessionId,
        sessionTitle: row.sessionTitle ?? '',
        sessionArchived: row.sessionArchived === 1,
        messageId: row.messageId,
        deliveredAtMs: row.deliveredAtMs,
        ...(row.spaceId ? { spaceId: row.spaceId } : {}),
        origin: row.origin,
        sourceAvailable: row.sourceAvailable === 1,
        updatedAtMs: row.updatedAtMs,
        ...(role ? { artifactRole: role.role, artifactRoleSource: role.source } : {}),
    };
}
//# sourceMappingURL=paths.js.map