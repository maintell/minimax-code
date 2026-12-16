import { existsSync } from "node:fs";
import path from "node:path";
/**
 * Packaged builds (running from app.asar) start the Utility from the prebuilt ESM bundle.
 * Development keeps the tsc entry so `dev:main` never runs a stale bundle.
 */
export function resolveUtilityRuntimeEntryPath(utilityDir = __dirname) {
    if (!utilityDir.split(/[\\/]/).some((segment) => segment.endsWith('.asar')))
        return undefined;
    const bundled = path.join(utilityDir, 'bundle', 'entry.mjs');
    return existsSync(bundled) ? bundled : undefined;
}
