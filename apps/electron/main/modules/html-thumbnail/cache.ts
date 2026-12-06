import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, utimes, rename, rm, readdir } from "node:fs/promises";
import path from "node:path";
// v3 includes authorization scope (workspace vs exact-file) in the cache key.
export let HTML_THUMBNAIL_CACHE_VERSION = 'v3';
export let MAX_HTML_THUMBNAIL_CACHE_ENTRIES = 200;
export let MAX_HTML_THUMBNAIL_CACHE_BYTES = 24 * 1024 * 1024;
export let MAX_HTML_THUMBNAIL_SINGLE_BYTES = 512 * 1024;
const CACHE_FILE_PATTERN = /^[0-9a-f]{64}\.jpg$/;
export function buildHtmlThumbnailCacheKey(input) {
    const scopeKey = input.scope.kind === 'workspace'
        ? ['workspace', input.scope.rootDir]
        : ['exact-file', input.scope.filePath, input.scope.entryRoutePath];
    return createHash('sha256')
        .update(JSON.stringify([
        HTML_THUMBNAIL_CACHE_VERSION,
        input.canonicalFilePath,
        input.sizeBytes,
        Math.trunc(input.mtimeMs),
        scopeKey,
    ]))
        .digest('hex');
}
function openReadFlags() {
    return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
}
function openCreateFlags() {
    return (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0));
}
async function ensureSafeCacheDirectory(baseUserDataDir) {
    try {
        let current = path.resolve(baseUserDataDir);
        await mkdir(current, { recursive: true, mode: 0o700 });
        for (const segment of ['html-delivery-thumbnails', HTML_THUMBNAIL_CACHE_VERSION]) {
            current = path.join(current, segment);
            await mkdir(current, { recursive: true, mode: 0o700 });
            const info = await lstat(current);
            if (!info.isDirectory() || info.isSymbolicLink())
                return null;
        }
        return current;
    }
    catch {
        return null;
    }
}
export class HtmlThumbnailCache {
    constructor(getUserDataDir, options = {}) {
        this.getUserDataDir = getUserDataDir;
        this.options = options;
        this.mutationQueue = Promise.resolve();
    }
    maxEntries() {
        return this.options.maxEntries ?? MAX_HTML_THUMBNAIL_CACHE_ENTRIES;
    }
    maxBytes() {
        return this.options.maxBytes ?? MAX_HTML_THUMBNAIL_CACHE_BYTES;
    }
    maxSingleBytes() {
        return this.options.maxSingleBytes ?? MAX_HTML_THUMBNAIL_SINGLE_BYTES;
    }
    async read(cacheKey) {
        if (!/^[0-9a-f]{64}$/.test(cacheKey))
            return null;
        const dir = await ensureSafeCacheDirectory(this.getUserDataDir());
        if (!dir)
            return null;
        const filePath = path.join(dir, `${cacheKey}.jpg`);
        let handle = null;
        try {
            const info = await lstat(filePath);
            if (!info.isFile() ||
                info.isSymbolicLink() ||
                info.size <= 0 ||
                info.size > this.maxSingleBytes()) {
                return null;
            }
            handle = await open(filePath, openReadFlags());
            const openedInfo = await handle.stat();
            if (!openedInfo.isFile() || openedInfo.size <= 0 || openedInfo.size > this.maxSingleBytes()) {
                return null;
            }
            const bytes = await handle.readFile();
            const now = new Date();
            void utimes(filePath, now, now).catch(() => undefined);
            return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
        catch {
            return null;
        }
        finally {
            await handle?.close().catch(() => undefined);
        }
    }
    async write(cacheKey, bytes) {
        if (!/^[0-9a-f]{64}$/.test(cacheKey) ||
            bytes.byteLength <= 0 ||
            bytes.byteLength > this.maxSingleBytes()) {
            return;
        }
        const run = this.mutationQueue.then(async () => {
            const dir = await ensureSafeCacheDirectory(this.getUserDataDir());
            if (!dir)
                return;
            const target = path.join(dir, `${cacheKey}.jpg`);
            const temp = path.join(dir, `.tmp-${cacheKey}-${randomUUID()}`);
            let handle = null;
            try {
                handle = await open(temp, openCreateFlags(), 0o600);
                await handle.writeFile(bytes);
                await handle.close();
                handle = null;
                await rename(temp, target);
                await this.pruneDirectory(dir);
            }
            catch {
                // Disposable thumbnail cache failures never propagate to callers.
            }
            finally {
                await handle?.close().catch(() => undefined);
                await rm(temp, { force: true }).catch(() => undefined);
            }
        });
        this.mutationQueue = run.then(() => undefined, () => undefined);
        return run;
    }
    async pruneDirectory(dir) {
        const names = await readdir(dir).catch(() => []);
        const entries = [];
        for (const name of names) {
            if (!CACHE_FILE_PATTERN.test(name))
                continue;
            try {
                const info = await lstat(path.join(dir, name));
                if (!info.isFile() || info.isSymbolicLink()) {
                    await rm(path.join(dir, name), { force: true }).catch(() => undefined);
                    continue;
                }
                entries.push({ name, size: info.size, mtimeMs: info.mtimeMs });
            }
            catch {
                // Concurrent removals are harmless.
            }
        }
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
        let keptBytes = 0;
        let keptCount = 0;
        for (const entry of entries) {
            if (keptCount < this.maxEntries() && keptBytes + entry.size <= this.maxBytes()) {
                keptCount += 1;
                keptBytes += entry.size;
                continue;
            }
            await rm(path.join(dir, entry.name), { force: true }).catch(() => undefined);
        }
    }
}

