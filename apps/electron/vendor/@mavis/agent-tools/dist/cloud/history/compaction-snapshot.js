import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { PersistedMessageSchema, keepLeadingHistoryArtifact, } from '../continuation/persisted-message.js';
const DEFAULT_YIELD_EVERY_BYTES = 4 * 1024 * 1024;
const DEFAULT_STREAM_WRITE_THRESHOLD_BYTES = 8 * 1024 * 1024;
const DEFAULT_STREAM_WRITE_CHUNK_BYTES = 1024 * 1024;
/**
 * 严格解析 pre-compaction snapshot(jsonl):任何一行不是合法 PersistedMessage
 * 都抛错。snapshot 是只读归档,不像正史那样容错丢行。第一条之后的 `history_artifact`
 * 去掉(同 parsePersistedMessageLines),不抛错。
 */
export function parseStrictPersistedJsonl(body, key) {
    const messages = [];
    for (const [lineIndex, raw] of utf8Lines(body)) {
        if (raw.trim() === '')
            continue;
        let value;
        try {
            value = JSON.parse(raw);
        }
        catch (error) {
            throw new Error(`snapshot ${key} line ${lineIndex + 1} is invalid JSON: ${errorMessage(error)}`);
        }
        const parsed = PersistedMessageSchema.safeParse(value);
        if (!parsed.success) {
            throw new Error(`snapshot ${key} line ${lineIndex + 1} is invalid: ${parsed.error.message}`);
        }
        messages.push(keepLeadingHistoryArtifact(parsed.data, messages.length));
    }
    return messages;
}
/**
 * 宽松解析 pre-compaction snapshot:不合法的行跳过并记入 `skipped`,不抛错。合法行的处理同
 * {@link parseStrictPersistedJsonl}。`skipped` 只有行号、类别与字段路径,不含行内容。
 *
 * 没有复用 `parsePersistedMessageLineSequence`:这里要每行的原始 JSON(核对 catalog)与首个 issue 的
 * 字段路径,那份的回调只给行号和带 zod 原文的说明。坏行的判定(PersistedMessageSchema 与
 * keepLeadingHistoryArtifact)三份解析共用;与严格版一样不 trim,合法行的结果与严格解析相同。
 */
export function parseLenientPersistedJsonl(body) {
    const messages = [];
    const state = createLenientSnapshotScanState(Infinity, (message) => {
        messages.push(message);
    });
    for (const [lineIndex, text] of utf8Lines(body)) {
        consumeLenientSnapshotLine(state, lineIndex, text);
    }
    const finalized = finalizeLenientSnapshotScanState(state);
    return { messages, raw: finalized.raw, skipped: finalized.skipped };
}
/**
 * 流式扫描 pre-compaction snapshot:按 `0x0a` (`\n`) 逐行解码与校验,通过 `onPersistedMessage`
 * 流式消费每条合法记录后立即释放多 MB 的中间消息体,仅保留首尾/摘要边界行用于 catalog 核对。
 */
