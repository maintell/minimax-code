/**
 * skill 包的纯函数：tree hash、流式/内存解析 tar.gz、SKILL.md frontmatter。
 *
 * tree hash 与 AS PrepareUpsertSkill 的 content_hash 同一格式：
 * 文件相对路径按 localeCompare 排序，逐行 `rel:sha256hex`，再整体取 sha256，前缀 `sha256:`。
 * v1 cloud-runtime syncer 与 v2 cloud-harness-server 共用。
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Parser } from 'tar';
/** 单个 SKILL.md 正文最大驻留内存上限（16 MiB），防止异常超大单文件撑爆 V8 堆。 */
export const MAX_SKILL_MD_BYTES = 16 * 1024 * 1024;
const ARCHIVE_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
const STREAM_CHUNK_BYTES = 64 * 1024;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
export function combineSkillTreeHash(files) {
    const combined = [...files]
        .sort((a, b) => a.rel.localeCompare(b.rel))
        .map((file) => `${file.rel}:${file.sha256}`)
        .join('\n');
    return `sha256:${createHash('sha256').update(combined, 'utf-8').digest('hex')}`;
}
/** 在内存里解析 skill tar.gz；按 64KiB 分块流式解压，避免单次全量塞入 minizlib 造成 GB 级膨胀。 */
export async function readSkillArchive(archive) {
    const { skillMd, treeHash } = await readSkillArchiveStream(chunkedArchiveStream(archive));
    return { skillMd, treeHash };
}
/**
 * 流式解析 skill tar.gz（或未压缩 tar），单遍同时算出归档原始字节的 sha256 / size、SKILL.md 与 treeHash。
 * gzip 流经原生 `node:zlib` 按 64KiB 分块带背压解压，不持有归档整包或普通条目正文。
 */
