import { readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
/**
 * Resolves the deepest existing ancestor, following dangling symlinks as well,
 * so a link to a protected file or directory is followed even before its target exists.
 */
export function canonicalPath(target, remainingLinks = 16) {
    try {
        return realpathSync.native(target);
    }
    catch {
        if (remainingLinks > 0) {
            const linked = readDanglingLinkTarget(target);
            if (linked !== undefined)
                return canonicalPath(linked, remainingLinks - 1);
        }
        const parent = path.dirname(target);
        return parent === target
            ? target
            : path.join(canonicalPath(parent, remainingLinks), path.basename(target));
    }
}
function readDanglingLinkTarget(target) {
    try {
        return path.resolve(path.dirname(target), readlinkSync(target));
    }
    catch {
        return undefined;
    }
}
export function isInside(root, target) {
    // `path.relative` compares Windows paths case-insensitively.
    const relative = path.relative(root, target);
    return (relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)));
}
//# sourceMappingURL=canonical-paths.js.map