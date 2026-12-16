import * as fs from "fs/promises";
import { createReadStream } from "fs";
import * as http from "node:http";
import * as https from "node:https";
import path_ from "path";
import * as electron from "electron";
import { getUserInfo } from "../../ipc/storage.ipc";
import logger from "../../utils/logger";
import { isDev, isEn, DOMAIN_URL } from "../../config";
import { getStandardUserAgent } from "../../utils/tool";
import { assertSameLoginEpoch } from "@mavis/oauth-core";
import { resolveOutboundProxyUrl, createOutboundProxyAgent } from "../remote-control-bridge/ws-proxy";
const FILE_META_SUCCESS = 1;
const FILE_META_FAILED = 0;
const PATH = '/matrix/api/v1/log/upload';
const DESKTOP_UPLOAD_PATH = '/matrix/api/v1/desktop/upload';
/** 这次拿到的登录凭证不属于调用方指定的账号（发请求前换了号），请求没有发出。 */
export class SharedAuthAccountMismatchError extends Error {
    constructor() {
        super('Shared OAuth access token belongs to another account.');
        this.name = 'SharedAuthAccountMismatchError';
    }
}

/** 查这次凭证属于哪个账号（按 token 缓存），和 expectedUserId 对不上、或查不出账号就不发请求。 */
async function assertLeaseAccount(session, lease, expectedUserId) {
    const identity = await session.resolveRuntimeIdentity?.(lease);
    const userId = identity?.realUserID || identity?.userID;
    if (userId !== expectedUserId)
        throw new SharedAuthAccountMismatchError();
}
let sharedAuthConfiguration;
export function configureOSSSharedAuthSession(session, options = {}) {
    const configuration = { session, ...options };
    sharedAuthConfiguration = configuration;
    return () => {
        if (sharedAuthConfiguration === configuration)
            sharedAuthConfiguration = undefined;
    };
}
/** 合并调用方的取消信号和超时；两者都没有时返回 undefined，保持原来不限时的行为。 */
function combineSignals(signal, timeoutMs) {
    const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    if (signal && timeout)
        return AbortSignal.any([signal, timeout]);
    return signal ?? timeout;
}
/**
 * 等 work 的结果，最多等 ms；到点不论 work 有没有结束，都改用 onExpire() 的返回值，此后 work 的结果不再使用。
 * 这个时限只看自己的计时器，不靠取消信号生效：Electron net.fetch 等底层请求收到 abort 后
 * 不一定会结束，取消信号只用来尽量让底层请求停下。
 */
export function settleWithin(work, ms, onExpire) {
    let timer;
    const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(onExpire()), ms);
    });
    return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
/** 主进程直连 Matrix 网关的域名；开发包固定走测试环境，与 renderer 的 AUTH_API_URL 一致。 */
export function resolveMatrixApiOrigin() {
    return isDev
        ? isEn
            ? 'https://matrix-overseas-test.xaminim.com'
            : 'https://matrix-test.xaminim.com'
        : DOMAIN_URL;
}
/**
 * 主进程带登录态发 POST：Bearer 取自 Shared OAuth session，401 时按 session 的决定刷新重试一次，
 * 期间换了登录账号就放弃；最终要求重新登录时通知调用方同步登出。返回最后一次响应，由调用方判断状态。
 */
