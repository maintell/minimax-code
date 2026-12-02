/**
 * OSS 模块
 * 上传/下载文件到 OSS
 */
import * as fs from "fs/promises";
import { createReadStream } from "fs";
import path_ from "path";
import { net, app } from "electron";
import { getUserInfo } from "../../ipc/storage.ipc";
import logger from "../../utils/logger";
import { isDev, isEn, DOMAIN_URL } from "../../config";
import { getStandardUserAgent } from "../../utils/tool";
import { assertSameLoginEpoch } from "@mavis/oauth-core";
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
    const send = () => net.fetch(url, {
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
/**
 * 获取预签名 URL
 * @returns 预签名 URL 响应
 */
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
        url.searchParams.set('desktop_version', app.getVersion());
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
        const data = (await resp.json());
        return data;
    }
    catch (error) {
        logger.error(`[OSS] Failed to get presigned URL: ${path}, error: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
    }
};

/**
 * 上传单个文件到 OSS
 * @param fileInfo 文件元信息
 * @returns 上传结果
 */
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
        // 如果是 /user/download/xxx.mp4 -> xxx.mp4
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
        // 检查文件是否存在并获取大小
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
        // 使用 PUT 方法上传到预签名 URL
        // ⚠️ 注意：不要设置 Content-Type 和 Content-Length
        // 预签名 URL 的签名已包含这些信息，手动设置会导致签名不匹配
        const STREAM_THRESHOLD = 50 * 1024 * 1024; // 50MB
        let uploadResponse;
        // 诊断日志包不管多大都一次读进内存再 PUT。流式请求体并不能真正边读边传：Electron net.fetch 不支持
        // chunked 上传，会先把请求体全部读完才发请求，而且每读一块都要把已读内容整体复制一遍。按默认 64KB
        // 一块读 300MB 的包，内存会涨到约 5GB，读的时间也随大小成平方增长。一次读入时，内存约为文件大小
        // 加上 Electron 网络层的拷贝；诊断包有 512MB 上限，可以接受。其他文件可能超过 readFile 能读的
        // 2GiB，仍走原来的分支。
        if (!isLog && fileSize >= STREAM_THRESHOLD) {
            // 大文件使用流式上传，避免 V8 OOM
            const fileStream = createReadStream(file_path);
            const body = new ReadableStream({
                start(controller) {
                    fileStream.on('data', (chunk) => {
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                            fileStream.pause();
                        }
                    });
                    fileStream.on('end', () => controller.close());
                    fileStream.on('error', (err) => controller.error(err));
                },
                pull() {
                    fileStream.resume();
                },
                cancel() {
                    fileStream.destroy();
                },
            });
            uploadResponse = await net.fetch(presignedUrl, {
                method: 'PUT',
                body,
                duplex: 'half',
                ...(signal ? { signal } : {}),
            });
        }
        else {
            const fileBuffer = await fs.readFile(file_path);
            uploadResponse = await net.fetch(presignedUrl, {
                method: 'PUT',
                body: fileBuffer,
                ...(signal ? { signal } : {}),
            });
        }
        logger.info(`[OSS] Upload response: ${JSON.stringify(uploadResponse)}`);
        if (!uploadResponse.ok) {
            // 获取错误响应体以便调试
            let errorBody = '';
            try {
                errorBody = await uploadResponse.text();
            }
            catch (e) {
                errorBody = '(unable to read error body)';
            }
            logger.error(`[OSS] Upload failed: ${uploadResponse.status} ${uploadResponse.statusText}`);
            logger.error(`[OSS] Error body: ${errorBody}`);
            return {
                ...fileInfo,
                success: FILE_META_FAILED,
                err_msg: `Upload failed with status: ${uploadResponse.status} ${uploadResponse.statusText}`,
            };
        }
        // 从预签名 URL 中提取 CDN URL（去掉查询参数）
        const cdnUrl = presignedUrl.split('?')[0];
        logger.info(`[OSS] Upload successful: from ${file_path} to ${cdnUrl}`);
        return {
            ...fileInfo,
            upload_id: uploadId,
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

/**
 * 批量上传文件到 OSS
 * @param files 文件元信息数组
 * @returns 上传结果数组
 */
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
        const response = await net.fetch(cdnUrl);
        if (!response.ok) {
            throw new Error(`HTTP error: ${response.status} ${response.statusText}`);
        }
        // 确保目标目录存在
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

