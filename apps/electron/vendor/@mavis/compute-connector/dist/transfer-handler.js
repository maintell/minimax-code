import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { resolveDefaultConnectorComputeDataDir, resolveFencedPath } from './path-guard.js';
async function runWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        while (cursor < items.length) {
            const idx = cursor++;
            results[idx] = await worker(items[idx], idx);
        }
    });
    await Promise.all(runners);
    return results;
}
function isAllowedHttpUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    }
    catch {
        return false;
    }
}
/**
 * User-owned Compute Connectors run outside Aliyun's private VPC and cannot reach
 * `*-internal.aliyuncs.com` endpoints.OSS V1 presigned URLs sign `/<bucket>/<key>`
 * rather than `Host`, so rewriting `-internal.aliyuncs.com` to `.aliyuncs.com`
 * keeps the signature valid while routing over the public internet.
 */
export function normalizeConnectorTransferUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
            return rawUrl;
        if (!/-internal\.aliyuncs\.com$/iu.test(parsed.hostname))
            return rawUrl;
        const sigVer = parsed.searchParams.get('x-oss-signature-version') ?? '';
        const signedHeaders = parsed.searchParams.get('x-oss-additional-headers') ?? '';
        if (sigVer.toUpperCase().startsWith('OSS4-') && /\bhost\b/iu.test(signedHeaders)) {
            return rawUrl;
        }
        parsed.hostname = parsed.hostname.replace(/-internal\.aliyuncs\.com$/iu, '.aliyuncs.com');
        return parsed.toString();
    }
    catch {
        return rawUrl;
    }
}
export class ConnectorTransferHandler {
    getWorkspaceRoot;
    fetchImpl;
    getComputeDataDir;
    constructor(getWorkspaceRoot, fetchImpl = globalThis.fetch, options) {
        this.getWorkspaceRoot = getWorkspaceRoot;
        this.fetchImpl = fetchImpl;
        const customDir = options?.computeDataDir;
        this.getComputeDataDir =
            typeof customDir === 'function'
                ? customDir
                : customDir
                    ? () => customDir
                    : () => resolveDefaultConnectorComputeDataDir();
    }
    async downloadFiles(req, signal) {
        const items = req.items ?? [];
        if (items.length === 0)
            return { results: [] };
        const timeoutMs = Math.max(5_000, Math.trunc((req.timeout_seconds ?? 300) * 1000));
        const concurrency = Math.max(1, Math.min(16, Math.trunc(req.concurrency ?? 8)));
        const computeDataDir = this.getComputeDataDir();
        const stagedMoves = [];
        const results = await runWithConcurrency(items, concurrency, async (item) => {
            if (!isAllowedHttpUrl(item.url)) {
                return { path: item.path, ok: false, error_code: 'INVALID_URL_SCHEME' };
            }
            const effectiveUrl = normalizeConnectorTransferUrl(item.url);
            let resolvedPath;
            try {
                resolvedPath = (await resolveFencedPath(item.path, this.getWorkspaceRoot(), {
                    mustNotBeRoot: true,
                    accessMode: 'mutate',
                    computeDataDir,
                })).resolvedPath;
            }
            catch {
                return { path: item.path, ok: false, error_code: 'PATH_REJECTED' };
            }
            let stageDir;
            try {
                stageDir = req.staging_dir
                    ? (await resolveFencedPath(req.staging_dir, this.getWorkspaceRoot(), {
                        accessMode: 'mutate',
                        computeDataDir,
                    })).resolvedPath
                    : path.dirname(resolvedPath);
            }
            catch {
                return { path: item.path, ok: false, error_code: 'PATH_REJECTED' };
            }
            await mkdir(stageDir, { recursive: true });
            const tmpPath = path.join(stageDir, `.dl-${randomUUID()}.tmp`);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const combinedSignal = signal
                ? AbortSignal.any([signal, controller.signal])
                : controller.signal;
            try {
                combinedSignal.throwIfAborted();
                const resp = await this.fetchImpl(effectiveUrl, {
                    method: 'GET',
                    signal: combinedSignal,
                });
                if (!resp.ok) {
                    return { path: item.path, ok: false, error_code: 'HTTP_ERROR' };
                }
                const buf = Buffer.from(await resp.arrayBuffer());
                const actualSha256 = createHash('sha256').update(buf).digest('hex');
                if ((item.size !== undefined && item.size >= 0 && buf.byteLength !== item.size) ||
                    (item.sha256 && actualSha256.toLowerCase() !== item.sha256.toLowerCase())) {
                    return {
                        path: item.path,
                        ok: false,
                        sha256: actualSha256,
                        size: buf.byteLength,
                        error_code: 'CHECKSUM_MISMATCH',
                    };
                }
                await writeFile(tmpPath, buf);
                if (item.mode !== undefined) {
                    await chmod(tmpPath, item.mode).catch(() => undefined);
                }
                if (req.all_or_nothing) {
                    stagedMoves.push({ tmpPath, dstPath: resolvedPath, mode: item.mode });
                }
                else {
                    await mkdir(path.dirname(resolvedPath), { recursive: true });
                    await rename(tmpPath, resolvedPath);
                }
                return { path: item.path, ok: true, sha256: actualSha256, size: buf.byteLength };
            }
            catch (err) {
                await unlink(tmpPath).catch(() => undefined);
                const isTimeout = err?.name === 'AbortError';
                return { path: item.path, ok: false, error_code: isTimeout ? 'TIMEOUT' : 'HTTP_ERROR' };
            }
            finally {
                clearTimeout(timer);
            }
        });
        if (req.all_or_nothing) {
            const allOk = results.every((r) => r.ok);
            if (!allOk) {
                await Promise.all(stagedMoves.map((m) => unlink(m.tmpPath).catch(() => undefined)));
                return { results };
            }
            for (const m of stagedMoves) {
                await mkdir(path.dirname(m.dstPath), { recursive: true });
                await rename(m.tmpPath, m.dstPath);
            }
        }
        return { results };
    }
    async uploadFiles(req, signal) {
        const items = req.items ?? [];
        if (items.length === 0)
            return { results: [] };
        const timeoutMs = Math.max(5_000, Math.trunc((req.timeout_seconds ?? 300) * 1000));
        const concurrency = Math.max(1, Math.min(16, Math.trunc(req.concurrency ?? 8)));
        const computeDataDir = this.getComputeDataDir();
        const results = await runWithConcurrency(items, concurrency, async (item) => {
            if (!isAllowedHttpUrl(item.url)) {
                return { path: item.path, ok: false, error_code: 'INVALID_URL_SCHEME' };
            }
            const effectiveUrl = normalizeConnectorTransferUrl(item.url);
            let resolvedPath;
            try {
                resolvedPath = (await resolveFencedPath(item.path, this.getWorkspaceRoot(), {
                    accessMode: 'read',
                    computeDataDir,
                })).resolvedPath;
            }
            catch {
                return { path: item.path, ok: false, error_code: 'PATH_REJECTED' };
            }
            const st = await stat(resolvedPath).catch(() => null);
            if (!st || !st.isFile()) {
                return { path: item.path, ok: false, error_code: 'PATH_REJECTED' };
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const combinedSignal = signal
                ? AbortSignal.any([signal, controller.signal])
                : controller.signal;
            try {
                combinedSignal.throwIfAborted();
                const body = await readFile(resolvedPath);
                combinedSignal.throwIfAborted();
                const sha256 = createHash('sha256').update(body).digest('hex');
                const headers = {};
                if (item.content_type)
                    headers['Content-Type'] = item.content_type;
                if (item.content_md5)
                    headers['Content-MD5'] = item.content_md5;
                void createReadStream;
                const resp = await this.fetchImpl(effectiveUrl, {
                    method: 'PUT',
                    headers,
                    body,
                    signal: combinedSignal,
                });
                if (!resp.ok) {
                    return { path: item.path, ok: false, error_code: 'HTTP_ERROR' };
                }
                return { path: item.path, ok: true, sha256, size: body.byteLength };
            }
            catch (err) {
                const isTimeout = err?.name === 'AbortError';
                return { path: item.path, ok: false, error_code: isTimeout ? 'TIMEOUT' : 'HTTP_ERROR' };
            }
            finally {
                clearTimeout(timer);
            }
        });
        return { results };
    }
}
//# sourceMappingURL=transfer-handler.js.map