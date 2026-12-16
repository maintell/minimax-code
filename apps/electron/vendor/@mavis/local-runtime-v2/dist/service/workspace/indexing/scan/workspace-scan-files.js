import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isPathInside } from '../../../../infra/legacy-db/v2-paths.js';
import { resolveSymlinkTargetPath, toWorkspaceRelativePath } from '../capture/collection-policy.js';
const BINARY_SAMPLE_BYTES = 8 * 1024;
const SCAN_STAT_CONCURRENCY = 32;
const SCAN_HASH_CONCURRENCY = 16;
const RACY_STAT_WINDOW_MS = 1_000;
const DEFAULT_MAX_HASH_CACHE_ENTRIES = 200_000;
/**
 * Process-local `(sourceRealPath + stat) -> (sha256, isBinary)` cache shared across
 * workspace scans so inter-turn checks only re-hash files whose metadata changed.
 *
 * Files touched within `RACY_STAT_WINDOW_MS` before `verifiedBeforeMs` are never
 * served from cache (Git's racy-stat guard): an equal-length rewrite inside the
 * same filesystem timestamp quantum always forces a content re-read until the
 * file's `mtimeMs`/`ctimeMs` ages past that window.
 */
export class WorkspaceFileHashCache {
    entries = new Map();
    maxEntries;
    nowMs;
    constructor(options = {}) {
        this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_HASH_CACHE_ENTRIES));
        this.nowMs = options.nowMs ?? Date.now;
    }
    now() {
        return this.nowMs();
    }
    getClean(candidate) {
        const cached = this.entries.get(candidate.sourceRealPath);
        if (!cached)
            return undefined;
        if (cached.size !== candidate.size ||
            cached.mode !== candidate.mode ||
            cached.mtimeMs !== candidate.mtimeMs ||
            cached.ctimeMs !== candidate.ctimeMs ||
            cached.ino !== candidate.ino) {
            return undefined;
        }
        const safeCutoffMs = cached.verifiedBeforeMs - RACY_STAT_WINDOW_MS;
        if (candidate.mtimeMs >= safeCutoffMs || candidate.ctimeMs >= safeCutoffMs) {
            return undefined;
        }
        this.entries.delete(candidate.sourceRealPath);
        this.entries.set(candidate.sourceRealPath, cached);
        return cached;
    }
    set(sourceRealPath, entry) {
        if (this.entries.has(sourceRealPath)) {
            this.entries.delete(sourceRealPath);
        }
        else if (this.entries.size >= this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined)
                this.entries.delete(oldest);
        }
        this.entries.set(sourceRealPath, entry);
    }
}
export function keepsBinaryArtifact(policy, relativePath) {
    return typeof policy === 'function' ? policy(relativePath) : policy === true;
}
export async function scanWorkspaceFiles(input) {
    const collected = await collectWorkspaceCandidates(input);
    if (collected.status === 'skipped_limit')
        return collected;
    const { candidates, inventoryFingerprint } = collected;
    const scannedSlots = new Array(candidates.length);
    let nextCandidate = 0;
    const workerCount = Math.min(SCAN_HASH_CONCURRENCY, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        for (;;) {
            input.signal?.throwIfAborted();
            const index = nextCandidate;
            const candidate = candidates[index];
            if (!candidate)
                return;
            nextCandidate += 1;
            scannedSlots[index] = await resolveScannedCandidate(candidate, input);
        }
    }));
    const files = [];
    let totalBytes = 0;
    for (let index = 0; index < candidates.length; index += 1) {
        const entry = scannedSlots[index];
        if (!entry)
            continue;
        if (entry.kind === 'file')
            totalBytes += entry.size;
        files.push(entry);
    }
    return { status: 'ready', files, totalBytes, inventoryFingerprint };
}
async function resolveScannedCandidate(candidate, input) {
    if ('entry' in candidate)
        return candidate.entry;
    const cached = input.hashCache?.getClean(candidate);
    if (cached) {
        if (!keepsBinaryArtifact(input.includeBinaryArtifacts, candidate.path) && cached.isBinary) {
            return undefined;
        }
        return {
            path: candidate.path,
            sourcePath: candidate.sourcePath,
            kind: 'file',
            size: cached.size,
            mode: candidate.mode,
            sha256: cached.sha256,
        };
    }
    const verifiedBeforeMs = input.hashCache?.now() ?? Date.now();
    const hashed = await hashFile(candidate.sourcePath, input.signal);
    await verifyScannedFile(candidate, input.workspaceRealPath, hashed.size);
    const isBinary = isBinarySample(hashed.sample);
    input.hashCache?.set(candidate.sourceRealPath, {
        size: hashed.size,
        mode: candidate.mode,
        mtimeMs: candidate.mtimeMs,
        ctimeMs: candidate.ctimeMs,
        ino: candidate.ino,
        sha256: hashed.sha256,
        isBinary,
        verifiedBeforeMs,
    });
    if (!keepsBinaryArtifact(input.includeBinaryArtifacts, candidate.path) && isBinary) {
        return undefined;
    }
    return {
        path: candidate.path,
        sourcePath: candidate.sourcePath,
        kind: 'file',
        size: hashed.size,
        mode: candidate.mode,
        sha256: hashed.sha256,
    };
}
export async function fingerprintWorkspaceFiles(input) {
    const collected = await collectWorkspaceCandidates(input);
    if (collected.status === 'skipped_limit')
        return collected;
    return { status: 'ready', inventoryFingerprint: collected.inventoryFingerprint };
}
async function collectWorkspaceCandidates(input) {
    const slots = new Array(input.paths.length);
    let nextIndex = 0;
    let stopClaiming = false;
    let confirmedFiles = 0;
    let confirmedBytes = 0;
    const workerCount = Math.min(SCAN_STAT_CONCURRENCY, input.paths.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        for (;;) {
            input.signal?.throwIfAborted();
            if (stopClaiming)
                return;
            const index = nextIndex;
            const relativePath = input.paths[index];
            if (relativePath === undefined)
                return;
            nextIndex += 1;
            const collected = await collectWorkspaceCandidate(input, relativePath);
            slots[index] = collected;
            if (!collected)
                continue;
            confirmedFiles += 1;
            if (!('entry' in collected.candidate)) {
                confirmedBytes += collected.candidate.size;
            }
            // Once completed slots in `[0, nextIndex)` already exceed a cap, the
            // ordered prefix walk below is guaranteed to hit the same first overflow.
            if (confirmedFiles > input.maxFiles || confirmedBytes > input.maxTotalBytes) {
                stopClaiming = true;
            }
        }
    }));
    const claimedCount = nextIndex;
    const candidates = [];
    const inventoryMetadata = [];
    let observedBytes = 0;
    for (let index = 0; index < claimedCount; index += 1) {
        input.signal?.throwIfAborted();
        const collected = slots[index];
        if (!collected)
            continue;
        const { candidate, metadata } = collected;
        inventoryMetadata.push(metadata);
        if (!('entry' in candidate)) {
            observedBytes += candidate.size;
            if (observedBytes > input.maxTotalBytes) {
                return {
                    status: 'skipped_limit',
                    reason: 'total_bytes',
                    limit: input.maxTotalBytes,
                    observed: observedBytes,
                };
            }
        }
        candidates.push(candidate);
        if (candidates.length > input.maxFiles) {
            return {
                status: 'skipped_limit',
                reason: 'file_count',
                limit: input.maxFiles,
                observed: candidates.length,
            };
        }
    }
    return {
        status: 'ready',
        candidates,
        inventoryFingerprint: sha256(Buffer.from(JSON.stringify(inventoryMetadata), 'utf8')),
    };
}
async function statIfPresent(sourcePath) {
    try {
        return await lstat(sourcePath);
    }
    catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return undefined;
        throw error;
    }
}
async function resolveRealPath(sourcePath) {
    try {
        return await realpath(sourcePath);
    }
    catch {
        return undefined;
    }
}
async function readLinkTarget(sourcePath) {
    try {
        return await readlink(sourcePath);
    }
    catch {
        return undefined;
    }
}
async function verifyScannedFile(candidate, workspaceRealPath, hashedSize) {
    const after = await statIfPresent(candidate.sourcePath);
    const afterRealPath = await resolveRealPath(candidate.sourcePath);
    if (!after?.isFile() ||
        !afterRealPath ||
        !isPathInside(workspaceRealPath, afterRealPath) ||
        path.resolve(candidate.sourceRealPath) !== path.resolve(afterRealPath) ||
        candidate.size !== after.size ||
        candidate.mtimeMs !== after.mtimeMs ||
        candidate.ctimeMs !== after.ctimeMs ||
        candidate.ino !== after.ino ||
        hashedSize !== after.size) {
        throw new Error(`workspace_changed_during_scan:${candidate.path}`);
    }
}
function excludesRealPath(input, realPath) {
    if (!input.isExcludedPath)
        return false;
    const resolved = toWorkspaceRelativePath(input.workspaceRealPath, realPath);
    return resolved !== undefined && input.isExcludedPath(resolved);
}
async function collectWorkspaceCandidate(input, relativePath) {
    if (input.isExcludedPath?.(relativePath))
        return undefined;
    const sourcePath = path.join(input.workspaceRealPath, ...relativePath.split('/'));
    const before = await statIfPresent(sourcePath);
    if (!before)
        return undefined;
    if (before.isSymbolicLink()) {
        return collectSymlinkCandidate(input, relativePath, sourcePath, before);
    }
    if (!before.isFile() || before.size > input.maxFileBytes)
        return undefined;
    const sourceRealPath = await resolveRealPath(sourcePath);
    if (!sourceRealPath || !isPathInside(input.workspaceRealPath, sourceRealPath))
        return undefined;
    if (excludesRealPath(input, sourceRealPath))
        return undefined;
    const mode = before.mode & 0o777;
    return {
        metadata: [
            'file',
            relativePath,
            before.size,
            mode,
            before.mtimeMs,
            before.ctimeMs,
            before.ino,
            sourceRealPath,
        ],
        candidate: {
            path: relativePath,
            sourcePath,
            sourceRealPath,
            size: before.size,
            mode,
            mtimeMs: before.mtimeMs,
            ctimeMs: before.ctimeMs,
            ino: before.ino,
        },
    };
}
async function collectSymlinkCandidate(input, relativePath, sourcePath, before) {
    const targetRealPath = await resolveRealPath(sourcePath);
    const linkTarget = await readLinkTarget(sourcePath);
    if (!targetRealPath || !isPathInside(input.workspaceRealPath, targetRealPath))
        return undefined;
    if (!linkTarget || path.isAbsolute(linkTarget))
        return undefined;
    // A link's resolved destination and the lexical target recreated on restore
    // must both satisfy the same collection policy as the inventory path.
    if (excludesRealPath(input, targetRealPath))
        return undefined;
    const lexicalTarget = resolveSymlinkTargetPath(relativePath, linkTarget);
    if (lexicalTarget !== undefined && input.isExcludedPath?.(lexicalTarget))
        return undefined;
    const mode = before.mode & 0o777;
    return {
        metadata: [
            'symlink',
            relativePath,
            mode,
            before.mtimeMs,
            before.ctimeMs,
            before.ino,
            linkTarget,
            targetRealPath,
        ],
        candidate: {
            entry: {
                path: relativePath,
                sourcePath,
                kind: 'symlink',
                size: 0,
                mode,
                linkTarget,
                sha256: sha256(Buffer.from(`symlink\0${linkTarget}`, 'utf8')),
            },
        },
    };
}
async function hashFile(sourcePath, signal) {
    const hash = createHash('sha256');
    const samples = [];
    let sampleBytes = 0;
    let size = 0;
    const stream = createReadStream(sourcePath, signal ? { signal } : undefined);
    for await (const chunk of stream) {
        signal?.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(bytes);
        size += bytes.byteLength;
        if (sampleBytes < BINARY_SAMPLE_BYTES) {
            const sample = bytes.subarray(0, BINARY_SAMPLE_BYTES - sampleBytes);
            samples.push(sample);
            sampleBytes += sample.byteLength;
        }
    }
    return {
        sha256: hash.digest('hex'),
        size,
        sample: Buffer.concat(samples, sampleBytes),
    };
}
function isBinarySample(sample) {
    if (sample.length === 0)
        return false;
    if (sample.includes(0))
        return true;
    try {
        // A full sample is cut mid-file and may end inside a multi-byte character
        // (CJK is 3 bytes); `stream` leaves that tail undecoded instead of failing.
        new TextDecoder('utf-8', { fatal: true }).decode(sample, {
            stream: sample.length >= BINARY_SAMPLE_BYTES,
        });
        return false;
    }
    catch {
        return true;
    }
}
function sha256(content) {
    return createHash('sha256').update(content).digest('hex');
}
//# sourceMappingURL=workspace-scan-files.js.map