/**
 * Storage usage for Settings > Storage.
 *
 * The main process owns filesystem traversal so the renderer never walks the
 * data directory. The scan only reads metadata (`readdir` / `lstat`) plus each
 * Session history `manifest.json`; it never follows symlinks and never writes.
 *
 * Every byte below the data directory lands in exactly one bucket (first
 * matching path rule wins), so the buckets always add up to `totalBytes`.
 * Worktree subtrees are skipped by the data directory walk and measured once,
 * on their own, so they are never counted twice.
 */
import { readdir, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { EMBEDDED_BROWSER_PARTITION, MINIAPP_BROWSER_PARTITION } from "../browser/partitions";
import { STORAGE_BUCKETS } from "@mavis/shared/storage-usage";
/** Directory names fixed by local-runtime-v2 `session-history-paths.ts`. */
const V2_DIRECTORY = 'v2';
const SESSION_HISTORY_DIRECTORY = 'sessions';
const LEGACY_SESSION_DIRECTORY = 'sessions';
/** Linked worktrees kept inside the data directory (`<dataDir>/worktrees/<name>`). */
const DATA_DIR_WORKTREES_DIRECTORY = 'worktrees';
/** `sessions/YYYY/MM/DD/<session dir>`: entries listed at level 4 are Session directories. */
const SESSION_DIRECTORY_LEVEL = 4;
const SESSION_DIRECTORY_SUFFIX = /-session_([A-Za-z0-9_-]+)$/u;
const MANIFEST_FILE = 'manifest.json';
const MAX_MANIFEST_BYTES = 64 * 1024;
export let DEFAULT_STORAGE_SCAN_MAX_ENTRIES = 2000000;
export let DEFAULT_STORAGE_SCAN_TIME_BUDGET_MS = 90000;
export let DEFAULT_STORAGE_SCAN_CONCURRENCY = 32;
/** Each measured directory gets its own budget so one huge worktree cannot zero the rest. */
export let DEFAULT_PATH_MAX_ENTRIES = 1000000;
export let DEFAULT_PATH_TIME_BUDGET_MS = 30000;
/** Paths still waiting when this runs out are reported as `not_measured`, never as 0 B. */
export let DEFAULT_MEASURE_TOTAL_TIME_BUDGET_MS = 240000;
export let MAX_MEASURED_PATHS = 500;
/** Children of one directory are processed in bounded chunks to cap pending work. */
const DIRECTORY_CHUNK_SIZE = 256;
/**
 * Where a byte belongs. The renderer folds these into the five user-facing
 * categories; `plugins` and `other` (runtime essentials) are never shown.
 */
/** Top-level data directory entries. Anything not listed is runtime data (`other`). */
const TOP_LEVEL_BUCKETS = {
    workspace: 'my_files_workspace',
    'bunny-backups': 'cache_backups',
    'context-snapshots': 'cache_legacy',
    'context-replacements': 'cache_legacy',
    'background-tasks': 'conversation_task_outputs',
    logs: 'cache_logs',
    debug: 'cache_logs',
    cache: 'cache_logs',
    'computer-use': 'cache_logs',
    plugins: 'plugins',
};
/** `<dataDir>/v2/*` entries. */
const V2_BUCKETS = {
    assets: 'conversation_attachments',
    observability: 'cache_logs',
    'plugin-cache': 'cache_logs',
    'plugin-marketplaces': 'cache_logs',
    'plugin-hook-cache': 'cache_logs',
    // Internal-build capture data: not part of smart cleanup and never named in the UI.
    'llm-context-inspector': 'other',
    'runtime-owner-leases': 'cache_logs',
    workspaces: 'cache_logs',
    runs: 'cache_legacy',
    'final-summaries': 'cache_legacy',
    'context-snapshots': 'cache_legacy',
    'plugin-data': 'plugins',
};
/** v1 history copies left in Session directories (removed by the legacy_history retention). */
const LEGACY_SESSION_FILES = new Set(['ledger.jsonl', 'snapshot.json', 'display.jsonl']);
/** The main Runtime database; its Session projections are the conversation index. */
const RUNTIME_DATABASE = /^runtime-state\.sqlite(?:-wal|-shm|-journal)?$/u;
/** Chromium caches at the Electron userData root (self-managed by Chromium). */
const APPLICATION_CACHE_DIRECTORIES = [
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
];
const BROWSER_PARTITIONS_DIRECTORY = 'Partitions';
const EMBEDDED_PARTITION_DIRECTORIES = new Set([EMBEDDED_BROWSER_PARTITION, MINIAPP_BROWSER_PARTITION].map((name) => name.slice('persist:'.length)));
const PARTITION_CACHE_DIRECTORIES = new Set(['Cache', 'Code Cache']);
/** Bucket for one entry directly inside a Session history directory. */
export function sessionEntryBucket(name) {
    if (name === '.repair-backups')
        return 'cache_backups';
    if (LEGACY_SESSION_FILES.has(name))
        return 'cache_legacy';
    if (name.startsWith('.history-mutation-') || name.endsWith('.tmp'))
        return 'cache_logs';
    // Internal-build capture data: counted as runtime data, never as cache.
    if (name === 'llm-context-inspector')
        return 'other';
    return 'conversation_history';
}
function createLimiter(maxConcurrent) {
    let active = 0;
    const waiting = [];
    return async (task) => {
        if (active >= maxConcurrent) {
            await new Promise((resolve) => waiting.push(resolve));
        }
        active += 1;
        try {
            return await task();
        }
        finally {
            active -= 1;
            waiting.shift()?.();
        }
    };
}
function createWalkContext(options = {}, excluded = new Set()) {
    const now = options.now ?? Date.now;
    const concurrency = Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_STORAGE_SCAN_CONCURRENCY));
    return {
        remainingEntries: Math.max(0, Math.trunc(options.maxEntries ?? DEFAULT_STORAGE_SCAN_MAX_ENTRIES)),
        deadlineMs: now() + Math.max(0, options.timeBudgetMs ?? DEFAULT_STORAGE_SCAN_TIME_BUDGET_MS),
        now,
        truncated: false,
        scannedEntries: 0,
        limit: createLimiter(concurrency),
        excluded,
        excludedHits: [],
    };
}
function consumeEntry(context) {
    if (context.truncated)
        return false;
    if (context.remainingEntries <= 0 || context.now() > context.deadlineMs) {
        context.truncated = true;
        return false;
    }
    context.remainingEntries -= 1;
    context.scannedEntries += 1;
    return true;
}
async function safeReaddir(directory, context) {
    try {
        return await context.limit(() => context.truncated ? Promise.resolve(undefined) : readdir(directory, { withFileTypes: true }));
    }
    catch {
        return undefined;
    }
}
async function fileBytes(target, context) {
    try {
        // Work queued before the budget ran out is skipped instead of overrunning it.
        const info = await context.limit(() => context.truncated ? Promise.resolve(undefined) : lstat(target));
        return info?.isFile() ? info.size : 0;
    }
    catch {
        return 0;
    }
}
async function sumInChunks(items, measure) {
    let total = 0;
    for (let index = 0; index < items.length; index += DIRECTORY_CHUNK_SIZE) {
        const sizes = await Promise.all(items.slice(index, index + DIRECTORY_CHUNK_SIZE).map(measure));
        for (const size of sizes)
            total += size;
    }
    return total;
}
function normalizePathKey(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
const isPlainDirectory = (entry) => entry.isDirectory() && !entry.isSymbolicLink();
/** Bytes for one directory entry; symlinks and special files count as zero. */
async function measureEntry(parent, entry, context) {
    if (!consumeEntry(context))
        return 0;
    if (entry.isSymbolicLink())
        return 0;
    const target = path.join(parent, entry.name);
    if (entry.isFile())
        return fileBytes(target, context);
    if (!entry.isDirectory())
        return 0;
    if (context.excluded.size > 0 && context.excluded.has(normalizePathKey(target))) {
        // A worktree: counted once, by the worktree measurement, never here.
        context.excludedHits.push(target);
        return 0;
    }
    return measureDirectoryChildren(target, context);
}
async function measureDirectoryChildren(directory, context) {
    const entries = await safeReaddir(directory, context);
    if (!entries)
        return 0;
    return sumInChunks(entries, (entry) => measureEntry(directory, entry, context));
}
function emptyBuckets() {
    return Object.fromEntries(STORAGE_BUCKETS.map((bucket) => [bucket, 0]));
}
async function measureInto(parent, entry, bucket, context, buckets) {
    const bytes = await measureEntry(parent, entry, context);
    buckets[bucket] += bytes;
    return bytes;
}
/** Decode the `session_<base64url>` suffix written by `session-history-paths.ts`. */
export function decodeSessionIdFromHistoryDirName(name) {
    const encoded = SESSION_DIRECTORY_SUFFIX.exec(name)?.[1];
    if (!encoded)
        return undefined;
    try {
        const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
        // eslint-disable-next-line no-control-regex
        if (!decoded || decoded === 'unknown-session' || /[\u0000-\u001f\ufffd]/u.test(decoded)) {
            return undefined;
        }
        return decoded;
    }
    catch {
        return undefined;
    }
}
async function readManifestSessionId(sessionDir, context) {
    const manifest = path.join(sessionDir, MANIFEST_FILE);
    try {
        const info = await context.limit(() => lstat(manifest));
        if (!info.isFile() || info.size > MAX_MANIFEST_BYTES)
            return undefined;
        const value = JSON.parse(await context.limit(() => readFile(manifest, 'utf8')));
        const sessionId = value !== null && typeof value === 'object' ? Reflect.get(value, 'sessionId') : undefined;
        return typeof sessionId === 'string' && sessionId.trim() ? sessionId : undefined;
    }
    catch {
        return undefined;
    }
}
/** One Session directory: conversation content is attributed, the rest goes to cache buckets. */
async function measureSessionDirectory(sessionDir, context, buckets) {
    const entries = await safeReaddir(sessionDir, context);
    if (!entries)
        return { total: 0, conversation: 0 };
    let conversation = 0;
    const total = await sumInChunks(entries, async (entry) => {
        const bucket = sessionEntryBucket(entry.name);
        const bytes = await measureInto(sessionDir, entry, bucket, context, buckets);
        if (bucket === 'conversation_history')
            conversation += bytes;
        return bytes;
    });
    return { total, conversation };
}
async function measureSessionHistoryLevel(directory, depth, context, accumulator, buckets) {
    const entries = await safeReaddir(directory, context);
    if (!entries)
        return 0;
    return sumInChunks(entries, async (entry) => {
        if (!isPlainDirectory(entry)) {
            return measureInto(directory, entry, 'conversation_history', context, buckets).then((bytes) => {
                accumulator.unattributedBytes += bytes;
                return bytes;
            });
        }
        if (!consumeEntry(context))
            return 0;
        const child = path.join(directory, entry.name);
        if (depth < SESSION_DIRECTORY_LEVEL) {
            return measureSessionHistoryLevel(child, depth + 1, context, accumulator, buckets);
        }
        const { total, conversation } = await measureSessionDirectory(child, context, buckets);
        const sessionId = (await readManifestSessionId(child, context)) ??
            decodeSessionIdFromHistoryDirName(entry.name);
        if (sessionId) {
            accumulator.bytesBySession.set(sessionId, (accumulator.bytesBySession.get(sessionId) ?? 0) + conversation);
        }
        else {
            accumulator.unattributedBytes += conversation;
        }
        return total;
    });
}
async function measureLegacySessions(directory, context, legacy, buckets) {
    const entries = await safeReaddir(directory, context);
    if (!entries)
        return 0;
    return sumInChunks(entries, async (entry) => {
        const bytes = await measureInto(directory, entry, 'conversation_history', context, buckets);
        if (isPlainDirectory(entry))
            legacy.push({ name: entry.name, bytes });
        return bytes;
    });
}
/** `<dataDir>/v2/sqlite`: migration backups are cache, the main database is the conversation index. */
async function measureSqliteDirectory(directory, context, buckets) {
    const entries = await safeReaddir(directory, context);
    if (!entries)
        return 0;
    return sumInChunks(entries, (entry) => {
        const bucket = entry.name === 'backups'
            ? 'cache_backups'
            : RUNTIME_DATABASE.test(entry.name)
                ? 'conversation_index'
                : 'other';
        return measureInto(directory, entry, bucket, context, buckets);
    });
}
async function measureNamedChildren(directory, context, buckets, bucketFor) {
    const entries = await safeReaddir(directory, context);
    if (!entries)
        return 0;
    return sumInChunks(entries, (entry) => measureInto(directory, entry, bucketFor(entry.name), context, buckets));
}
function topLevelBucket(name) {
    if (/^sqlite\.db/u.test(name))
        return 'cache_legacy';
    return TOP_LEVEL_BUCKETS[name] ?? 'other';
}
export class StorageUsageError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'StorageUsageError';
    }
}