export async function fetchWithSharedAuth(url, request) {
    const configuration = sharedAuthConfiguration;
    if (!configuration) {
        throw new Error('Main OSS Shared OAuth session is not configured.');
    }
    const signal = combineSignals(request.signal, request.timeoutMs);
    let lease = await configuration.session.getAccessToken(30000);
    if (request.expectedUserId !== undefined) {
        await assertLeaseAccount(configuration.session, lease, request.expectedUserId);
    }
    const send = () => electron.net.fetch(url, {
        method: 'POST',
        ...(signal ? { signal } : {}),
        headers: {
            'User-Agent': getStandardUserAgent(),
            Origin: DOMAIN_URL,
            Referer: DOMAIN_URL + '/',
            'Content-Type': 'application/json',
            ...request.extraHeaders?.(),
            Authorization: `Bearer ${lease.accessToken}`,
        },
        body: request.body,
    });
    let resp = await send();
    if (resp.status === 401) {
        let decision = await configuration.session.handleUnauthorized(lease.generation, lease.loginEpoch);
        if (decision === 'retry') {
            await resp.arrayBuffer().catch(() => undefined);
            const requestEpoch = lease.loginEpoch;
            lease = await configuration.session.getAccessToken(30000);
            assertSameLoginEpoch(requestEpoch, lease.loginEpoch);
            resp = await send();
            if (resp.status === 401) {
                decision = await configuration.session.handleUnauthorized(lease.generation, lease.loginEpoch);
            }
        }
        if (decision === 'logout') {
            await configuration.onAccessTokenInvalidated?.();
        }
    }
    return resp;
}
export const getPresignedUrl = async (isLog = false, baseFileName,
/** 可选取消信号（上传总超时用）；不传与原来一致。 */
signal,
/** 要求凭证属于该账号，见 fetchWithSharedAuth；不传不核对。 */
expectedUserId) => {
    const userInfo = getUserInfo();
    const url = new URL(`${resolveMatrixApiOrigin()}${isLog ? PATH : DESKTOP_UPLOAD_PATH}`);
    if (isLog) {
        // 与渲染进程公共参数同名：安装包版本带通道后缀（内测包是 -preview），服务端据此区分内测上报。
        url.searchParams.set('is_desktop', '1');
        url.searchParams.set('desktop_version', electron.app.getVersion());
    }
    const path = url.toString();
    try {
        const body = JSON.stringify({
            device_id: userInfo.deviceID,
            base_file_name: baseFileName,
        });
        const resp = await fetchWithSharedAuth(path, {
            body,
            ...(signal ? { signal } : {}),
            ...(expectedUserId !== undefined ? { expectedUserId } : {}),
        });
        if (!resp.ok) {
            throw new Error(`OSS presigned URL request failed with HTTP ${resp.status}.`);
        }
        const raw = (await resp.json());
        const uploadId = raw.upload_id !== undefined && raw.upload_id !== null ? String(raw.upload_id).trim() : '';
        return {
            ...raw,
            upload_id: uploadId,
        };
    }
    catch (error) {
        logger.error(`[OSS] Failed to get presigned URL: ${path}, error: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
    }
};

export const uploadToOSS = async (fileInfo, isLog = false,
/**
 * timeoutMs：取预签名地址加上传的总超时，超时按上传失败返回；不传不限，其他调用方行为不变。
 * expectedUserId：取预签名地址的凭证必须属于该账号，否则抛 SharedAuthAccountMismatchError
 * （不当成普通上传失败），由调用方决定怎么处理；不传不核对。
 * signal：调用方的取消信号（如看门狗到点后让请求尽量停下），与 timeoutMs 同时生效。
 */
options = {}) => {
    const { file_path } = fileInfo;
    const signal = combineSignals(options.signal, options.timeoutMs);
    if (!file_path) {
        return {
            ...fileInfo,
            success: FILE_META_FAILED,
            err_msg: 'No file path provided',
        };
    }
    let fileName = '';
    try {
        fileName = path_.basename(file_path);
    }
    catch (error) {
        // ignored
    }
    try {
        const { upload_url: presignedUrl, upload_id: uploadId } = await (0, getPresignedUrl)(isLog, fileName, signal, options.expectedUserId);
        logger.info(`[OSS] Upload ID: ${uploadId}`);
        if (!presignedUrl) {
            return {
                ...fileInfo,
                success: FILE_META_FAILED,
                err_msg: 'No presigned url provided',
            };
        }
        let fileSize;
        try {
            const fileStat = await fs.stat(file_path);
            fileSize = fileStat.size;
        }
        catch {
            return {
                ...fileInfo,
                success: FILE_META_FAILED,
                err_msg: `File not found: ${file_path}`,
            };
        }
        // 使用 Node http/https 流式 PUT 到预签名 URL：
        // 1. 规避 fs.readFile 对 >2GiB 文件的 ERR_FS_FILE_TOO_LARGE 以及 Electron net.fetch 在非 chunked
        //    模式下的整包内存拼接与平方级拷贝，使最大 4GiB 诊断包保持恒定内存占用；
        // 2. 显式携带精确 Content-Length（非 chunked），且不附带未参与 OSS 预签名的 Content-Type。
        const uploadResponse = await putFileToPresignedUrl(presignedUrl, file_path, fileSize, signal);
        logger.info(`[OSS] Upload response status: ${uploadResponse.status}`);
        if (!uploadResponse.ok) {
            const errorBody = uploadResponse.bodyText || '(empty error body)';
            logger.error(`[OSS] Upload failed: ${uploadResponse.status} ${uploadResponse.statusText}`);
            logger.error(`[OSS] Error body: ${errorBody}`);
            return {
                ...fileInfo,
                success: FILE_META_FAILED,
                err_msg: `Upload failed with status: ${uploadResponse.status} ${uploadResponse.statusText}`,
            };
        }
        const cdnUrl = presignedUrl.split('?')[0];
        logger.info(`[OSS] Upload successful: from ${file_path} to ${cdnUrl}`);
        return {
            ...fileInfo,
            upload_id: uploadId || undefined,
            cdn_url: cdnUrl,
            success: FILE_META_SUCCESS,
        };
    }
    catch (error) {
        if (error instanceof SharedAuthAccountMismatchError)
            throw error;
        logger.error(`[OSS] Upload error: ${error}`);
        return {
            ...fileInfo,
            success: FILE_META_FAILED,
            err_msg: error instanceof Error ? error.message : 'Unknown error',
        };
    }
};

const UPLOAD_STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;
async function putFileToPresignedUrl(presignedUrl, filePath, fileSize, signal) {
    if (signal?.aborted) {
        throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError');
    }
    const target = new URL(presignedUrl);
    const isHttps = target.protocol === 'https:';
    const defaultSession = 'session' in electron
        ? electron.session?.defaultSession
        : undefined;
    const proxyResolver = defaultSession?.resolveProxy;
    const resolveProxy = proxyResolver
        ? (probeUrl) => proxyResolver.call(defaultSession, probeUrl)
        : undefined;
    const proxyUrl = await resolveOutboundProxyUrl(presignedUrl, {
        ...(resolveProxy ? { resolveProxy } : {}),
    });
    if (signal?.aborted) {
        throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError');
    }
    const agent = proxyUrl ? createOutboundProxyAgent(proxyUrl, isHttps) : undefined;
    const fileStream = createReadStream(filePath, { highWaterMark: UPLOAD_STREAM_CHUNK_BYTES });
    return new Promise((resolve, reject) => {
        let settled = false;
        let earlyHttpError = false;
        const requestFn = isHttps ? https.request : http.request;
        const req = requestFn(target, {
            method: 'PUT',
            headers: {
                'Content-Length': String(fileSize),
            },
            ...(agent ? { agent } : {}),
        });
        const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
            fileStream.destroy();
            agent?.destroy();
        };
        const resolveOnce = (value) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve(value);
        };
        const rejectOnce = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onAbort = () => {
            const reason = signal?.reason instanceof Error
                ? signal.reason
                : new DOMException('The operation was aborted.', 'AbortError');
            fileStream.unpipe(req);
            fileStream.destroy();
            req.destroy(reason);
            rejectOnce(reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        req.on('response', (res) => {
            const status = res.statusCode ?? 0;
            const statusText = res.statusMessage ?? '';
            if (status >= 400) {
                earlyHttpError = true;
                fileStream.unpipe(req);
                fileStream.destroy();
            }
            const chunks = [];
            let captured = 0;
            res.on('data', (chunk) => {
                if (captured >= MAX_ERROR_RESPONSE_BYTES)
                    return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                const slice = buf.subarray(0, MAX_ERROR_RESPONSE_BYTES - captured);
                chunks.push(slice);
                captured += slice.byteLength;
            });
            res.on('end', () => {
                if (earlyHttpError)
                    req.destroy();
                resolveOnce({
                    ok: status >= 200 && status < 300,
                    status,
                    statusText,
                    bodyText: Buffer.concat(chunks).toString('utf8'),
                });
            });
            res.on('error', (error) => {
                rejectOnce(error);
            });
        });
        req.on('error', (error) => {
            if (earlyHttpError)
                return;
            rejectOnce(error);
        });
        fileStream.on('error', (error) => {
            req.destroy(error);
            rejectOnce(error);
        });
        fileStream.pipe(req);
    });
}
export const uploadMultipleToOSS = async (files, isLog = false) => {
    const results = [];
    for (const file of files) {
        results.push(await (0, uploadToOSS)(file, isLog));
    }
    return results;
};

/**
 * 从 OSS 下载文件到本地
 * @param cdnUrl CDN URL
 * @param filePath 本地文件路径
 * @returns 是否下载成功
 */
export const downloadFromOSS = async (cdnUrl, filePath) => {
    try {
        const response = await electron.net.fetch(cdnUrl);
        if (!response.ok) {
            throw new Error(`HTTP error: ${response.status} ${response.statusText}`);
        }
        const dir = path_.dirname(filePath);
        await fs.mkdir(dir, { recursive: true });
        const buffer = await response.arrayBuffer();
        await fs.writeFile(path_.normalize(filePath), Buffer.from(buffer));
        logger.info(`[OSS] Download successful: from ${cdnUrl} to ${filePath}`);
        return true;
    }
    catch (error) {
        logger.error(`[OSS] Download error: ${error}`);
        throw error;
    }
};

