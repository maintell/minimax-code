import * as path from "node:path";
import { resolveLocalRuntimeDataDir } from "../local-runtime/data-dir";
/** `<dataDir>/v2/appearance-cache` (design §3). */
export function resolvePluginAppearanceCacheRoot(dataDir = resolveLocalRuntimeDataDir()) {
    return path.join(dataDir, 'v2', 'appearance-cache');
}
