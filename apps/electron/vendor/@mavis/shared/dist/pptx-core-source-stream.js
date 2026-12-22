import { decodePptxCoreStreamWorkerMessageV1, PPTX_CORE_SESSION_SCHEMA_V1, PPTX_CORE_STREAM_CHUNK_BYTES_V1, PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1, PPTX_CORE_STREAM_SCHEMA_V1, } from './pptx-rendering.js';
export { PPTX_CORE_SESSION_SCHEMA_V1, PPTX_CORE_STREAM_CHUNK_BYTES_V1, PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1, PPTX_CORE_STREAM_SCHEMA_V1, };
/** Exact CSP applied to both Electron (`/_mavis/pptx-core/*`) and Web (`/_minimax/pptx-core/*`) runtimes. */
export const PPTX_CORE_RUNTIME_CSP_V1 = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "connect-src 'self'",
].join('; ');
export const PPTX_CORE_DEFAULT_RUNTIME_PREFIX_V1 = '/_mavis/pptx-core';
export const PPTX_CORE_WEB_RUNTIME_PREFIX_V1 = '/_minimax/pptx-core';
/** Web PPTX Core download ceiling (100 MiB, aligned with Web attachment and Space upload limits); Desktop keeps 128 MiB in PPTX_PREVIEW_LIMITS_V1. */
export const PPTX_CORE_WEB_MAX_SOURCE_BYTES_V1 = 100 * 1024 * 1024;
/** Web slide requests can outlive the normal render budget only while font data is arriving. */
export const PPTX_CORE_WEB_SLIDE_MAX_WAIT_MS_V1 = 120_000;
const SAFE_PREFIX = /^\/[A-Za-z0-9/_-]+$/u;
export function normalizePptxCoreRuntimePrefixV1(prefix) {
    const raw = (prefix ?? PPTX_CORE_DEFAULT_RUNTIME_PREFIX_V1).trim().replace(/\/+$/u, '');
    if (!SAFE_PREFIX.test(raw) || raw.includes('..') || raw.includes('//')) {
        throw new TypeError(`Invalid PPTX core runtime prefix: ${String(prefix)}`);
    }
    return raw;
}
export function pptxCoreHelloMessageV1(descriptor) {
    return {
        schema: PPTX_CORE_STREAM_SCHEMA_V1,
        kind: 'hello',
        coreSessionId: descriptor.coreSessionId,
        nonce: descriptor.nonce,
        sequence: 0,
        sourceGeneration: descriptor.sourceGeneration,
        sourceSha256: descriptor.sourceSha256,
        sourceSizeBytes: descriptor.sourceSizeBytes,
        chunkBytes: PPTX_CORE_STREAM_CHUNK_BYTES_V1,
        maxUnacknowledged: PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1,
        limitsVersion: descriptor.limitsVersion,
    };
}
export function pptxCoreChunkMessageV1(descriptor, sequence, offset, bytes) {
    return {
        schema: PPTX_CORE_STREAM_SCHEMA_V1,
        kind: 'chunk',
        coreSessionId: descriptor.coreSessionId,
        nonce: descriptor.nonce,
        sequence,
        offset,
        bytes,
    };
}
export function pptxCoreEndMessageV1(descriptor, sequence) {
    return {
        schema: PPTX_CORE_STREAM_SCHEMA_V1,
        kind: 'end',
        coreSessionId: descriptor.coreSessionId,
        nonce: descriptor.nonce,
        sequence,
        totalBytes: descriptor.sourceSizeBytes,
        sourceSha256: descriptor.sourceSha256,
    };
}
export function pptxCoreAbortMessageV1(descriptor, sequence, reason) {
    return {
        schema: PPTX_CORE_STREAM_SCHEMA_V1,
        kind: 'abort',
        coreSessionId: descriptor.coreSessionId,
        nonce: descriptor.nonce,
        sequence,
        reason,
    };
}
export function decodeBoundPptxCoreWorkerMessageV1(value, descriptor) {
    const message = decodePptxCoreStreamWorkerMessageV1(value);
    if (message.coreSessionId !== descriptor.coreSessionId || message.nonce !== descriptor.nonce) {
        throw new TypeError('PPTX core stream capability does not match the bound session');
    }
    return message;
}
export function isPptxCoreAckMessageV1(value) {
    return value.kind === 'ack';
}
/**
 * Platform-agnostic in-memory PPTX source streamer implementing the strict
 * two-chunk ACK window protocol shared with the Electron main stream.
 */
export function createPptxCoreMemorySourceStream(options) {
    const { descriptor, emit, onComplete, onAbort } = options;
    let remainingBytes = options.bytes;
    const totalBytes = options.bytes.byteLength;
    const outstanding = [];
    let started = false;
    let finished = false;
    let nextSequence = 1;
    let offset = 0;
    const fail = (reason) => {
        if (finished)
            return;
        finished = true;
        remainingBytes = null;
        outstanding.length = 0;
        try {
            emit(pptxCoreAbortMessageV1(descriptor, nextSequence, reason));
        }
        catch {
            // Consumer may already have closed its listener.
        }
        onAbort?.(reason);
    };
    const pump = () => {
        if (finished || !remainingBytes)
            return;
        while (!finished &&
            remainingBytes &&
            offset < totalBytes &&
            outstanding.length < PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1) {
            const end = Math.min(offset + PPTX_CORE_STREAM_CHUNK_BYTES_V1, totalBytes);
            const slice = remainingBytes.subarray(offset, end);
            // Fresh ArrayBuffer per chunk so Transferable postMessage never detaches the source buffer.
            const transfer = new ArrayBuffer(slice.byteLength);
            new Uint8Array(transfer).set(slice);
            const seq = nextSequence;
            const chunkOffset = offset;
            nextSequence += 1;
            offset = end;
            outstanding.push(seq);
            emit(pptxCoreChunkMessageV1(descriptor, seq, chunkOffset, transfer));
        }
        if (!finished && offset >= totalBytes && outstanding.length === 0) {
            finished = true;
            remainingBytes = null;
            emit(pptxCoreEndMessageV1(descriptor, nextSequence));
            onComplete?.();
        }
    };
    return {
        get done() {
            return finished;
        },
        start() {
            if (started || finished)
                return;
            started = true;
            if (!remainingBytes || totalBytes !== descriptor.sourceSizeBytes) {
                fail('source_mutated');
                return;
            }
            emit(pptxCoreHelloMessageV1(descriptor));
            pump();
        },
        receive(rawMessage) {
            if (finished || !started)
                return false;
            try {
                const message = decodeBoundPptxCoreWorkerMessageV1(rawMessage, descriptor);
                if (isPptxCoreAckMessageV1(message)) {
                    if (outstanding[0] !== message.sequence) {
                        fail('invalid_protocol');
                        return false;
                    }
                    outstanding.shift();
                    pump();
                    return true;
                }
                fail(message.reason);
                return false;
            }
            catch {
                fail('invalid_protocol');
                return false;
            }
        },
        abort(reason = 'cancelled') {
            fail(reason);
        },
    };
}
//# sourceMappingURL=pptx-core-source-stream.js.map