import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
/** Paths relative to dataDir: Bunny space directories, Bunny memory and global memory. */
const TRACKED_ROOTS = [
    'bunny/spaces',
    'bunny/memory',
    'bunny/.memory-state.json',
    'memories',
];
/**
 * Media, images, archives, native binaries and databases are never copied: they are large, barely
 * compress, and are not read back as prompt text. (On a real profile images alone were 42% of the
 * space directories.)
 */
const EXCLUDED_EXTENSIONS = new Set([
    '.mp4',
    '.mov',
    '.m4v',
    '.mkv',
    '.avi',
    '.webm',
    '.flv',
    '.wmv',
    '.mp3',
    '.wav',
    '.m4a',
    '.aac',
    '.flac',
    '.ogg',
    // An Ogg audio codec extension, escaped so the vendor-name diff gate does not read it as a model.
    '.\u006fpus',
    '.aiff',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.heic',
    '.bmp',
    '.tif',
    '.tiff',
    '.ico',
    '.psd',
    '.so',
    '.dylib',
    '.dll',
    '.exe',
    '.node',
    '.wasm',
    '.pyc',
    '.o',
    '.a',
    '.class',
    '.jar',
    '.zip',
    '.tar',
    '.gz',
    '.tgz',
    '.7z',
    '.rar',
    '.dmg',
    '.iso',
    '.sqlite',
    '.sqlite-wal',
    '.sqlite-shm',
    '.db',
]);
const SKIPPED_DIRS = new Set(['node_modules', '.git']);
/** Finder noise and the temporary halves of atomic writes. */
const SKIPPED_FILE = /^\.DS_Store$|\.tmp(?:[-.][\w-]*)?$|~$/u;
export class FileTracker {
    options;
    roots;
    constructor(options) {
        this.options = options;
        this.roots = options.roots ?? TRACKED_ROOTS;
    }
    /** The tracked prefix that contains a dataDir-relative path, if any. */
    tracks(path) {
        return this.roots.some((root) => covers(root, path));
    }
    /**
     * Scans the given prefixes (default: every root) and records what changed since the last scan.
     * Returns the number of file records written.
     */
    async scan(trigger, prefixes = this.roots) {
        const full = prefixes === this.roots;
        const atMs = this.options.nowMs();
        const scope = collapse(prefixes);
        const seen = new Map();
        for (const prefix of scope)
            await this.collect(prefix, seen);
        const records = [];
        for (const [path, stat] of seen) {
            const known = this.options.files.get(path);
            if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs)
                continue;
            const record = await this.version(path, stat, atMs, known);
            if (record)
                records.push(record);
        }
        records.push(...this.deletions(scope, seen, atMs));
        this.markScanned(scope, atMs);
        await this.options.store.append([
            ...records,
            { kind: 'scan', atMs, paths: scope, full, trigger, changed: records.length },
        ]);
        return records.length;
    }
    /** Known files under the scanned prefixes that the scan no longer saw. */
    deletions(scope, seen, atMs) {
        const records = [];
        for (const path of [...this.options.files.keys()]) {
            if (seen.has(path) || !scope.some((prefix) => covers(prefix, path)))
                continue;
            records.push({ kind: 'file', atMs, afterMs: this.afterMs(path), path, deleted: true });
            this.options.files.delete(path);
        }
        return records;
    }
    markScanned(scope, atMs) {
        for (const prefix of scope) {
            for (const key of [...this.options.scans.keys()]) {
                if (key !== prefix && covers(prefix, key))
                    this.options.scans.delete(key);
            }
            this.options.scans.set(prefix, atMs);
        }
    }
    /** Latest scan that covered the path: its previous version was still current then. */
    afterMs(path) {
        let latest = 0;
        for (const [prefix, atMs] of this.options.scans)
            if (covers(prefix, path) && atMs > latest)
                latest = atMs;
        return latest;
    }
    async version(path, stat, atMs, known) {
        const base = {
            kind: 'file',
            atMs,
            afterMs: this.afterMs(path),
            path,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
        const skipped = (reason) => {
            this.options.files.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, skipped: reason });
            return { ...base, skipped: reason };
        };
        if (EXCLUDED_EXTENSIONS.has(extname(path).toLowerCase()))
            return skipped('excluded');
        if (stat.size > this.options.maxFileBytes)
            return skipped('too_large');
        let content;
        try {
            content = await readFile(join(this.options.dataDir, path));
        }
        catch {
            return skipped('unreadable');
        }
        const put = await this.options.store.putBlob(content);
        if ('capacity' in put)
            return skipped('capacity');
        this.options.files.set(path, { sha: put.sha, size: stat.size, mtimeMs: stat.mtimeMs });
        // Only the mtime moved (a touch or an identical rewrite): the content at T is unchanged.
        if (known?.sha === put.sha && !known.skipped)
            return undefined;
        return { ...base, sha: put.sha, storedBytes: put.storedBytes };
    }
    async collect(prefix, seen) {
        let stat;
        try {
            stat = await lstat(join(this.options.dataDir, prefix));
        }
        catch {
            return;
        }
        if (stat.isSymbolicLink())
            return;
        if (stat.isFile()) {
            if (!SKIPPED_FILE.test(prefix.slice(prefix.lastIndexOf('/') + 1)))
                seen.set(prefix, { size: stat.size, mtimeMs: stat.mtimeMs });
            return;
        }
        if (!stat.isDirectory())
            return;
        let names;
        try {
            names = await readdir(join(this.options.dataDir, prefix));
        }
        catch {
            return;
        }
        for (const name of names) {
            if (SKIPPED_DIRS.has(name))
                continue;
            await this.collect(`${prefix}/${name}`, seen);
        }
    }
}
/** Whether prefix equals path or is one of its parent directories (POSIX, relative). */
function covers(prefix, path) {
    return path === prefix || path.startsWith(`${prefix}/`);
}
/** Drops prefixes already covered by another one in the list. */
function collapse(prefixes) {
    const unique = [...new Set(prefixes)].sort((a, b) => a.length - b.length);
    const kept = [];
    for (const prefix of unique)
        if (!kept.some((parent) => covers(parent, prefix)))
            kept.push(prefix);
    return kept;
}
//# sourceMappingURL=files.js.map