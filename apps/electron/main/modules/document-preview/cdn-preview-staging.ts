import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
/** Operations assets use the same public CDNs as announcement images in both regions. */
const CDN_HOSTS = new Set([
    'cdn.hailuoai.com',
    'cdn.hailuoai.video',
    'agent-cdn.minimax.io',
    'file.cdn.minimax.io',
    'filecdn.minimax.chat',
]);
export let MAX_CDN_PREVIEW_BYTES = 64 * 1024 * 1024;
export function isAllowedPreviewCdnUrl(value) {
    if (typeof value !== 'string' || value.length > 8192)
        return false;
    try {
        const url = new URL(value);
        return (url.protocol === 'https:' &&
            !url.username &&
            !url.password &&
            !url.port &&
            CDN_HOSTS.has(url.hostname));
    }
    catch {
        return false;
    }
}
/** No cookies, arbitrary paths or renderer bytes. The source owner releases this private copy. */
export async function stageCdnPreview(input, request = fetch) {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120000)]);
    let directory;
    let code = 'UPSTREAM';
    try {
        let url = input.cdnUrl;
        for (let redirects = 0; redirects <= 3; redirects += 1) {
            signal.throwIfAborted();
            if (!isAllowedPreviewCdnUrl(url)) {
                code = 'UNSUPPORTED_URL';
                throw new Error(code);
            }
            const response = await request(url, { signal, credentials: 'omit', redirect: 'manual' });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await response.body?.cancel();
                const location = response.headers.get('location');
                if (!location || redirects === 3)
                    throw new Error('redirect_limit');
                url = new URL(location, url).href;
                continue;
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel();
                throw new Error('download_failed');
            }
            if (Number(response.headers.get('content-length')) > MAX_CDN_PREVIEW_BYTES) {
                await response.body.cancel();
                code = 'TOO_LARGE';
                throw new Error(code);
            }
            directory = await mkdtemp(path.join(tmpdir(), 'mcode-cdn-preview-'));
            const filePath = path.join(directory, 'presentation.pptx');
            const file = await open(filePath, 'wx', 0o600);
            const reader = response.body.getReader();
            let total = 0;
            try {
                for (;;) {
                    signal.throwIfAborted();
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    total += value.byteLength;
                    if (total > MAX_CDN_PREVIEW_BYTES) {
                        code = 'TOO_LARGE';
                        throw new Error(code);
                    }
                    await file.writeFile(value);
                }
            }
            finally {
                await reader.cancel().catch(() => undefined);
                await file.close();
            }
            signal.throwIfAborted();
            const owned = directory;
            return {
                directory: owned,
                filePath,
                release: () => rm(owned, { recursive: true, force: true }),
            };
        }
        throw new Error('redirect_limit');
    }
    catch {
        if (directory)
            await rm(directory, { recursive: true, force: true });
        return { failureCode: code };
    }
}
