/**
 * Content-addressed blob store plus an append-only journal for the Bunny state history.
 *
 * Layout under the history directory:
 *   meta.json              {schemaVersion, dataDir, createdAtMs}
 *   journal.jsonl          one HistoryRecord per line, append-only
 *   blobs/<aa>/<sha256>.gz gzip of the file content, written once per distinct content
 *
 * The journal is the only index: replaying it gives the last known state of every tracked file
 * and setting, so a restarted recorder neither re-records unchanged files nor loses its cap.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
const STATE_HISTORY_SCHEMA_VERSION = 1;
const META_FILE = 'meta.json';
const JOURNAL_FILE = 'journal.jsonl';
export function settingKey(store, key) {
    return `${store}\u0000${key}`;
}
function sha256(content) {
    return createHash('sha256').update(content).digest('hex');
}
export class StateHistoryStore {
    dir;
    maxBlobBytes;
    nowMs;
    blobBytes = 0;
    capacityReached = false;
    writes = Promise.resolve();
    constructor(dir, maxBlobBytes, nowMs) {
        this.dir = dir;
        this.maxBlobBytes = maxBlobBytes;
        this.nowMs = nowMs;
    }
    /**
     * Creates the directory on first use and replays the journal. A history directory written for
     * another dataDir is refused, so two profiles never interleave one journal.
     */
    async open(dataDir) {
        await mkdir(join(this.dir, 'blobs'), { recursive: true });
        const metaPath = join(this.dir, META_FILE);
        if (existsSync(metaPath)) {
            const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
            if (meta.dataDir !== dataDir) {
                throw new Error(`state history at ${this.dir} belongs to ${String(meta.dataDir)}, not ${dataDir}`);
            }
        }
        else {
            const meta = {
                schemaVersion: STATE_HISTORY_SCHEMA_VERSION,
                dataDir,
                createdAtMs: this.nowMs(),
            };
            await writeFile(`${metaPath}.tmp`, `${JSON.stringify(meta, null, 2)}\n`);
            await rename(`${metaPath}.tmp`, metaPath);
        }
        const state = replayJournal(readJournal(join(this.dir, JOURNAL_FILE)));
        this.blobBytes = state.blobBytes;
        this.capacityReached = state.capacityReached;
        return state;
    }
    append(records) {
        if (records.length === 0)
            return this.writes;
        const text = records.map((record) => `${JSON.stringify(record)}\n`).join('');
        const previous = this.writes;
        this.writes = (async () => {
            await previous;
            await appendFile(join(this.dir, JOURNAL_FILE), text);
        })();
        return this.writes;
    }
    /**
     * Stores one content once. Over the byte cap nothing new is written: the caller records the
     * file as skipped ('capacity') and the store appends one capacity record the first time.
     */
    async putBlob(content) {
        const sha = sha256(content);
        const path = blobPath(this.dir, sha);
        if (existsSync(path))
            return { sha, storedBytes: 0 };
        const zipped = gzipSync(content);
        if (this.blobBytes + zipped.length > this.maxBlobBytes) {
            if (!this.capacityReached) {
                this.capacityReached = true;
                await this.append([
                    {
                        kind: 'capacity',
                        atMs: this.nowMs(),
                        blobBytes: this.blobBytes,
                        limitBytes: this.maxBlobBytes,
                    },
                ]);
            }
            return { sha, capacity: true };
        }
        await mkdir(join(this.dir, 'blobs', sha.slice(0, 2)), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, zipped);
        await rename(tmp, path);
        this.blobBytes += zipped.length;
        return { sha, storedBytes: zipped.length };
    }
    /** Resolves once every append issued so far is on disk. */
    flushed() {
        return this.writes;
    }
}
/** @internal Exported only for focused tests. */
export function blobPath(dir, sha) {
    return join(dir, 'blobs', sha.slice(0, 2), `${sha}.gz`);
}
function readJournal(path) {
    if (!existsSync(path))
        return [];
    const records = [];
    for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line)
            continue;
        try {
            records.push(JSON.parse(line));
        }
        catch {
            // A torn last line from a crash: everything before it is still valid.
        }
    }
    return records;
}
function replayFile(files, record) {
    if (record.deleted) {
        files.delete(record.path);
        return;
    }
    files.set(record.path, {
        size: record.size ?? 0,
        mtimeMs: record.mtimeMs ?? 0,
        ...(record.sha ? { sha: record.sha } : {}),
        ...(record.skipped ? { skipped: record.skipped } : {}),
    });
}
function replaySetting(settings, record) {
    const key = settingKey(record.store, record.key);
    if (record.removed)
        settings.delete(key);
    else
        settings.set(key, record.new);
}
/** @internal Exported only for focused tests. */
export function replayJournal(records) {
    const state = {
        files: new Map(),
        settings: new Map(),
        scans: new Map(),
        blobBytes: 0,
        capacityReached: false,
    };
    for (const record of records) {
        switch (record.kind) {
            case 'file':
                state.blobBytes += record.storedBytes ?? 0;
                replayFile(state.files, record);
                break;
            case 'setting':
                replaySetting(state.settings, record);
                break;
            case 'scan':
                for (const path of record.paths)
                    state.scans.set(path, record.atMs);
                break;
            case 'capacity':
                state.capacityReached = true;
                break;
            default:
                break;
        }
    }
    return state;
}
//# sourceMappingURL=store.js.map