export async function readSkillArchiveStream(source, options) {
    guardStreamErrors(source);
    const timeoutGuard = createStreamTimeoutGuard(source, options);
    const archiveHash = createHash('sha256');
    let archiveSize = 0;
    const observeChunk = (chunk) => {
        timeoutGuard.touch();
        archiveHash.update(chunk);
        archiveSize += chunk.byteLength;
        return chunk;
    };
    try {
        const iterator = source[Symbol.asyncIterator]();
        let head;
        try {
            head = await readLeadingBytes(iterator, 2, observeChunk);
        }
        catch (error) {
            destroyStream(source);
            throw timeoutGuard.error() ?? error;
        }
        const replay = createReplayStream(head, iterator, source, observeChunk);
        timeoutGuard.bindReplay(replay);
        const { sink, result, abort } = createArchiveSummarySink();
        try {
            await pipeArchiveToSink(replay, sink, isGzipHeader(head));
            const summary = await result;
            return {
                ...summary,
                archiveSha256: archiveHash.digest('hex'),
                archiveSize,
            };
        }
        catch (error) {
            destroyStream(source);
            abort();
            throw timeoutGuard.error() ?? error;
        }
    }
    finally {
        timeoutGuard.dispose();
    }
}
function createStreamTimeoutGuard(source, options) {
    const idleMs = options?.idleTimeoutMs ?? 0;
    const maxMs = options?.maxDurationMs ?? 0;
    if (idleMs <= 0 && maxMs <= 0) {
        return {
            touch: () => undefined,
            bindReplay: () => undefined,
            dispose: () => undefined,
            error: () => undefined,
        };
    }
    let idleTimer;
    let maxTimer;
    let boundReplay;
    let timedOut;
    const dispose = () => {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
        if (maxTimer !== undefined) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
        }
    };
    const trigger = (message) => {
        if (timedOut)
            return;
        timedOut = new Error(message);
        dispose();
        if (!source.destroyed)
            source.destroy(timedOut);
        if (boundReplay && !boundReplay.destroyed)
            boundReplay.destroy(timedOut);
    };
    const armIdle = () => {
        if (idleMs <= 0 || timedOut)
            return;
        if (idleTimer !== undefined)
            clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            trigger(`skill archive stream idle timeout after ${String(idleMs)}ms`);
        }, idleMs);
    };
    armIdle();
    if (maxMs > 0) {
        maxTimer = setTimeout(() => {
            trigger(`skill archive stream exceeded max duration of ${String(maxMs)}ms`);
        }, maxMs);
    }
    return {
        touch: armIdle,
        bindReplay: (replay) => {
            boundReplay = replay;
            if (timedOut && !replay.destroyed)
                replay.destroy(timedOut);
        },
        dispose,
        error: () => timedOut,
    };
}
async function pipeArchiveToSink(replay, sink, gzip) {
    if (gzip) {
        const gunzip = createGunzip({ chunkSize: STREAM_CHUNK_BYTES });
        await pipeline(replay, gunzip, sink);
        return;
    }
    await pipeline(replay, sink);
}
function createArchiveSummarySink() {
    const hashes = new Map();
    let skillMd = null;
    let sawEof = false;
    let parserAborted = false;
    let failure;
    let rejectResult;
    const abortParser = () => {
        if (parserAborted)
            return;
        parserAborted = true;
        // 传入独立 Error，避免 node-tar parser.abort() 原地给外部捕获的网络/归档 Error 挂载 TAR_ABORT。
        parser.abort(new Error('skill archive stream aborted'));
    };
    const fail = (error) => {
        if (failure)
            return;
        failure = error;
        rejectResult?.(error);
    };
    const parser = new Parser({
        strict: true,
        onReadEntry: (entry) => consumeTarEntry(entry, hashes, (text) => {
            skillMd = text;
        }, (error) => {
            fail(error);
            abortParser();
        }),
    });
    parser.once('eof', () => {
        sawEof = true;
    });
    // 保持常驻 'error' 监听并在首个错误后立即 abortParser，避免同一 64KiB 块内后续坏块无监听同步抛错覆盖根因。
    parser.on('error', (error) => {
        fail(error instanceof Error ? error : new Error(String(error)));
        abortParser();
    });
    const result = new Promise((resolve, reject) => {
        rejectResult = reject;
        if (failure) {
            reject(failure);
            return;
        }
        parser.once('close', () => {
            if (failure) {
                reject(failure);
                return;
            }
            const files = [...hashes].map(([rel, sha256]) => ({ rel, sha256 }));
            resolve({ skillMd, treeHash: combineSkillTreeHash(files) });
        });
    });
    result.catch(() => undefined);
    const sink = new Writable({
        highWaterMark: STREAM_CHUNK_BYTES,
        write(chunk, _encoding, callback) {
            if (failure) {
                callback(failure);
                return;
            }
            // tar 遇到两空块 EOF 后不再把填充块喂给 Parser，避免 node-tar 内部对尾部零块做 O(N^2) Buffer.concat，
            // 同时继续排空上游 gunzip 以完成 gzip CRC32/ISIZE 校验与完整归档字节统计。
            if (!sawEof) {
                parser.write(chunk);
            }
            callback(failure);
        },
        final(callback) {
            if (failure) {
                callback(failure);
                return;
            }
            parser.end();
            callback(failure);
        },
    });
    return { sink, result, abort: abortParser };
}
function consumeTarEntry(entry, hashes, onSkillMd, onError) {
    const rel = normalizeArchivePath(entry.path);
    if (!rel || !ARCHIVE_FILE_TYPES.has(entry.type)) {
        entry.resume();
        return;
    }
    const hash = createHash('sha256');
    const isSkillMd = rel === 'SKILL.md';
    const chunks = [];
    let skillMdBytes = 0;
    let rejected = false;
    entry.on('data', (chunk) => {
        if (rejected)
            return;
        hash.update(chunk);
        if (!isSkillMd)
            return;
        skillMdBytes += chunk.byteLength;
        if (skillMdBytes > MAX_SKILL_MD_BYTES) {
            rejected = true;
            chunks.length = 0;
            onError(new Error(`SKILL.md exceeds maximum size (${String(MAX_SKILL_MD_BYTES)} bytes)`));
            entry.resume();
            return;
        }
        chunks.push(chunk);
    });
    entry.on('end', () => {
        if (rejected)
            return;
        hashes.set(rel, hash.digest('hex'));
        if (isSkillMd) {
            onSkillMd(Buffer.concat(chunks).toString('utf-8'));
        }
    });
}
async function readLeadingBytes(iterator, minBytes, observe) {
    const chunks = [];
    let total = 0;
    while (total < minBytes) {
        const step = await iterator.next();
        if (step.done)
            break;
        const buf = observe(toBuffer(step.value));
        if (buf.byteLength > 0) {
            chunks.push(buf);
            total += buf.byteLength;
        }
    }
    const single = chunks.length === 1 ? chunks[0] : undefined;
    return single ?? Buffer.concat(chunks);
}
/**
 * 把已嗅探的头部与底层异步迭代器拼回带背压的 Readable；下游出错调用 destroy 时同步销毁 source，
 * 避免 Readable.from(asyncGenerator) 在上游挂起等待下一包时因等待 iterator.next() 造成死锁。
 */