export async function scanLenientPersistedJsonlStream(chunks, options) {
    const state = createLenientSnapshotScanState(options?.maxSkippedLines ?? Infinity, options?.onPersistedMessage);
    for await (const [lineIndex, text] of streamUtf8Lines(chunks, {
        stripLeadingBom: false,
        yieldEveryBytes: options?.yieldEveryBytes ?? DEFAULT_YIELD_EVERY_BYTES,
        ...(options?.onChunkBytes ? { onChunkBytes: options.onChunkBytes } : {}),
    })) {
        consumeLenientSnapshotLine(state, lineIndex, text);
    }
    return finalizeLenientSnapshotScanState(state);
}
function createLenientSnapshotScanState(maxSkippedLines, onPersistedMessage) {
    return {
        maxSkippedLines,
        ...(onPersistedMessage ? { onPersistedMessage } : {}),
        boundaryMessages: [],
        tailMessage: undefined,
        keptCount: 0,
        raw: [],
        tailRaw: undefined,
        skipped: [],
        skippedCount: 0,
    };
}
function consumeLenientSnapshotLine(state, lineIndex, text) {
    if (text.trim() === '')
        return;
    const lineNo = lineIndex + 1;
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        state.skippedCount += 1;
        if (state.skipped.length < state.maxSkippedLines) {
            state.skipped.push({ lineNo, kind: 'invalid-json' });
        }
        return;
    }
    if (isRecord(value)) {
        const line = rawSnapshotLine(value);
        if (state.raw.length === 0 || line.message['role'] === 'compactionSummary') {
            state.raw.push(line);
            state.tailRaw = undefined;
        }
        else {
            state.tailRaw = line;
        }
    }
    const parsed = PersistedMessageSchema.safeParse(value);
    if (!parsed.success) {
        const path = parsed.error.issues[0]?.path;
        state.skippedCount += 1;
        if (state.skipped.length < state.maxSkippedLines) {
            state.skipped.push({
                lineNo,
                kind: 'invalid-schema',
                ...(path && path.length > 0 ? { field: path.join('.') } : {}),
            });
        }
        return;
    }
    const validIndex = state.keptCount;
    const message = keepLeadingHistoryArtifact(parsed.data, validIndex);
    if (state.boundaryMessages.length === 0 || message.message.role === 'compactionSummary') {
        state.boundaryMessages.push(message);
        state.tailMessage = undefined;
    }
    else {
        state.tailMessage = message;
    }
    state.keptCount += 1;
    state.onPersistedMessage?.(message, validIndex);
}
function finalizeLenientSnapshotScanState(state) {
    if (state.tailMessage)
        state.boundaryMessages.push(state.tailMessage);
    if (state.tailRaw)
        state.raw.push(state.tailRaw);
    return {
        boundaryMessages: state.boundaryMessages,
        keptCount: state.keptCount,
        raw: state.raw,
        skipped: state.skipped,
        skippedCount: state.skippedCount,
    };
}
function rawSnapshotLine(value) {
    const messageId = value['message_id'];
    const message = value['message'];
    return {
        message_id: typeof messageId === 'string' ? messageId : '',
        message: isRecord(message) ? message : {},
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * 序列化为 jsonl,强制行尾 `\n`(对象存储是裸字节流,没有协议层兜底行尾)。空数组写成一个 `\n`。
 * 逐行编码后拼接字节,与整段文本一次编码的字节相同,但不会生成整份 history 大小的字符串。
 */
export function serializePersistedJsonl(msgs) {
    if (msgs.length === 0)
        return Buffer.from('\n', 'utf8');
    const lines = [];
    for (let index = 0; index < msgs.length; index += 1) {
        // 与 `join` 相同:空位与没有 JSON 形式的值写成空行。
        const line = index in msgs ? JSON.stringify(msgs[index]) : undefined;
        lines.push(Buffer.from(`${line ?? ''}\n`, 'utf8'));
    }
    return Buffer.concat(lines);
}
/**
 * 按阈值自适应编码 JSONL:
 * - 总字节数低于 `streamThresholdBytes`(缺省 8 MiB,覆盖 >99% 普通会话)时单遍直接返回 `Uint8Array`;
 * - 达到阈值时立即释放前缀缓冲,第一遍以 O(单条消息)内存精确累计 `byteLength` 与 `Content-MD5`(分片
 *   `setImmediate` 让出主线程),第二遍经 `openStream()` 工厂按 `chunkTargetBytes` 流式产出字节块,
 *   避免几百 MiB 多图历史写出时 `lines[] + Buffer.concat` 双份整包驻留。
 */
export async function prepareJsonlPayload(items, project, options) {
    if (items.length === 0) {
        const empty = options?.emptyBytes ?? new Uint8Array(0);
        return { kind: 'buffer', bytes: empty, byteLength: empty.byteLength };
    }
    const threshold = options?.streamThresholdBytes ?? DEFAULT_STREAM_WRITE_THRESHOLD_BYTES;
    const chunkTarget = Math.max(1024, options?.chunkTargetBytes ?? DEFAULT_STREAM_WRITE_CHUNK_BYTES);
    const yieldEvery = options?.yieldEveryBytes ?? DEFAULT_YIELD_EVERY_BYTES;
    let headChunks = [];
    let md5;
    let byteLength = 0;
    let sinceYield = 0;
    for (let index = 0; index < items.length; index += 1) {
        const lineText = serializeJsonlItemLine(items, index, project);
        if (headChunks !== undefined) {
            const encoded = Buffer.from(lineText, 'utf8');
            const nextLength = byteLength + encoded.byteLength;
            if (nextLength < threshold) {
                headChunks.push(encoded);
                byteLength = nextLength;
                continue;
            }
            const nextMd5 = createHash('md5');
            for (const prefix of headChunks)
                nextMd5.update(prefix);
            headChunks = undefined;
            nextMd5.update(encoded);
            md5 = nextMd5;
            byteLength = nextLength;
            sinceYield += encoded.byteLength;
        }
        else if (md5 !== undefined) {
            const len = Buffer.byteLength(lineText, 'utf8');
            md5.update(lineText, 'utf8');
            byteLength += len;
            sinceYield += len;
        }
        if (yieldEvery > 0 && sinceYield >= yieldEvery) {
            sinceYield = 0;
            await yieldEventLoop();
        }
    }
    if (headChunks !== undefined) {
        const single = headChunks.length === 1 ? headChunks[0] : undefined;
        const bytes = single ?? Buffer.concat(headChunks, byteLength);
        return { kind: 'buffer', bytes, byteLength };
    }
    const contentMd5 = (md5 ?? createHash('md5')).digest('base64');
    return {
        kind: 'stream',
        byteLength,
        contentMd5,
        openStream: () => Readable.from(generateJsonlChunks(items, project, chunkTarget)),
    };
}
function serializeJsonlItemLine(items, index, project) {
    const line = index in items ? JSON.stringify(project(items[index], index)) : undefined;
    return `${line ?? ''}\n`;
}
async function* generateJsonlChunks(items, project, chunkTargetBytes) {
    let batch = [];
    let batchBytes = 0;
    for (let index = 0; index < items.length; index += 1) {
        const lineText = serializeJsonlItemLine(items, index, project);
        const lineBytes = Buffer.byteLength(lineText, 'utf8');
        if (batchBytes > 0 && batchBytes + lineBytes > chunkTargetBytes) {
            yield Buffer.from(batch.join(''), 'utf8');
            batch = [];
            batchBytes = 0;
        }
        if (lineBytes >= chunkTargetBytes) {
            yield Buffer.from(lineText, 'utf8');
        }
        else {
            batch.push(lineText);
            batchBytes += lineBytes;
        }
    }
    if (batch.length > 0) {
        yield Buffer.from(batch.join(''), 'utf8');
    }
}
/**
 * 流式将任意字节分块序列按 `0x0a` (`\n`) 切分为 `[lineIndex, text]`,行为与整包 `utf8Lines` 逐行严格一致:
 * - 跨分块边界的 UTF-8 多字节字符在凑齐整行后再解码,绝不产生残缺替换符;
 * - 空输入与行尾 `\n` 的末行空串均与 `body.toString('utf8').split('\n')` 一致。
 */
export async function* streamUtf8Lines(chunks, options) {
    const firstDecoder = options?.stripLeadingBom
        ? new TextDecoder()
        : new TextDecoder('utf-8', { ignoreBOM: true });
    const restDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const yieldEvery = options?.yieldEveryBytes ?? DEFAULT_YIELD_EVERY_BYTES;
    let decoder = firstDecoder;
    let pending = [];
    let pendingBytes = 0;
    let lineIndex = 0;
    let sinceYield = 0;
    for await (const rawChunk of chunks) {
        const chunk = rawChunk instanceof Uint8Array
            ? rawChunk
            : typeof rawChunk === 'string'
                ? Buffer.from(rawChunk, 'utf8')
                : new Uint8Array(rawChunk);
        options?.onChunkBytes?.(chunk.byteLength);
        if (chunk.byteLength === 0)
            continue;
        let offset = 0;
        for (;;) {
            const nl = chunk.indexOf(0x0a, offset);
            if (nl === -1)
                break;
            const slice = chunk.subarray(offset, nl);
            let lineBytes;
            if (pendingBytes === 0) {
                lineBytes = slice;
            }
            else {
                if (slice.byteLength > 0) {
                    pending.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
                    pendingBytes += slice.byteLength;
                }
                lineBytes = Buffer.concat(pending, pendingBytes);
                pending = [];
                pendingBytes = 0;
            }
            const text = decoder.decode(lineBytes);
            decoder = restDecoder;
            yield [lineIndex, text];
            lineIndex += 1;
            sinceYield += lineBytes.byteLength + 1;
            offset = nl + 1;
            if (yieldEvery > 0 && sinceYield >= yieldEvery) {
                sinceYield = 0;
                await yieldEventLoop();
            }
        }
        if (offset < chunk.byteLength) {
            const rest = chunk.subarray(offset);
            pending.push(Buffer.from(rest.buffer, rest.byteOffset, rest.byteLength));
            pendingBytes += rest.byteLength;
        }
    }
    let tailBytes = new Uint8Array(0);
    if (pendingBytes > 0) {
        tailBytes =
            (pending.length === 1 ? pending[0] : undefined) ?? Buffer.concat(pending, pendingBytes);
    }
    pending = [];
    pendingBytes = 0;
    yield [lineIndex, decoder.decode(tailBytes)];
}
function yieldEventLoop() {
    return new Promise((resolve) => {
        setImmediate(resolve);
    });
}
/**
 * `body.toString('utf8').split('\n')` 的各行及其下标,逐行解码。`\n` 字节不会出现在 UTF-8 多字节序列
 * 内部,逐行解码与整体解码后再切分得到的各行相同,且不会生成整份对象大小的字符串。
 */
function* utf8Lines(body) {
    let start = 0;
    for (let index = 0;; index += 1) {
        const end = body.indexOf(0x0a, start);
        yield [index, body.toString('utf8', start, end === -1 ? body.length : end)];
        if (end === -1)
            return;
        start = end + 1;
    }
}
/**
 * 断言 snapshot key 是 `snapshotPrefix` 的直接子对象 `<id>.jsonl`,且 id 不含
 * 控制字符、不是相对路径标记。不满足即视为越出该 session。
 */
export function assertCompactionSnapshotKey(snapshotPrefix, sessionId, snapshotKey) {
    if (!snapshotKey.startsWith(snapshotPrefix) || !snapshotKey.endsWith('.jsonl')) {
        throw new Error(`snapshot key is outside session ${sessionId}`);
    }
    const snapshotId = snapshotKey.slice(snapshotPrefix.length, -'.jsonl'.length);
    if (!snapshotId || snapshotId.includes('/') || !isSafeSegment(snapshotId)) {
        throw new Error(`snapshot key is outside session ${sessionId}`);
    }
}
function isSafeSegment(value) {
    if (value === '.' || value === '..')
        return false;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f || code === 0x2f)
            return false;
    }
    return true;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=compaction-snapshot.js.map