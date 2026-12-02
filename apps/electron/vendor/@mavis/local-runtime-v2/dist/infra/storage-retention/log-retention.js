import { lstat, open, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { constants } from 'node:fs';
import { DAY_MS } from './contracts.js';
const DEFAULT_LOG_RETENTION_DAYS = 7;
const NOTHING_DELETED = {
    logFilesDeleted: 0,
    logBytesDeleted: 0,
    retiredContextDebugDeleted: false,
    truncated: false,
};
/** The `logs` policy: the fixed diagnostic log roots and the retired context debug directory. */
export function createLogRetentionPolicy(dataDir) {
    return {
        name: 'logs',
        retention: {
            kind: 'age',
            setting: 'logsDays',
            defaultValue: DEFAULT_LOG_RETENTION_DAYS,
            unitMs: DAY_MS,
        },
        run: async ({ cutoffMs, consumeEntry, manual }) => {
            const result = await pruneTransientStorage({
                dataDir,
                cutoffMs,
                consumeEntry,
                truncateFiles: manual === true,
            });
            return {
                deletedEntries: result.logFilesDeleted + (result.retiredContextDebugDeleted ? 1 : 0),
                deletedBytes: result.logBytesDeleted,
                ...(result.truncated ? { truncated: true } : {}),
            };
        },
    };
}
/**
 * Post-ready retention for fixed diagnostic log roots and retired context debug.
 * Business temporary directories and workspaces are never discovered or traversed.
 */
async function pruneTransientStorage(options) {
    if (!(await isPlainDirectory(options.dataDir)))
        return NOTHING_DELETED;
    const cutoffMs = options.cutoffMs;
    if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0)
        return NOTHING_DELETED;
    const budget = createEntryBudget(options.consumeEntry);
    const retiredContextDebugDeleted = await removeRetiredContextDebug(options.dataDir);
    const context = {
        cutoffMs,
        budget,
        files: 0,
        bytes: 0,
        truncateFiles: options.truncateFiles === true,
    };
    for (const root of await resolveManagedLogRoots(options.dataDir)) {
        await pruneLogDirectory(root, context);
    }
    return {
        logFilesDeleted: context.files,
        logBytesDeleted: context.bytes,
        retiredContextDebugDeleted,
        truncated: budget.exhausted,
    };
}
async function removeRetiredContextDebug(dataDir) {
    const target = join(dataDir, 'debug');
    if (!(await isPlainDirectory(target)))
        return false;
    try {
        await rm(target, { recursive: true, force: true });
        return true;
    }
    catch {
        return false;
    }
}
async function resolveManagedLogRoots(dataDir) {
    const chains = [
        [dataDir, join(dataDir, 'logs')],
        [
            dataDir,
            join(dataDir, 'v2'),
            join(dataDir, 'v2', 'observability'),
            join(dataDir, 'v2', 'observability', 'logs'),
        ],
    ];
    const valid = await Promise.all(chains.map(async (chain) => (await Promise.all(chain.map(isPlainDirectory))).every(Boolean)));
    return chains.flatMap((chain, index) => {
        const root = chain.at(-1);
        return valid[index] && root ? [root] : [];
    });
}
async function pruneLogDirectory(root, context) {
    if (!(await isPlainDirectory(root)))
        return;
    await pruneLogChildren(root, context);
}
async function pruneLogChildren(directory, context) {
    if (!(await isPlainDirectory(directory)))
        return;
    const entries = await safeDirectoryEntries(directory);
    if (entries === undefined)
        return;
    for (const entry of entries) {
        if (!context.budget.consume())
            break;
        await pruneLogEntry(directory, entry, context);
    }
}
async function pruneLogEntry(directory, entry, context) {
    if (entry.isSymbolicLink())
        return;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
        await pruneLogSubdirectory(path, context);
        return;
    }
    if (!entry.isFile())
        return;
    await pruneLogFile(path, context);
}
async function pruneLogSubdirectory(path, context) {
    await pruneLogChildren(path, context);
    try {
        await rmdir(path);
    }
    catch {
        // Non-empty/current directories stay in place.
    }
}
async function pruneLogFile(path, context) {
    try {
        const info = await lstat(path);
        if (context.truncateFiles) {
            if (!(await truncateLogFile(path, info)))
                return;
        }
        else {
            if (info.mtimeMs >= context.cutoffMs)
                return;
            await rm(path, { force: true });
        }
        context.files += 1;
        context.bytes += info.size;
    }
    catch {
        // Unreadable or busy files stay for the next pass.
    }
}
async function truncateLogFile(path, info) {
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0)
        return false;
    const handle = await open(path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const current = await handle.stat();
        if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev)
            return false;
        await handle.truncate(0);
        return true;
    }
    finally {
        await handle.close();
    }
}
async function isPlainDirectory(path) {
    try {
        const info = await lstat(path);
        return info.isDirectory() && !info.isSymbolicLink();
    }
    catch {
        return false;
    }
}
async function safeDirectoryEntries(path) {
    try {
        return await readdir(path, { withFileTypes: true });
    }
    catch {
        return undefined;
    }
}
function createEntryBudget(consumeEntry) {
    const budget = {
        exhausted: false,
        consume: () => {
            if (consumeEntry())
                return true;
            budget.exhausted = true;
            return false;
        },
    };
    return budget;
}
//# sourceMappingURL=log-retention.js.map