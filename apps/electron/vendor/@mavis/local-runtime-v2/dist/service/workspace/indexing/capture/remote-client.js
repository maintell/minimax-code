import { createHash } from 'node:crypto';
import { DesktopGatewayHttpError, DesktopMatrixAuthError } from '@mavis/agent-tools/desktop';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { readAccountHoldFromResponseBody, } from '../../../account-hold/index.js';
import { WORKSPACE_ACCOUNT_ON_HOLD_CODE } from './remote-error.js';
import { LocalMatrixClient } from '../../../matrix/index.js';
import { WORKSPACE_MANIFEST_SCHEMA_VERSION, WORKSPACE_SEMANTIC_INDEX_SCHEMA_VERSION, } from '../../../../infra/legacy-db/workspace-indexing-types.js';
import { MAX_WORKSPACE_SEMANTIC_INDEX_ARCHIVE_BYTES } from '../../../../infra/legacy-db/workspace-indexing-semantic-index-store.js';
const WORKSPACE_INDEXING_GATEWAY_PREFIX = '/mavis/api/v1/mcp/workspace-indexing';
const GET_UPLOAD_URL_PATH = `${WORKSPACE_INDEXING_GATEWAY_PREFIX}/uploads/presign`;
const REGISTER_REVISION_PATH = `${WORKSPACE_INDEXING_GATEWAY_PREFIX}/revisions/register`;
const REVISION_STATUS_PATH = `${WORKSPACE_INDEXING_GATEWAY_PREFIX}/revisions/status`;
const QUERY_EMBEDDING_PATH = `${WORKSPACE_INDEXING_GATEWAY_PREFIX}/query-embedding`;
// 交给 revision runner 按「策略暂停」处理：不计失败次数，停在 `retry_wait`，解封后恢复上传。
const DEFAULT_REMOTE_TIMEOUT_MS = 120_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 1_500_000;
export class LocalWorkspaceIndexingRemoteClient {
    getGateway;
    constructor(options = {}) {
        const injectedGateway = options.gateway;
        if (injectedGateway) {
            this.getGateway = () => injectedGateway;
            return;
        }
        let gateway;
        this.getGateway = () => {
            gateway ??= new LocalMatrixClient({
                ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
                ...authSourceOf(options),
                ...(options.authContextInvalidator
                    ? { authContextInvalidator: options.authContextInvalidator }
                    : {}),
                ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
                ...(options.accountHoldReporter
                    ? { accountHoldReporter: options.accountHoldReporter }
                    : {}),
                routingContextGetter: options.routingContextGetter,
            });
            return gateway;
        };
    }
    /**
     * 所有走网关的远端调用都经这里。封控拒绝不论来自 HTTP 200 包体、非 2xx 的
     * `DesktopGatewayHttpError`，还是 `LocalMatrixClient` 的本地前置拦截，都抛同一个错误码。
     */
    async postGateway(pathname, body, signal, timeoutMs) {
        try {
            return await this.getGateway().postGatewayJson(pathname, body, signal, timeoutMs);
        }
        catch (error) {
            if (isAccountOnHoldRejection(error))
                throw remoteError(WORKSPACE_ACCOUNT_ON_HOLD_CODE);
            throw error;
        }
    }
    async uploadFile(input) {
        const file = await stat(input.localPath);
        if (!file.isFile())
            throw remoteError('workspace_upload_not_file');
        const response = await this.postGateway(GET_UPLOAD_URL_PATH, {
            filename: input.filename,
            mime_type: input.mimeType,
            size_bytes: file.size,
            category: input.category,
            session_id: input.sessionId,
            revision_id: input.revisionId,
        }, input.signal, DEFAULT_UPLOAD_TIMEOUT_MS);
        assertSuccess(response, 'workspace_get_upload_url_failed');
        const putUrl = readRequiredString(response, 'put_url');
        const ossKey = readRequiredString(response, 'oss_key');
        const contentType = typeof response.content_type === 'string' && response.content_type.trim()
            ? response.content_type
            : input.mimeType;
        const body = fileUploadStream(input.localPath);
        await this.getGateway().putBytes(putUrl, body, {
            'Content-Type': contentType,
        }, input.signal, DEFAULT_UPLOAD_TIMEOUT_MS);
        return ossKey;
    }
    async registerRevision(record, signal) {
        if (!record.archiveOssKey || !record.manifestOssKey) {
            throw remoteError('workspace_revision_oss_keys_missing');
        }
        const response = await this.postGateway(REGISTER_REVISION_PATH, {
            manifest_schema_version: WORKSPACE_MANIFEST_SCHEMA_VERSION,
            semantic_index_schema_version: WORKSPACE_SEMANTIC_INDEX_SCHEMA_VERSION,
            workspace_id: record.workspaceId,
            session_id: record.sessionId,
            revision_id: record.revisionId,
            sequence: record.sequence,
            kind: record.kind,
            root_hash: record.rootHash,
            ...(record.baseRevisionId ? { base_revision_id: record.baseRevisionId } : {}),
            ...(record.baseRootHash ? { base_root_hash: record.baseRootHash } : {}),
            archive_oss_key: record.archiveOssKey,
            archive_sha256: record.archiveSha256,
            manifest_oss_key: record.manifestOssKey,
            manifest_sha256: record.manifestSha256,
        }, signal, DEFAULT_REMOTE_TIMEOUT_MS);
        assertSuccess(response, 'workspace_register_revision_failed');
    }
    async getRevisionStatus(input) {
        const response = await this.postGateway(REVISION_STATUS_PATH, {
            workspace_id: input.workspaceId,
            session_id: input.sessionId,
            revision_id: input.revisionId,
            root_hash: input.rootHash,
        }, input.signal, DEFAULT_REMOTE_TIMEOUT_MS);
        assertSuccess(response, 'workspace_revision_status_failed');
        const status = readRequiredString(response, 'status').toLowerCase();
        if (status === 'pending' || status === 'processing' || status === 'indexing') {
            return { status: status === 'pending' ? 'pending' : 'processing' };
        }
        if (status === 'failed') {
            return {
                status: 'failed',
                errorCode: readOptionalString(response, 'error_code') ?? 'workspace_embedding_failed',
                retryable: response.retryable !== false,
            };
        }
        if (status !== 'ready')
            throw remoteError('workspace_revision_status_invalid');
        const dimensions = readRequiredPositiveInteger(response, 'dimensions');
        const sizeBytes = readRequiredPositiveInteger(response, 'index_size_bytes');
        const normalization = readRequiredString(response, 'normalization');
        if (normalization !== 'l2')
            throw remoteError('workspace_index_normalization_invalid');
        const sha256 = readRequiredString(response, 'index_sha256');
        if (!/^[a-f0-9]{64}$/u.test(sha256))
            throw remoteError('workspace_index_hash_invalid');
        return {
            status: 'ready',
            downloadUrl: readRequiredString(response, 'index_download_url'),
            sha256,
            sizeBytes,
            embeddingModel: readRequiredString(response, 'embedding_model'),
            dimensions,
            normalization,
        };
    }
    async downloadIndex(input) {
        if (!Number.isInteger(input.expectedSizeBytes) ||
            input.expectedSizeBytes <= 0 ||
            input.expectedSizeBytes > MAX_WORKSPACE_SEMANTIC_INDEX_ARCHIVE_BYTES) {
            throw remoteError('workspace_index_download_size_invalid');
        }
        const response = await this.getGateway().getStream(input.url, input.signal, DEFAULT_UPLOAD_TIMEOUT_MS);
        try {
            if (response.contentLength !== undefined &&
                response.contentLength !== input.expectedSizeBytes) {
                throw remoteError('workspace_index_download_size_mismatch');
            }
            let total = 0;
            const hash = createHash('sha256');
            const meter = new Transform({
                transform(chunk, _encoding, callback) {
                    total += chunk.byteLength;
                    if (total > input.expectedSizeBytes ||
                        total > MAX_WORKSPACE_SEMANTIC_INDEX_ARCHIVE_BYTES) {
                        callback(remoteError('workspace_index_download_size_mismatch'));
                        return;
                    }
                    hash.update(chunk);
                    callback(null, chunk);
                },
            });
            await pipeline(downloadStream(response.body), meter, createWriteStream(input.targetPath, { flags: 'wx', mode: 0o600 }), ...(input.signal ? [{ signal: input.signal }] : []));
            if (total !== input.expectedSizeBytes) {
                throw remoteError('workspace_index_download_size_mismatch');
            }
            return {
                path: input.targetPath,
                sizeBytes: total,
                sha256: hash.digest('hex'),
            };
        }
        catch (error) {
            await rm(input.targetPath, { force: true });
            throw error;
        }
        finally {
            response.dispose();
        }
    }
    async embedQuery(input) {
        const response = await this.postGateway(QUERY_EMBEDDING_PATH, {
            workspace_id: input.workspaceId,
            revision_id: input.revisionId,
            query: input.query,
            embedding_model: input.embeddingModel,
            dimensions: input.dimensions,
            normalization: input.normalization,
        }, input.signal, DEFAULT_REMOTE_TIMEOUT_MS);
        assertSuccess(response, 'workspace_query_embedding_failed');
        const vector = response.vector;
        if (!Array.isArray(vector) ||
            vector.length !== input.dimensions ||
            vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
            throw remoteError('workspace_query_embedding_invalid');
        }
        return vector;
    }
}
/**
 * 完整的登录态交给 LocalMatrixClient：token 仍按每次请求现取（和今天一样），
 * 顺带让封控标记在索引路径上也能被本地前置拦截看到。
 */
