import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WorkShareError } from '../errors.js';
/** Packed works live 10 minutes; an unpublished pack is never reused across processes. */
export const SHARE_PACK_TTL_MS = 10 * 60 * 1000;
/** Process-scoped temporary packs under `<dataDir>/v2/share-pack/`. */
export class SharePackStore {
    root;
    nowMs;
    packs = new Map();
    timers = new Map();
    initialized;
    constructor(root, nowMs = Date.now) {
        this.root = root;
        this.nowMs = nowMs;
    }
    async put(input) {
        await this.ensureRoot();
        const packId = randomUUID();
        const archivePath = path.join(this.root, `${packId}.zip`);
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
        return { pack, archive: await readFile(pack.archivePath) };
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
        await rm(this.root, { recursive: true, force: true });
    }
    ensureRoot() {
        // Packs left by an earlier process are never addressable; start from an empty root.
        this.initialized ??= (async () => {
            await rm(this.root, { recursive: true, force: true });
            await mkdir(this.root, { recursive: true });
        })();
        return this.initialized;
    }
}
//# sourceMappingURL=pack-store.js.map