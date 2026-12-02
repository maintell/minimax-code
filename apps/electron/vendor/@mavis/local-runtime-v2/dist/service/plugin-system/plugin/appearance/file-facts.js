import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { listPluginAppearanceReferencedPaths } from '@mavis/shared/plugin-appearance-validation';
/** A page directory with more entries than this is not a static page; it is reported invalid. */
const MAX_PAGE_DIRECTORY_ENTRIES = 4_096;
/** Sizes of the files and page directories the declaration references, all inside the package. */
export async function readAppearanceFileFacts(root, declaration) {
    const referenced = listPluginAppearanceReferencedPaths(declaration);
    const files = {};
    const directories = {};
    await Promise.all([
        ...referenced.files.map(async (relativePath) => {
            const size = await packageFileSize(root, relativePath);
            if (size !== undefined)
                files[relativePath] = size;
        }),
        ...referenced.directories.map(async (relativePath) => {
            const facts = await packageDirectoryFacts(root, relativePath);
            if (facts)
                directories[relativePath] = facts;
        }),
    ]);
    return { files, directories };
}
async function packageFileSize(root, relativePath) {
    const absolute = await containedPath(root, relativePath);
    if (!absolute)
        return undefined;
    try {
        const stat = await lstat(absolute);
        return stat.isFile() ? stat.size : undefined;
    }
    catch {
        return undefined;
    }
}
async function packageDirectoryFacts(root, relativePath) {
    const absolute = await containedPath(root, relativePath);
    if (!absolute)
        return undefined;
    const facts = { totalBytes: 0, largestFileBytes: 0, entries: 0 };
    try {
        if (!(await lstat(absolute)).isDirectory())
            return undefined;
        // Static files only: a symlink or special entry makes the page directory invalid.
        if (!(await sumDirectory(absolute, facts)))
            return undefined;
    }
    catch {
        return undefined;
    }
    return { totalBytes: facts.totalBytes, largestFileBytes: facts.largestFileBytes };
}
async function sumDirectory(directory, facts) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        facts.entries += 1;
        if (facts.entries > MAX_PAGE_DIRECTORY_ENTRIES)
            return false;
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!(await sumDirectory(child, facts)))
                return false;
            continue;
        }
        if (!entry.isFile())
            return false;
        const { size } = await lstat(child);
        facts.totalBytes += size;
        facts.largestFileBytes = Math.max(facts.largestFileBytes, size);
    }
    return true;
}
/** The absolute path when neither it nor any parent leaves the canonical package root. */
async function containedPath(root, relativePath) {
    const absolute = path.join(root.path, ...relativePath.split('/'));
    try {
        const resolved = await realpath(absolute);
        if (resolved !== absolute)
            return undefined;
    }
    catch {
        return undefined;
    }
    const relative = path.relative(root.path, absolute);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
        ? absolute
        : undefined;
}
//# sourceMappingURL=file-facts.js.map