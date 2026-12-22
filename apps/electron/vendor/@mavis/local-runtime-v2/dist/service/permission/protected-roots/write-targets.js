import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractApplyPatchIntents } from '@mavis/permission';
import { bashWritesInside } from './bash-write-targets.js';
import { canonicalPath } from './canonical-paths.js';
const DIRECT_PATH_WRITE_TOOLS = new Set(['write', 'edit', 'append']);
const FILE_WRITE_TOOLS = new Set([
    ...DIRECT_PATH_WRITE_TOOLS,
    'apply_patch',
    'space_download',
]);
/** File write tools and bash are the only tools that write paths directly. */
export function writesPaths(toolName) {
    return FILE_WRITE_TOOLS.has(toolName) || toolName === 'bash';
}
/** Whether a file write tool or a bash command writes a target `protects` covers inside `directory`. */
export function writesInside(directory, session, request, protects) {
    const isFileWrite = FILE_WRITE_TOOLS.has(request.toolName);
    if (!isFileWrite && request.toolName !== 'bash')
        return false;
    const bases = [session?.workspaceDir, session?.runLocation?.resolvedDir].filter((base) => Boolean(base));
    const root = canonicalPath(path.resolve(directory));
    return isFileWrite
        ? fileToolWritesInside(root, bases, request, protects)
        : bashWritesInside(root, bases, request.toolInput, protects);
}
/**
 * Every path field an explicit file write tool may carry, resolved from each
 * directory a relative path could be read against (and `~/` against homedir),
 * and compared after resolving symlinks. For `space_download`, known remote
 * paths (`space_path` / `path`) resolve `<local_path>/<leaf>` up front, while
 * opaque `node_id` downloads are enforced post-resolution on each destination
 * path inside `SpaceLocalFileAccess`.
 */
function fileToolWritesInside(root, bases, request, protects) {
    const homeDir = os.homedir();
    return extractFileWriteTargets(request).some((rawTarget) => {
        const target = expandTildeTarget(rawTarget, homeDir);
        if (!target)
            return false;
        const candidates = path.isAbsolute(target)
            ? [target]
            : bases.map((base) => path.resolve(base, target));
        return candidates.some((candidate) => protects(root, canonicalPath(path.resolve(candidate))));
    });
}
function extractFileWriteTargets(request) {
    if (DIRECT_PATH_WRITE_TOOLS.has(request.toolName)) {
        return ['path', 'file_path', 'filePath'].flatMap((field) => {
            const target = request.toolInput[field];
            return typeof target === 'string' && target.trim() ? [target] : [];
        });
    }
    if (request.toolName === 'apply_patch') {
        return extractApplyPatchIntents(request.toolInput)
            .map((intent) => intent.path.trim())
            .filter(Boolean);
    }
    if (request.toolName === 'space_download') {
        return extractSpaceDownloadTargets(request.toolInput);
    }
    return [];
}
function extractSpaceDownloadTargets(toolInput) {
    const localPath = toolInput.local_path;
    if (typeof localPath !== 'string')
        return [];
    const stripped = stripFileUri(localPath).trim();
    if (!stripped)
        return [];
    const targets = [stripped];
    const remotePath = [toolInput.space_path, toolInput.path].find((value) => typeof value === 'string' && value.trim().length > 0);
    if (remotePath) {
        const leaf = path.posix.basename(remotePath.trim().replace(/\/+$/, ''));
        if (leaf && leaf !== '.' && leaf !== '..') {
            targets.push(`${stripped.replace(/[\\/]+$/, '')}/${leaf}`);
        }
    }
    return targets;
}
function expandTildeTarget(target, homeDir) {
    const trimmed = target.trim();
    if (trimmed === '~')
        return homeDir;
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        return path.join(homeDir, trimmed.slice(2));
    }
    return trimmed;
}
function stripFileUri(value) {
    if (!value.startsWith('file://'))
        return value;
    try {
        return fileURLToPath(value);
    }
    catch {
        return value.slice('file://'.length);
    }
}
//# sourceMappingURL=write-targets.js.map