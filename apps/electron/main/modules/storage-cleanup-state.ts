import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import path from "node:path";
/** Only the browser cache cadence persists; cleanup history has no reader. */
export function createStorageCleanupState(userDataDir) {
    const file = path.join(userDataDir, 'storage-history', 'cleanups.json');
    return {
        async loadBrowserCacheCleanedAt() {
            try {
                const parsed = JSON.parse(await readFile(file, 'utf8'));
                // Migrate the previous private history format without retaining its other fields.
                const entries = Array.isArray(parsed) ? parsed : [parsed];
                return entries.reduce((latest, entry) => {
                    const value = entry && typeof entry === 'object'
                        ? Reflect.get(entry, 'browserCacheCleanedAtMs')
                        : undefined;
                    return typeof value === 'number' && Number.isFinite(value) && value >= 0
                        ? Math.max(latest, value)
                        : latest;
                }, 0);
            }
            catch {
                return 0;
            }
        },
        async saveBrowserCacheCleanedAt(browserCacheCleanedAtMs) {
            await mkdir(path.dirname(file), { recursive: true });
            const temporary = `${file}.tmp`;
            await writeFile(temporary, JSON.stringify({ schemaVersion: 2, browserCacheCleanedAtMs }), {
                mode: 0o600,
            });
            await rename(temporary, file);
        },
    };
}
