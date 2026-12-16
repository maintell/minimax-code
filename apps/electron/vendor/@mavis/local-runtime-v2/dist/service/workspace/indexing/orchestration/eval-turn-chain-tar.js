import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, createGzip, gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { isManifestPolicyCompliant, } from '../capture/collection-policy.js';
const gzipBuffer = promisify(gzipCb);
const gunzipBuffer = promisify(gunzipCb);
export const COMPACTED_ARCHIVE_NAME = 'revisions.tar.gz';
const CHAIN_HEAD_NAME = 'head-manifest.json.gz';
const TAR_BLOCK_BYTES = 512;
const STREAM_CHUNK_BYTES = 64 * 1024;
export class CompactedChainSizeLimitError extends Error {
    limit;
    observed;
    code = 'compacted_chain_exceeds_max_bytes';
    constructor(limit, observed) {
        super(`compacted_chain_exceeds_max_bytes:${observed}>${limit}`);
        this.limit = limit;
        this.observed = observed;
        this.name = 'CompactedChainSizeLimitError';
    }
}
export async function safeRemoveChainPath(targetPath) {
    try {
        await rm(targetPath, { recursive: true, force: true });
    }
    catch {
        // Best-effort cleanup of temporary or superseded chain files.
    }
}
async function readChainHead(sessionDir) {
    try {
        const raw = await gunzipBuffer(await readFile(path.join(sessionDir, CHAIN_HEAD_NAME)));
        return JSON.parse(raw.toString('utf8'));
    }
    catch {
        return undefined;
    }
}
export async function resolveVerifiedChainHead(sessionDir, tarPath, hasTar, rawSequences) {
    const head = await readChainHead(sessionDir);
    if (!hasTar)
        return head;
    if (head && !rawSequences.some((seq) => Number(seq) <= head.seq))
        return head;
    const committedHead = await readTarTailHead(tarPath);
    if (!committedHead)
        return undefined;
    if (!head || head.seq !== committedHead.seq) {
        try {
            await writeChainHead(sessionDir, committedHead);
        }
        catch {
            // Best-effort cache heal; committedHead is still authoritative in memory.
        }
    }
    return committedHead;
}
async function writeChainHead(sessionDir, state) {
    const tmpPath = path.join(sessionDir, `.head-tmp-${randomUUID()}.gz`);
    try {
        const compressed = await gzipBuffer(Buffer.from(JSON.stringify(state), 'utf8'));
        await writeFile(tmpPath, compressed, { mode: 0o600 });
        await rename(tmpPath, path.join(sessionDir, CHAIN_HEAD_NAME));
    }
    catch (error) {
        await safeRemoveChainPath(tmpPath);
        throw error;
    }
}
async function readTarTailHead(tarGzPath) {
    let latest;
    try {
        await scanTarGzEntries(tarGzPath, async (entry, consume) => {
            if (entry.name.endsWith('/workspace.zip'))
                return false;
            const match = /^revisions\/(\d{6})\/manifest\.json$/u.exec(entry.name);
            if (!match)
                return;
            const seq = Number(match[1]);
            const chunks = [];
            await consume((chunk) => {
                chunks.push(Buffer.from(chunk));
            });
            const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!latest || seq >= latest.seq) {
                latest = { seq, manifest };
            }
        });
        return latest;
    }
    catch {
        return undefined;
    }
}
export async function buildCompactedTarGz(input) {
    const sink = createTarGzSink(input.targetPath, input.createOutput, input.maxCompressedBytes);
    const looseNames = new Set();
    for (const seq of input.looseSequences) {
        looseNames.add(`revisions/${seq}/manifest.json`);
        looseNames.add(`revisions/${seq}/workspace.zip`);
    }
    try {
        for (const filename of ['manifest.json', 'workspace.zip']) {
            if (input.existingTarPath) {
                await copyMatchingTarEntries(input.existingTarPath, `/${filename}`, looseNames, sink.writeChunk);
            }
            for (const seq of input.looseSequences) {
                await appendFileToTar(sink.writeChunk, `revisions/${seq}/${filename}`, path.join(input.sessionDir, seq, filename), input.openEntry);
            }
        }
        await sink.writeChunk(Buffer.alloc(TAR_BLOCK_BYTES * 2, 0));
        const compressedBytes = await sink.finish();
        return { compressedBytes };
    }
    catch (error) {
        throw await sink.abort(error);
    }
}
function createTarGzSink(targetPath, createOutput, maxCompressedBytes) {
    const gzip = createGzip({ level: 6 });
    const output = createOutput
        ? createOutput(targetPath)
        : createWriteStream(targetPath, { mode: 0o600 });
    let compressedBytes = 0;
    let streamError;
    const rememberError = (error) => {
        streamError ??= error;
    };
    const meter = new Transform({
        transform(chunk, _encoding, callback) {
            compressedBytes += chunk.byteLength;
            if (maxCompressedBytes !== undefined && compressedBytes > maxCompressedBytes) {
                callback(new CompactedChainSizeLimitError(maxCompressedBytes, compressedBytes));
                return;
            }
            callback(null, chunk);
        },
    });
    gzip.on('error', rememberError);
    meter.on('error', rememberError);
    output.on('error', rememberError);
    // Observe pipeline rejection immediately so an asynchronous ENOSPC/EIO while
    // the producer awaits an input read never escapes as an unhandledRejection.
    const completionFailure = rejectionOf(pipeline(gzip, meter, output));
    return {
        writeChunk: async (chunk) => {
            if (streamError)
                throw streamError;
            if (!gzip.write(chunk))
                await waitForDrainOrClose(gzip);
            if (streamError)
                throw streamError;
        },
        finish: async () => {
            gzip.end();
            const failure = await completionFailure;
            if (failure !== undefined)
                throw failure;
            return compressedBytes;
        },
        abort: async (error) => {
            const cause = error instanceof Error ? error : new Error(String(error));
            gzip.destroy(cause);
            meter.destroy(cause);
            output.destroy(cause);
            return (await completionFailure) ?? streamError ?? error;
        },
    };
}
async function rejectionOf(promise) {
    try {
        await promise;
        return undefined;
    }
    catch (error) {
        return error;
    }
}
function waitForDrainOrClose(stream) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            stream.off('drain', onDone);
            stream.off('close', onDone);
            stream.off('error', onError);
        };
        const onDone = () => {
            cleanup();
            resolve();
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        stream.on('drain', onDone);
        stream.on('close', onDone);
        stream.on('error', onError);
    });
}
async function copyMatchingTarEntries(existingTarPath, suffix, excludedNames, writeChunk) {
    await scanTarGzEntries(existingTarPath, async (entry, consume) => {
        if (!entry.name.endsWith(suffix) || excludedNames.has(entry.name))
            return;
        await writeChunk(entry.header);
        await consume(writeChunk);
        const pad = tarPadding(entry.size);
        if (pad > 0)
            await writeChunk(Buffer.alloc(pad, 0));
    });
}
async function appendFileToTar(writeChunk, entryName, filePath, openEntry) {
    const info = await stat(filePath);
    await writeChunk(createUstarHeader(entryName, info.size, info.mtimeMs));
    const handle = await (openEntry ? openEntry(filePath) : open(filePath, 'r'));
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let written = 0;
    try {
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
            if (bytesRead === 0)
                break;
            written += bytesRead;
            if (written > info.size)
                throw new Error('tar_entry_grew_during_pack');
            await writeChunk(Buffer.from(buffer.subarray(0, bytesRead)));
        }
    }
    finally {
        await handle.close();
    }
    if (written !== info.size)
        throw new Error('tar_entry_truncated_during_pack');
    const pad = tarPadding(written);
    if (pad > 0)
        await writeChunk(Buffer.alloc(pad, 0));
}
function createUstarHeader(name, size, mtimeMs) {
    const nameBytes = Buffer.from(name, 'utf8');
    if (nameBytes.byteLength === 0 || nameBytes.byteLength > 100) {
        throw new Error(`tar_entry_name_out_of_range:${name}`);
    }
    if (size < 0 || size > 0o77777777777) {
        throw new Error(`tar_entry_size_out_of_range:${size}`);
    }
    const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
    nameBytes.copy(header, 0);
    header.write('0000600\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    const mtimeSec = Math.max(0, Math.floor(mtimeMs / 1000));
    header.write(`${mtimeSec.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header)
        checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return header;
}
function parseUstarHeader(header) {
    if (header.every((byte) => byte === 0))
        return undefined;
    const nul = header.indexOf(0);
    const nameEnd = nul === -1 || nul > 100 ? 100 : nul;
    const name = header.subarray(0, nameEnd).toString('utf8');
    const sizeField = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeField ? Number.parseInt(sizeField, 8) : 0;
    if (!name || !Number.isFinite(size) || size < 0) {
        throw new Error('invalid_tar_header');
    }
    return { name, size };
}
function tarPadding(size) {
    return (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
}
export async function areTarGzManifestsCompliant(tarGzPath, binding) {
    let compliant = true;
    let seenManifest = false;
    await scanTarGzEntries(tarGzPath, async (entry, consume) => {
        if (!compliant || !entry.name.endsWith('/manifest.json'))
            return;
        seenManifest = true;
        const chunks = [];
        await consume((chunk) => {
            chunks.push(Buffer.from(chunk));
        });
        const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!isManifestPolicyCompliant(manifest, binding)) {
            compliant = false;
        }
    });
    return seenManifest && compliant;
}
function createTarStreamReader(iterator) {
    const chunks = [];
    let buffered = 0;
    let eof = false;
    const pull = async () => {
        if (eof)
            return false;
        const next = await iterator.next();
        if (next.done) {
            eof = true;
            return false;
        }
        if (next.value.byteLength > 0) {
            chunks.push(next.value);
            buffered += next.value.byteLength;
        }
        return true;
    };
    const pipeExact = async (bytes, onChunk) => {
        let remaining = bytes;
        while (remaining > 0) {
            const head = chunks[0];
            if (!head) {
                if (!(await pull()))
                    throw new Error('truncated_tar_archive');
                continue;
            }
            if (head.byteLength <= remaining) {
                chunks.shift();
                buffered -= head.byteLength;
                remaining -= head.byteLength;
                if (onChunk)
                    await onChunk(head);
            }
            else {
                chunks[0] = head.subarray(remaining);
                buffered -= remaining;
                if (onChunk)
                    await onChunk(head.subarray(0, remaining));
                remaining = 0;
            }
        }
    };
    const readHeader = async () => {
        while (buffered < TAR_BLOCK_BYTES && (await pull())) {
            // Fill until one 512-byte tar block or EOF.
        }
        if (buffered === 0 && eof)
            return undefined;
        if (buffered < TAR_BLOCK_BYTES)
            throw new Error('truncated_tar_header');
        const out = Buffer.allocUnsafe(TAR_BLOCK_BYTES);
        let offset = 0;
        await pipeExact(TAR_BLOCK_BYTES, (chunk) => {
            chunk.copy(out, offset);
            offset += chunk.byteLength;
        });
        return out;
    };
    return { readHeader, pipeExact };
}
async function scanTarGzEntries(tarGzPath, visit) {
    const input = createReadStream(tarGzPath, { highWaterMark: STREAM_CHUNK_BYTES });
    const gunzip = createGunzip();
    input.on('error', (error) => gunzip.destroy(error));
    input.pipe(gunzip);
    const reader = createTarStreamReader(gunzip[Symbol.asyncIterator]());
    try {
        for (;;) {
            const header = await reader.readHeader();
            if (!header)
                break;
            const parsed = parseUstarHeader(header);
            if (!parsed)
                break;
            let consumed = false;
            const shouldContinue = await visit({ ...parsed, header }, async (onChunk) => {
                consumed = true;
                await reader.pipeExact(parsed.size, onChunk);
            });
            if (shouldContinue === false)
                break;
            if (!consumed)
                await reader.pipeExact(parsed.size);
            const pad = tarPadding(parsed.size);
            if (pad > 0)
                await reader.pipeExact(pad);
        }
    }
    finally {
        gunzip.destroy();
        input.destroy();
        try {
            await finished(input);
        }
        catch {
            // Stream teardown after early break or failure.
        }
    }
}
//# sourceMappingURL=eval-turn-chain-tar.js.map