async function assertPlainDirectory(target) {
    try {
        const info = await lstat(target);
        if (info.isDirectory())
            return;
    }
    catch {
        // Reported below.
    }
    throw new StorageUsageError('data_dir_unavailable', `Data directory is unavailable: ${target}`);
}
async function classifyPath(requested) {
    if (!requested.trim() || !path.isAbsolute(requested) || requested.includes('\0')) {
        return 'invalid_path';
    }
    try {
        const info = await lstat(requested);
        return info.isDirectory() ? undefined : 'not_directory';
    }
    catch (cause) {
        const code = cause?.code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : 'unreadable';
    }
}
/** One directory with its own entry/time budget. */
async function measureOneDirectory(requested, options) {
    const error = await classifyPath(requested);
    if (error)
        return { path: requested, bytes: 0, truncated: false, error };
    const context = createWalkContext({
        maxEntries: DEFAULT_PATH_MAX_ENTRIES,
        timeBudgetMs: DEFAULT_PATH_TIME_BUDGET_MS,
        ...options,
    });
    const bytes = await measureDirectoryChildren(requested, context);
    return { path: requested, bytes, truncated: context.truncated };
}
async function scanBrowserData(userDataDir, options) {
    const root = path.resolve(userDataDir);
    if ((await classifyPath(root)) !== undefined)
        return undefined;
    const context = createWalkContext({
        maxEntries: DEFAULT_PATH_MAX_ENTRIES,
        timeBudgetMs: DEFAULT_PATH_TIME_BUDGET_MS,
        ...options,
    });
    let profileBytes = 0;
    const partitionsDir = path.join(root, BROWSER_PARTITIONS_DIRECTORY);
    const partitionEntries = (await safeReaddir(partitionsDir, context)) ?? [];
    let totalBytes = 0;
    let cacheBytes = 0;
    for (const entry of partitionEntries) {
        if (!isPlainDirectory(entry) || !EMBEDDED_PARTITION_DIRECTORIES.has(entry.name)) {
            totalBytes += await measureEntry(partitionsDir, entry, context);
            continue;
        }
        if (!consumeEntry(context))
            continue;
        const partition = path.join(partitionsDir, entry.name);
        const children = (await safeReaddir(partition, context)) ?? [];
        for (const child of children) {
            const bytes = await measureEntry(partition, child, context);
            if (isPlainDirectory(child) && PARTITION_CACHE_DIRECTORIES.has(child.name))
                cacheBytes += bytes;
            else
                profileBytes += bytes;
            totalBytes += bytes;
        }
    }
    const rootEntries = (await safeReaddir(root, context)) ?? [];
    for (const entry of rootEntries) {
        if (!APPLICATION_CACHE_DIRECTORIES.includes(entry.name) || !isPlainDirectory(entry))
            continue;
        const bytes = await measureEntry(root, entry, context);
        totalBytes += bytes;
    }
    return {
        totalBytes,
        profileBytes,
        cacheBytes,
        truncated: context.truncated,
    };
}
/** Walk the whole local data directory once and attribute every byte to one bucket. */
export async function scanStorageUsage(dataDir, options = {}) {
    const root = path.resolve(dataDir);
    await assertPlainDirectory(root);
    const now = options.now ?? Date.now;
    const startedAtMs = now();
    const excluded = new Set((options.excludePaths ?? [])
        .filter((value) => typeof value === 'string' && path.isAbsolute(value))
        .map(normalizePathKey)
        .filter((key) => key !== normalizePathKey(root)));
    const context = createWalkContext(options, excluded);
    const buckets = emptyBuckets();
    const accumulator = {
        bytesBySession: new Map(),
        unattributedBytes: 0,
    };
    const legacySessionDirs = [];
    const topEntries = (await safeReaddir(root, context)) ?? [];
    const find = (entries, name) => entries.find((entry) => entry.name === name && isPlainDirectory(entry));
    const legacyEntry = find(topEntries, LEGACY_SESSION_DIRECTORY);
    const v2Entry = find(topEntries, V2_DIRECTORY);
    const worktreesEntry = find(topEntries, DATA_DIR_WORKTREES_DIRECTORY);
    const v2Root = path.join(root, V2_DIRECTORY);
    const v2Entries = v2Entry && consumeEntry(context) ? ((await safeReaddir(v2Root, context)) ?? []) : [];
    const historyEntry = find(v2Entries, SESSION_HISTORY_DIRECTORY);
    // Phase 1: Session-owned directories first, so conversation totals stay
    // exact when the budget later truncates the rest.
    let totalBytes = 0;
    if (historyEntry && consumeEntry(context)) {
        totalBytes += await measureSessionHistoryLevel(path.join(v2Root, historyEntry.name), 1, context, accumulator, buckets);
    }
    if (legacyEntry && consumeEntry(context)) {
        totalBytes += await measureLegacySessions(path.join(root, legacyEntry.name), context, legacySessionDirs, buckets);
    }
    // Phase 2: everything else in the data directory, by path rule.
    totalBytes += await sumInChunks(v2Entries.filter((entry) => entry !== historyEntry), async (entry) => {
        if (entry.name === 'sqlite' && isPlainDirectory(entry)) {
            if (!consumeEntry(context))
                return 0;
            return measureSqliteDirectory(path.join(v2Root, entry.name), context, buckets);
        }
        return measureInto(v2Root, entry, V2_BUCKETS[entry.name] ?? 'other', context, buckets);
    });
    totalBytes += await sumInChunks(topEntries.filter((entry) => entry !== legacyEntry && entry !== v2Entry && entry !== worktreesEntry), async (entry) => {
        if (entry.name === 'bunny' && isPlainDirectory(entry)) {
            if (!consumeEntry(context))
                return 0;
            return measureNamedChildren(path.join(root, entry.name), context, buckets, (name) => name === 'spaces' ? 'my_files_bunny' : 'other');
        }
        if (entry.name === 'captures' && isPlainDirectory(entry)) {
            if (!consumeEntry(context))
                return 0;
            return measureNamedChildren(path.join(root, entry.name), context, buckets, (name) => name === 'cache' ? 'cache_logs' : 'other');
        }
        return measureInto(root, entry, topLevelBucket(entry.name), context, buckets);
    });
    // Phase 3: worktrees inside the data directory, each measured once with its own budget.
    const worktreePaths = [];
    if (worktreesEntry) {
        const worktreesRoot = path.join(root, worktreesEntry.name);
        for (const entry of (await safeReaddir(worktreesRoot, context)) ?? []) {
            if (isPlainDirectory(entry))
                worktreePaths.push(path.join(worktreesRoot, entry.name));
            else
                totalBytes += await measureInto(worktreesRoot, entry, 'other', context, buckets);
        }
    }
    worktreePaths.push(...context.excludedHits);
    const pathBudget = {
        maxEntries: options.pathMaxEntries ?? DEFAULT_PATH_MAX_ENTRIES,
        timeBudgetMs: options.pathTimeBudgetMs ?? DEFAULT_PATH_TIME_BUDGET_MS,
        concurrency: options.concurrency,
        now,
    };
    const dataDirWorktrees = [];
    for (const worktreePath of [...new Set(worktreePaths)]) {
        dataDirWorktrees.push(await measureOneDirectory(worktreePath, pathBudget));
    }
    // Phase 4: embedded browser data in the Electron userData directory.
    const browserData = options.userDataDir
        ? await scanBrowserData(options.userDataDir, pathBudget)
        : undefined;
    return {
        dataDir: root,
        scannedAtMs: now(),
        durationMs: Math.max(0, now() - startedAtMs),
        totalBytes,
        buckets,
        scannedEntries: context.scannedEntries,
        truncated: context.truncated,
        sessionHistories: [...accumulator.bytesBySession.entries()]
            .map(([sessionId, bytes]) => ({ sessionId, bytes }))
            .sort((a, b) => b.bytes - a.bytes),
        legacySessionDirs: legacySessionDirs.sort((a, b) => b.bytes - a.bytes),
        unattributedSessionBytes: accumulator.unattributedBytes,
        dataDirWorktrees,
        myFilesDirectories: await existingMyFilesDirectories(root),
        ...(browserData ? { browserData } : {}),
    };
}
/** Directory existence is separate from size: an empty folder is still useful to open. */
async function existingMyFilesDirectories(root) {
    const workspacePath = path.join(root, 'workspace');
    const bunnySpacesPath = path.join(root, 'bunny', 'spaces');
    const workspace = await isExistingDirectory(workspacePath);
    const bunnySpaces = (await isExistingDirectory(path.join(root, 'bunny'))) &&
        (await isExistingDirectory(bunnySpacesPath));
    return {
        ...(workspace ? { workspace: workspacePath } : {}),
        ...(bunnySpaces ? { bunnySpaces: bunnySpacesPath } : {}),
    };
}
async function isExistingDirectory(target) {
    try {
        const info = await lstat(target);
        return info.isDirectory() && !info.isSymbolicLink();
    }
    catch {
        return false;
    }
}
/**
 * Measure caller-provided directories (linked worktrees live outside dataDir).
 * Only absolute, existing, non-symlink directories are measured. Each path has
 * its own entry/time budget, so a large worktree yields a lower bound for
 * itself instead of silently leaving later worktrees at 0 B; paths left when
 * the request deadline passes are reported as `not_measured`.
 */
