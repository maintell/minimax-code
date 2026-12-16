import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fetchSessionWorkspaceFromRuntime, lookupSessionDeliveredFileFromRuntime, canonicalDirectory, validSessionId } from "../document-preview/workspace-authority";
import { resolveLocalRuntimeDataDir } from "../local-runtime/data-dir";
import { normalizeHtmlThumbnailRoutePath, HTML_THUMBNAIL_ENTRY_MAX_BYTES, isPathContained } from "./protocol";
export function createHtmlThumbnailAuthority(deps = {}) {
    const fetchSessionWorkspace = deps.fetchSessionWorkspace ?? fetchSessionWorkspaceFromRuntime;
    const lookupDeliveredFile = deps.lookupSessionDeliveredFile ?? lookupSessionDeliveredFileFromRuntime;
    const resolveDefaultWorkspaceDir = deps.resolveDefaultWorkspaceDir ?? (() => path.join(resolveLocalRuntimeDataDir(), 'workspace'));
    return async function authorizeHtmlThumbnailTarget(input) {
        const routePath = normalizeHtmlThumbnailRoutePath(input.filePath);
        if (!routePath || !/\.html?$/i.test(routePath))
            return null;
        const claimed = await canonicalDirectory(input.workspaceDir);
        if (!claimed)
            return null;
        const claimedRoot = claimed.canonicalPath;
        if (!validSessionId(input.sessionId)) {
            if (input.sessionId !== undefined && input.sessionId !== '')
                return null;
            const defaultWorkspace = await canonicalDirectory(await resolveDefaultWorkspaceDir());
            if (!defaultWorkspace || defaultWorkspace.canonicalPath !== claimedRoot)
                return null;
            return resolveWorkspaceScopedHtml(claimedRoot, routePath);
        }
        let authoritativeWorkspaceRaw = null;
        try {
            authoritativeWorkspaceRaw = await fetchSessionWorkspace(input.sessionId);
        }
        catch {
            authoritativeWorkspaceRaw = null;
        }
        if (!authoritativeWorkspaceRaw)
            return null;
        const authoritative = await canonicalDirectory(authoritativeWorkspaceRaw);
        if (!authoritative)
            return null;
        const authoritativeRoot = authoritative.canonicalPath;
        if (authoritativeRoot === claimedRoot) {
            return resolveWorkspaceScopedHtml(authoritativeRoot, routePath);
        }
        // External single-file deliverable rebases to dirname(path) + basename(path).
        // Verify with local-runtime that this session delivered the exact file, and grant
        // only that single HTML file (never sibling files in its parent directory).
        if (routePath.includes('/'))
            return null;
        const requestedAbsolutePath = path.resolve(input.workspaceDir, routePath);
        let delivered;
        try {
            delivered = await lookupDeliveredFile(input.sessionId, requestedAbsolutePath);
        }
        catch {
            return null;
        }
        const lookup = delivered === true ? 'exact' : delivered === false ? 'not_found' : delivered;
        if (lookup !== 'exact' && typeof lookup !== 'object')
            return null;
        const claimedFilePath = path.join(claimedRoot, routePath);
        try {
            const claimedInfo = await lstat(claimedFilePath, { bigint: true });
            if (!claimedInfo.isFile() || claimedInfo.isSymbolicLink())
                return null;
            if (typeof lookup === 'object' &&
                `${claimedInfo.dev}:${claimedInfo.ino}` !== lookup.identity) {
                return null;
            }
            const canonicalFilePath = await realpath(claimedFilePath);
            if (path.dirname(canonicalFilePath) !== claimedRoot)
                return null;
            const info = await lstat(canonicalFilePath);
            if (!info.isFile() ||
                info.isSymbolicLink() ||
                info.size <= 0 ||
                info.size > HTML_THUMBNAIL_ENTRY_MAX_BYTES) {
                return null;
            }
            return {
                canonicalFilePath,
                sizeBytes: info.size,
                mtimeMs: info.mtimeMs,
                entryRoutePath: routePath,
                scope: {
                    kind: 'exact-file',
                    filePath: canonicalFilePath,
                    entryRoutePath: routePath,
                },
            };
        }
        catch {
            return null;
        }
    };
}
async function resolveWorkspaceScopedHtml(workspaceRoot, routePath) {
    const candidate = path.join(workspaceRoot, ...routePath.split('/'));
    if (!isPathContained(workspaceRoot, candidate))
        return null;
    try {
        const canonicalFilePath = await realpath(candidate);
        if (!isPathContained(workspaceRoot, canonicalFilePath))
            return null;
        const info = await lstat(canonicalFilePath);
        if (!info.isFile() ||
            info.isSymbolicLink() ||
            info.size <= 0 ||
            info.size > HTML_THUMBNAIL_ENTRY_MAX_BYTES) {
            return null;
        }
        const canonicalRoutePath = path
            .relative(workspaceRoot, canonicalFilePath)
            .split(path.sep)
            .join('/');
        if (!normalizeHtmlThumbnailRoutePath(canonicalRoutePath))
            return null;
        return {
            canonicalFilePath,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs,
            entryRoutePath: canonicalRoutePath,
            scope: {
                kind: 'workspace',
                rootDir: workspaceRoot,
            },
        };
    }
    catch {
        return null;
    }
}