function createReplayStream(head, iterator, source, observe) {
    let headSent = head.byteLength === 0;
    let pulling = false;
    return new Readable({
        highWaterMark: STREAM_CHUNK_BYTES,
        read() {
            if (pulling)
                return;
            if (!headSent) {
                headSent = true;
                if (!this.push(head))
                    return;
            }
            pulling = true;
            void pullNextChunk(this, iterator, observe, () => {
                pulling = false;
            });
        },
        destroy(error, callback) {
            destroyStream(source);
            void iterator.return?.().catch(() => undefined);
            callback(error);
        },
    });
}
async function pullNextChunk(target, iterator, observe, onPause) {
    try {
        while (!target.destroyed) {
            const step = await iterator.next();
            if (target.destroyed)
                return;
            if (step.done) {
                target.push(null);
                return;
            }
            const buf = observe(toBuffer(step.value));
            if (buf.byteLength > 0 && !target.push(buf)) {
                onPause();
                return;
            }
        }
    }
    catch (error) {
        if (!target.destroyed) {
            target.destroy(error instanceof Error ? error : new Error(String(error)));
        }
    }
}
function chunkedArchiveStream(archive) {
    let offset = 0;
    return new Readable({
        highWaterMark: STREAM_CHUNK_BYTES,
        read() {
            if (offset >= archive.byteLength) {
                this.push(null);
                return;
            }
            const end = Math.min(offset + STREAM_CHUNK_BYTES, archive.byteLength);
            this.push(Buffer.from(archive.buffer, archive.byteOffset + offset, end - offset));
            offset = end;
        },
    });
}
function isGzipHeader(head) {
    return head.byteLength >= 2 && head[0] === GZIP_MAGIC_0 && head[1] === GZIP_MAGIC_1;
}
function toBuffer(chunk) {
    if (Buffer.isBuffer(chunk))
        return chunk;
    if (typeof chunk === 'string')
        return Buffer.from(chunk, 'utf-8');
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}
function guardStreamErrors(stream) {
    if (stream.listenerCount('error') === 0) {
        stream.on('error', () => undefined);
    }
}
function destroyStream(stream) {
    if (!stream.destroyed)
        stream.destroy();
}
function normalizeArchivePath(path) {
    return path.replace(/^(?:\.?\/)+/u, '').replace(/\/+$/u, '');
}
/** 从 SKILL.md YAML frontmatter 取 `name` / `description`；支持 `|` / `>` 块标量。 */
export function extractSkillFrontmatter(content) {
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    if (!fmMatch?.[1])
        return { name: '', description: '' };
    const fm = fmMatch[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(fm);
    const descMatch = /^description:\s*(.+)$/m.exec(fm);
    return {
        name: nameMatch?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '',
        description: descMatch?.[1] ? frontmatterDescription(fm, descMatch) : '',
    };
}
function frontmatterDescription(fm, descMatch) {
    const val = (descMatch[1] ?? '').trim();
    if (!/^[|>][+-]?$/.test(val))
        return val.replace(/^["']|["']$/g, '');
    // YAML 块标量：收集缩进的续行
    const afterDesc = fm.slice(fm.indexOf(descMatch[0]) + descMatch[0].length);
    const lines = [];
    for (const line of afterDesc.split(/\r?\n/)) {
        if (/^\s+\S/.test(line)) {
            lines.push(line.trim());
        }
        else if (line.trim() === '') {
            if (lines.length > 0)
                lines.push('');
        }
        else {
            break;
        }
    }
    return lines
        .join(' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
}
//# sourceMappingURL=skill-package.js.map