function authSourceOf(options) {
    if (options.authContextGetter)
        return { authContextGetter: options.authContextGetter };
    if (options.authContext)
        return { authContext: options.authContext };
    return {};
}
function fileUploadStream(localPath) {
    const source = Readable.toWeb(createReadStream(localPath));
    return new ReadableStream(forwardStreamReader(source.getReader()));
}
function downloadStream(body) {
    return Readable.fromWeb(new NodeReadableStream(forwardStreamReader(body.getReader())));
}
// Node and DOM expose different stream declarations. Forward bytes and cancellation
// through the reader contract rather than asserting one declaration is the other.
function forwardStreamReader(reader) {
    return {
        async pull(controller) {
            try {
                const chunk = await reader.read();
                if (chunk.done) {
                    reader.releaseLock();
                    controller.close();
                }
                else if (chunk.value) {
                    controller.enqueue(chunk.value);
                }
            }
            catch (error) {
                reader.releaseLock();
                controller.error(error);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            }
            finally {
                reader.releaseLock();
            }
        },
    };
}
/**
 * 一次远端调用是不是被封控拒绝。
 *
 * 非 2xx 的网关错误带 `responsePreview`；本地前置拦截抛的是 `DesktopMatrixAuthError`，
 * reason 是 `account_on_hold`（F5 让索引路径也走这条拦截之后才会出现）。
 */
