import { once } from "node:events";
import { createWriteStream, createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { Transform } from "node:stream";
import { pipeline, finished } from "node:stream/promises";
import archiver from "archiver";
const CHUNK_BYTES = 64 * 1024;
class ArtifactTooLargeError extends Error {
}
function isPrecompressedArchive(name) {
    return name.endsWith('.zip') || name.endsWith('.gz');
}
/** Stage one input with bounded buffers before committing its entry to the ZIP. */
export async function writeDiagnosticArchive(path, bundle, options = {}) {
    const staging = await mkdtemp(join(dirname(path), '.feedback-stage-'));
    const stagedPath = join(staging, 'artifact');
    const controller = new AbortController();
    const { signal } = controller;
    const output = createWriteStream(path);
    const archive = archiver('zip', { zlib: { level: 9 } });
    const maxArchiveBytes = options.maxArchiveBytes;
    let packedBytes = 0;
    const meter = maxArchiveBytes === undefined
        ? undefined
        : new Transform({
            transform(chunk, _encoding, callback) {
                packedBytes += chunk.byteLength;
                if (packedBytes > maxArchiveBytes) {
                    callback(Object.assign(new Error(`Diagnostic archive ${packedBytes} exceeds ${maxArchiveBytes} bytes`), { code: 'diagnostic_bundle_too_large' }));
                    return;
                }
                callback(null, chunk);
            },
        });
    const manifest = {
        ...bundle.manifest,
        artifacts: [],
        totalFiles: 0,
        totalBytes: 0,
    };
    manifest.skippedArtifacts = [...(bundle.manifest.skippedArtifacts ?? [])];
    const prefixSources = new Set(bundle.manifest.sources
        .filter((source) => source.truncation === 'prefix')
        .map((source) => source.id));
    // Once a prefix-truncated source exceeds the remaining byte budget at write
    // time (e.g. an earlier log file grew after collection), drop the rest of
    // that source too so an incremental chain never ships with a missing middle.
    const cutSources = new Set();
    // Observe output errors immediately, including ones raised while an input read is pending.
    const completion = meter
        ? pipeline(archive, meter, output, { signal })
        : pipeline(archive, output, { signal });
    const append = async () => {
        try {
            for (const artifact of bundle.artifacts) {
                signal.throwIfAborted();
                if (cutSources.has(artifact.source)) {
                    manifest.skippedArtifacts?.push({
                        name: artifact.name,
                        reason: 'diagnostic_bundle_too_large',
                    });
                    continue;
                }
                const content = artifact.content ?? '';
                let bytes;
                try {
                    bytes = artifact.path
                        ? await stageArtifact(artifact.path, stagedPath, manifest.limits.maxBytes - manifest.totalBytes, signal)
                        : Buffer.byteLength(content);
                    if (manifest.totalBytes + bytes > manifest.limits.maxBytes)
                        throw new ArtifactTooLargeError();
                }
                catch (error) {
                    signal.throwIfAborted();
                    const tooLarge = error instanceof ArtifactTooLargeError;
                    if (tooLarge && prefixSources.has(artifact.source)) {
                        cutSources.add(artifact.source);
                    }
                    manifest.skippedArtifacts?.push({
                        name: artifact.name,
                        reason: tooLarge ? 'diagnostic_bundle_too_large' : 'read_failed',
                    });
                    await rm(stagedPath, { force: true });
                    continue;
                }
                // Wait for consumption before unlinking (including handle close on Windows)
                // or staging the next file. This also bounds the archiver input queue.
                const entry = once(archive, 'entry', { signal });
                const entryData = isPrecompressedArchive(artifact.name)
                    ? { name: artifact.name, store: true }
                    : { name: artifact.name };
                if (artifact.path) {
                    const input = createReadStream(stagedPath, { highWaterMark: CHUNK_BYTES, signal });
                    const consumed = finished(input, { cleanup: true });
                    archive.append(input, entryData);
                    await Promise.all([entry, consumed]);
                    await rm(stagedPath);
                }
                else {
                    archive.append(content, entryData);
                    await entry;
                }
                const { name, source, privacy, uploadDefault } = artifact;
                manifest.artifacts.push({ name, source, privacy, uploadDefault, bytes });
                manifest.totalBytes += bytes;
                manifest.totalFiles += 1;
            }
            manifest.sources = manifest.sources.map((source) => {
                const artifacts = manifest.artifacts.filter((artifact) => artifact.source === source.id);
                const skipped = source.skipped ?? (cutSources.has(source.id) ? 'diagnostic_bundle_too_large' : undefined);
                return {
                    ...source,
                    fileCount: artifacts.length,
                    bytes: artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0),
                    ...(skipped ? { skipped } : {}),
                };
            });
            archive.append(JSON.stringify(manifest, null, 2), { name: 'diagnostic-manifest.json' });
            await archive.finalize();
        }
        catch (error) {
            output.destroy(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    };
    const appending = append();
    try {
        await Promise.all([completion, appending]);
    }
    finally {
        controller.abort();
        archive.abort();
        await Promise.allSettled([completion, appending]);
        await rm(staging, { recursive: true, force: true });
    }
}
async function stageArtifact(source, target, limit, signal) {
    const info = await stat(source);
    if (info.size > limit)
        throw new ArtifactTooLargeError();
    let bytes = 0;
    const bounded = new Transform({
        transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            callback(bytes > limit ? new ArtifactTooLargeError() : null, chunk);
        },
    });
    await pipeline(createReadStream(source, { highWaterMark: CHUNK_BYTES, signal }), bounded, createWriteStream(target, { flags: 'wx', mode: 0o600, highWaterMark: CHUNK_BYTES }), { signal });
    return bytes;
}