export async function measureDirectories(paths, options = {}) {
    const now = options.now ?? Date.now;
    const deadlineMs = now() + Math.max(0, options.totalTimeBudgetMs ?? DEFAULT_MEASURE_TOTAL_TIME_BUDGET_MS);
    const unique = [
        ...new Set(paths.filter((value) => typeof value === 'string')),
    ].slice(0, MAX_MEASURED_PATHS);
    const results = [];
    for (const requested of unique) {
        if (now() > deadlineMs) {
            results.push({ path: requested, bytes: 0, truncated: true, error: 'not_measured' });
            continue;
        }
        results.push(await measureOneDirectory(requested, {
            maxEntries: options.maxEntries ?? DEFAULT_PATH_MAX_ENTRIES,
            timeBudgetMs: Math.min(options.timeBudgetMs ?? DEFAULT_PATH_TIME_BUDGET_MS, Math.max(0, deadlineMs - now())),
            concurrency: options.concurrency,
            now,
        }));
    }
    return results;
}
/** Keeps one in-flight scan per process so repeated refresh clicks never stack walks. */
export function createStorageUsageScanner(deps) {
    const runScan = deps.scan ??
        ((dataDir, options) => scanStorageUsage(dataDir, options));
    let inflight = null;
    const scanner = {
        scan(options = {}) {
            const dataDir = path.resolve(deps.resolveDataDir());
            if (inflight && normalizePathKey(inflight.dataDir) === normalizePathKey(dataDir)) {
                if (!options.fresh)
                    return inflight.promise;
                return inflight.promise
                    .catch(() => undefined)
                    .then(() => scanner.scan({ excludePaths: options.excludePaths }));
            }
            const userDataDir = deps.resolveUserDataDir?.();
            const promise = runScan(dataDir, {
                ...(options.excludePaths ? { excludePaths: options.excludePaths } : {}),
                ...(userDataDir ? { userDataDir } : {}),
            }).finally(() => {
                if (inflight?.promise === promise)
                    inflight = null;
            });
            inflight = { dataDir, promise };
            return promise;
        },
    };
    return scanner;
}