function isAccountOnHoldRejection(error) {
    if (error instanceof DesktopMatrixAuthError)
        return error.reason === 'account_on_hold';
    if (error instanceof DesktopGatewayHttpError) {
        return readAccountHoldFromResponseBody(parseJsonQuietly(error.responsePreview)) !== undefined;
    }
    return false;
}
function parseJsonQuietly(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function assertSuccess(response, fallbackCode) {
    // HTTP 200 的包体也可能是一次封控拒绝：先认它，再看 base_resp。
    if (readAccountHoldFromResponseBody(response) !== undefined) {
        throw remoteError(WORKSPACE_ACCOUNT_ON_HOLD_CODE);
    }
    const baseResp = response.base_resp && typeof response.base_resp === 'object'
        ? response.base_resp
        : undefined;
    let code = typeof response.code === 'number' ? response.code : 0;
    if (typeof baseResp?.status_code === 'number')
        code = baseResp.status_code;
    if (code !== 0) {
        const serverCode = readOptionalString(response, 'error_code') ??
            readOptionalString(response, 'code_name') ??
            fallbackCode;
        throw remoteError(serverCode);
    }
}
function readRequiredString(response, key) {
    const value = readOptionalString(response, key);
    if (!value)
        throw remoteError(`workspace_response_missing_${key}`);
    return value;
}
function readOptionalString(response, key) {
    const value = response[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function readRequiredPositiveInteger(response, key) {
    const value = response[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw remoteError(`workspace_response_invalid_${key}`);
    }
    return value;
}
function remoteError(code) {
    return Object.assign(new Error(code), { code });
}
//# sourceMappingURL=remote-client.js.map