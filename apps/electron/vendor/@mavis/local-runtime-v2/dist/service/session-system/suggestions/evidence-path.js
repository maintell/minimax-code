import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { SuggestionError } from './contracts.js';
/** Why a call saves no card when its workspace is gone or cannot be read. */
function unreadableWorkspace(code, cause) {
    return new Error(`No card saved: the workspace directory cannot be read (${code ?? 'unknown'}).`, cause === undefined ? undefined : { cause });
}
/** The workspace as the filesystem resolves it now. */
export async function resolveSuggestionRoot(root) {
    try {
        return await realpath(root);
    }
    catch (error) {
        throw unreadableWorkspace(error.code, error);
    }
}
/** Why a files entry names no workspace file, for the model to act on. */
function outsideWorkspace(file) {
    return new SuggestionError('INVALID', `No card saved: files entry "${file}" is outside the workspace. List files inside it, by paths relative to the workspace.`);
}
function assertContained(root, candidate, file) {
    const relative = path.relative(root, candidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw outsideWorkspace(file);
}
async function existingPath(candidate, file) {
    try {
        return await realpath(candidate);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    // A dangling symlink must not be treated as an absent regular destination.
    try {
        await lstat(candidate);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    }
    throw new SuggestionError('INVALID', `No card saved: files entry "${file}" goes through a symbolic link to nothing. List the real path instead.`);
}
export async function resolveSuggestionFile(root, file) {
    // The filesystem refuses a path with a NUL character: it names no workspace file.
    if (file.includes('\0'))
        throw new SuggestionError('INVALID', 'No card saved: a files entry contains a NUL character.');
    // Containment is judged on the path as the filesystem resolves it: an absolute path may reach
    // the workspace through a symbolic link, as macOS reaches /tmp through /private/tmp.
    let candidate = path.resolve(root, file);
    const suffix = [];
    for (;;) {
        const existing = await existingPath(candidate, file);
        if (existing) {
            const absolute = path.join(existing, ...suffix);
            assertContained(root, absolute, file);
            return { absolute, absent: suffix.length > 0 };
        }
        // Nothing exists up to the workspace: it was removed after it resolved.
        if (candidate === root)
            throw unreadableWorkspace('ENOENT');
        const parent = path.dirname(candidate);
        // A root that does not exist, such as an unmounted drive or an unreachable share, is its own
        // parent: the path never reached the workspace.
        if (parent === candidate)
            throw outsideWorkspace(file);
        suffix.unshift(path.basename(candidate));
        candidate = parent;
    }
}
//# sourceMappingURL=evidence-path.js.map