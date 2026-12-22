import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WorkShareError } from '../errors.js';
/** Packed works live 10 minutes; an unpublished pack is never reused across processes. */
export const SHARE_PACK_TTL_MS = 10 * 60 * 1000;
/**
 * Process-scoped temporary packs under `<dataDir>/v2/share-pack/<instanceId>/`.
 *
 * Short-lived CLI processes (for example `mcode plugin list`) share `<dataDir>` with a
 * running Desktop runtime, so each store owns only its own instance subdirectory and
 * never removes the shared parent root on startup or shutdown.
 */
export class SharePackStore {
    root;
    nowMs;
    instanceId = randomUUID();
    instanceRoot;
    packs = new Map();
    timers = new Map();
    sweptStale;
    createdInstanceRoot = false;
    constructor(root, nowMs = Date.now) {
        this.root = root;
        this.nowMs = nowMs;
        this.instanceRoot = path.join(root, this.instanceId);
    }
    async put(input) {
        await this.sweepStaleOnce();
        // Ensure the directory before every write so an older CLI build that still removes
        // `<root>` on exit cannot leave a long-lived Desktop runtime unable to pack.
        await mkdir(this.instanceRoot, { recursive: true });
        this.createdInstanceRoot = true;
        const packId = randomUUID();
        const archivePath = path.join(this.instanceRoot, `${packId}.zip`);
        await writeFile(archivePath, input.archive, { flag: 'wx', mode: 0o600 });
        const pack = {
            packId,
            kind: input.kind,
            shareKind: input.shareKind,
            name: input.name,
            archivePath,
            archiveSha256: input.archiveSha256,
            contentDigest: input.contentDigest,
            sizeBytes: input.archive.length,
            summaryJson: input.summaryJson,
            expiresAtMs: this.nowMs() + SHARE_PACK_TTL_MS,
        };
        this.packs.set(packId, pack);
        const timer = setTimeout(() => void this.discard(packId), SHARE_PACK_TTL_MS);
        timer.unref?.();
        this.timers.set(packId, timer);
        return pack;
    }
    /** Returns the pack and its bytes, or fails with `WORK_SHARE_PACK_EXPIRED`. */
    async read(packId) {
        const pack = this.packs.get(packId);
        if (!pack || pack.expiresAtMs <= this.nowMs()) {
            if (pack)
                await this.discard(packId);
            throw new WorkShareError('WORK_SHARE_PACK_EXPIRED', 'Share package expired; pack again');
        }
        try {
            return { pack, archive: await readFile(pack.archivePath) };
        }
        catch (error) {
            if (isMissingFileError(error)) {
                await this.discard(packId);
                throw new WorkShareError('WORK_SHARE_PACK_EXPIRED', 'Share package expired; pack again', {
                    cause: error,
                });
            }
            throw error;
        }
    }
    async discard(packId) {
        const pack = this.packs.get(packId);
        clearTimeout(this.timers.get(packId));
        this.timers.delete(packId);
        this.packs.delete(packId);
        if (pack)
            await rm(pack.archivePath, { force: true });
    }
    async close() {
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
        this.packs.clear();
        if (!this.createdInstanceRoot)
            return;
        this.createdInstanceRoot = false;
        await rm(this.instanceRoot, { recursive: true, force: true });
    }
    sweepStaleOnce() {
        this.sweptStale ??= this.sweepStaleEntries();
        return this.sweptStale;
    }
    /** Best-effort cleanup of crashed-instance directories and legacy root archives past TTL. */
    async sweepStaleEntries() {
        let entries;
        try {
            entries = await readdir(this.root);
        }
        catch {
            return;
        }
        const cutoffMs = this.nowMs() - SHARE_PACK_TTL_MS;
        await Promise.all(entries.map(async (name) => {
            if (name === this.instanceId)
                return;
            const entryPath = path.join(this.root, name);
            try {
                const stat = await lstat(entryPath);
                if (stat.mtimeMs < cutoffMs) {
                    await rm(entryPath, { recursive: true, force: true });
                }
            }
            catch {
                // Concurrent removal or transient lookup failure; never block packing.
            }
        }));
    }
}
function isMissingFileError(error) {
    return (typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT');
}
//# sourceMappingURL=pack-store.js.map