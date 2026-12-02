import { realpath } from '../shared/physical-fs.js';
import { isSensitivePath, LOCAL_SENSITIVE_GLOB_EXCLUDES } from '@mavis/shared/sensitive-paths';
export function sensitiveExcludeArgs() {
    return LOCAL_SENSITIVE_GLOB_EXCLUDES.map((pattern) => `--iglob=${pattern}`);
}
export function isSensitiveSearchPath(path) {
    return isSensitivePath(path);
}
export async function isSensitiveSearchRoot(path, realpathFn = realpath) {
    if (isSensitiveSearchPath(path))
        return true;
    try {
        return isSensitiveSearchPath(await realpathFn(path));
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=local-sensitive.js.map