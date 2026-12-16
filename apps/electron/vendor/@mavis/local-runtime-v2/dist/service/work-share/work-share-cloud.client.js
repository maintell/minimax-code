import { validatePrivateUploadInstruction } from '../content-safety/index.js';
import { PluginSystemCloudTransportError, } from '../plugin-system/index.js';
import { WorkShareError } from './errors.js';
const API = '/minimax-cloud/api/v1';
/** `UploadPurpose.WORK_SHARE_PACKAGE`. */
const WORK_SHARE_PACKAGE_PURPOSE = 9;
const WORK_SHARE_PACKAGE_OBJECT_PURPOSE = 'WORK_SHARE_PACKAGE';
const ZIP_MIME = 'application/zip';
/** Server-side moderation runs synchronously; publishing may take up to 90 seconds. */
const CREATE_TIMEOUT_MS = 90_000;
const UPLOAD_TIMEOUT_MS = 120_000;
/** Same as Plugin detail: the catalog only labels Apps, so give up quickly when Cloud is slow. */
const CONNECTOR_CATALOG_TIMEOUT_MS = 5_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CONTENT_DIGEST_PATTERN = /^sha256-tree-v1:[0-9a-f]{64}$/u;
/** archon_biz Work Share routes over the Plugin System's signed Cloud transport. */
export class WorkShareCloudClient {
    transport;
    fetchImpl;
    constructor(transport, fetchImpl) {
        this.transport = transport;
        this.fetchImpl = fetchImpl;
    }
    /** Uploads a package as a private, non-overwritable `WORK_SHARE_PACKAGE` object. */
    async uploadPackage(archive, fileName) {
        const prepared = await this.call(() => this.transport.request({
            method: 'POST',
            path: `${API}/uploads/prepare`,
            body: {
                purpose: WORK_SHARE_PACKAGE_PURPOSE,
                file_name: fileName,
                mime_type: ZIP_MIME,
                size_bytes: archive.length,
            },
            auth: 'required',
        }));
        let instruction;
        try {
            instruction = validatePrivateUploadInstruction(prepared, {
                mime: ZIP_MIME,
                size: archive.length,
                purpose: WORK_SHARE_PACKAGE_OBJECT_PURPOSE,
            });
        }
        catch (error) {
            throw new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', 'Upload instruction is invalid', {
                cause: error,
            });
        }
        const form = new FormData();
        for (const [key, value] of Object.entries(instruction.fields))
            form.append(key, value);
        form.append('file', new Blob([new Uint8Array(archive)], { type: ZIP_MIME }), fileName);
        let uploaded;
        try {
            uploaded = await this.fetchImpl(instruction.url, {
                method: 'POST',
                body: form,
                credentials: 'omit',
                redirect: 'error',
                signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
            });
        }
        catch (error) {
            throw new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', 'Package upload failed', {
                cause: error,
            });
        }
        if (uploaded.status !== 204) {
            throw new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', `Package upload failed with HTTP ${uploaded.status}`);
        }
        return instruction.key;
    }
    async createWorkShare(request) {
        const payload = await this.call(() => this.transport.request({
            method: 'POST',
            path: `${API}/work-shares`,
            body: {
                request_id: request.requestId,
                kind: request.kind,
                name: request.name,
                object_key: request.objectKey,
                archive_sha256: request.archiveSha256,
                content_digest: request.contentDigest,
                summary_json: request.summaryJson,
            },
            auth: 'required',
            timeoutMs: CREATE_TIMEOUT_MS,
        }));
        const record = requireRecord(payload);
        const result = readNumber(record, 'result');
        if (result === undefined)
            throw invalidResponse('create response has no result');
        const item = readRecord(record, 'item');
        const hits = readArray(record, 'secret_hits', 'secretHits');
        return {
            result: result,
            ...(item ? { item: readOwnedItem(item) } : {}),
            ...(hits ? { secretHits: hits.map(readSecretHit) } : {}),
        };
    }
    /** Signs a download for exactly `versionId`; Cloud refuses non-active works. */
    async authorizeDownload(code, versionId) {
        const payload = await this.call(() => this.transport.request({
            method: 'POST',
            path: `${API}/work-shares/${encodeURIComponent(code)}/download`,
            body: { version_id: versionId },
            auth: 'required',
        }));
        const download = readRecord(requireRecord(payload), 'download');
        if (!download)
            throw new WorkShareError('WORK_SHARE_UNAVAILABLE', 'Shared work is unavailable');
        return readDownloadGrant(download, versionId);
    }
    async downloadPackage(url, targetPath) {
        await this.call(() => this.transport.downloadToFile(url, targetPath));
    }
    /** Public detail; used for the sharer's profile id when recording provenance. */
    async getPublicWorkShare(code) {
        const payload = await this.call(() => this.transport.request({
            method: 'GET',
            path: `${API}/public/work-shares/${encodeURIComponent(code)}`,
            auth: 'optional',
        }));
        const work = readRecord(requireRecord(payload), 'work');
        if (!work)
            throw new WorkShareError('WORK_SHARE_NOT_FOUND', 'Shared work was not found');
        return readView(work);
    }
    async recordInstall(code, versionId) {
        await this.call(() => this.transport.request({
            method: 'POST',
            path: `${API}/work-shares/${encodeURIComponent(code)}/installs`,
            body: { version_id: versionId },
            auth: 'required',
        }));
    }
    /** Connector catalog entries, used only to label the Apps a shared Plugin declares. */
    async listConnectorCatalog() {
        const payload = await this.call(() => this.transport.request({
            method: 'GET',
            path: `${API}/connectors`,
            auth: 'required',
            timeoutMs: CONNECTOR_CATALOG_TIMEOUT_MS,
        }));
        const connectors = readArray(requireRecord(payload), 'connectors') ?? [];
        return connectors.flatMap((value) => {
            if (!value || typeof value !== 'object')
                return [];
            const record = value;
            const provider = readString(record, 'provider');
            if (!provider)
                return [];
            const displayName = readString(record, 'display_name', 'displayName')?.trim();
            const description = readString(record, 'description')?.trim();
            const logoUrl = readString(record, 'logo_url', 'logoUrl')?.trim();
            return [
                {
                    provider,
                    ...(displayName ? { displayName } : {}),
                    ...(description ? { description } : {}),
                    ...(logoUrl ? { logoUrl } : {}),
                },
            ];
        });
    }
    async call(operation) {
        try {
            return await operation();
        }
        catch (error) {
            throw mapTransportError(error);
        }
    }
}
/**
 * archon `status_code` values carried by `base_resp` (`status_code/matrix_archon.go`,
 * product MATRIX, subsystem ARCHON, module COMMON, NON_FATAL).
 */
const ARCHON_INVALID_PARAMS = 1_406_010_011;
const ARCHON_MISSING_USER_HEADER = 1_406_010_041;
const ARCHON_OWNERSHIP_DENIED = 1_406_010_061;
/** archon_biz's own request validation (`constdef.StatusInvalidParams`). */
const BIZ_INVALID_PARAMS = 400;
/**
 * Work Share business outcomes arrive in typed HTTP 200 bodies (`work` / `download`
 * empty, `result` enum) and are mapped by the callers above. A transport failure or
 * non-zero `base_resp` only ever means auth, invalid parameters or an unavailable Cloud.
 */
function mapTransportError(error) {
    if (!(error instanceof PluginSystemCloudTransportError))
        return error;
    const businessCode = error.business?.statusCode;
    if (error.code === 'AUTH_REQUIRED' ||
        error.status === 401 ||
        error.status === 403 ||
        businessCode === ARCHON_MISSING_USER_HEADER ||
        businessCode === ARCHON_OWNERSHIP_DENIED) {
        return new WorkShareError('WORK_SHARE_AUTH_REQUIRED', 'Login is required', { cause: error });
    }
    if (businessCode === ARCHON_INVALID_PARAMS || businessCode === BIZ_INVALID_PARAMS) {
        return new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Work Share request is invalid', {
            cause: error,
        });
    }
    if (error.status === 429) {
        return new WorkShareError('WORK_SHARE_QUOTA_EXCEEDED', 'Too many share requests', {
            cause: error,
        });
    }
    return new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', 'Work Share Cloud is unavailable', {
        cause: error,
    });
}
function readDownloadGrant(download, versionId) {
    const grant = {
        versionId: readString(download, 'version_id', 'versionId') ?? '',
        downloadUrl: readString(download, 'download_url', 'downloadUrl') ?? '',
        archiveSha256: readString(download, 'archive_sha256', 'archiveSha256') ?? '',
        contentDigest: readString(download, 'content_digest', 'contentDigest') ?? '',
        sizeBytes: readNumber(download, 'size_bytes', 'sizeBytes') ?? -1,
        kind: (readNumber(download, 'kind') ?? 0),
    };
    if (!isValidGrant(grant, versionId))
        throw invalidResponse('download grant is invalid');
    return grant;
}
function isValidGrant(grant, versionId) {
    return (grant.versionId === versionId &&
        grant.downloadUrl.length > 0 &&
        SHA256_PATTERN.test(grant.archiveSha256) &&
        CONTENT_DIGEST_PATTERN.test(grant.contentDigest) &&
        grant.sizeBytes >= 0);
}
function readOwnedItem(record) {
    const work = readRecord(record, 'work');
    if (!work)
        throw invalidResponse('owned item has no work');
    const stats = readRecord(record, 'stats') ?? {};
    const shareText = readString(record, 'share_text', 'shareText');
    return {
        work: readView(work),
        stats: {
            viewCount: readNumber(stats, 'view_count', 'viewCount') ?? 0,
            installCount: readNumber(stats, 'install_count', 'installCount') ?? 0,
        },
        ...(shareText !== undefined ? { shareText } : {}),
    };
}
function readView(record) {
    const code = readString(record, 'code');
    if (!code)
        throw invalidResponse('work has no code');
    const author = readRecord(record, 'author');
    const optional = {
        name: readString(record, 'name'),
        displayName: readString(record, 'display_name', 'displayName'),
        description: readString(record, 'description'),
        versionId: readString(record, 'version_id', 'versionId'),
        manifestVersion: readString(record, 'manifest_version', 'manifestVersion'),
        iconUrl: readString(record, 'icon_url', 'iconUrl'),
        summaryJson: readString(record, 'summary_json', 'summaryJson'),
        updatedAtMs: readNumber(record, 'updated_at_ms', 'updatedAtMs'),
        viewCount: readNumber(record, 'view_count', 'viewCount'),
        sizeBytes: readNumber(record, 'size_bytes', 'sizeBytes'),
        publishedAtMs: readNumber(record, 'published_at_ms', 'publishedAtMs'),
        shareUrl: readString(record, 'share_url', 'shareUrl'),
        isMine: readBoolean(record, 'is_mine', 'isMine'),
    };
    return {
        code,
        kind: (readNumber(record, 'kind') ?? 0),
        status: (readNumber(record, 'status') ?? 0),
        ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
        ...(author ? { author: readAuthor(author) } : {}),
    };
}
function readAuthor(record) {
    const name = readString(record, 'name');
    const avatarUrl = readString(record, 'avatar_url', 'avatarUrl');
    return {
        profileId: readString(record, 'profile_id', 'profileId') ?? '',
        ...(name !== undefined ? { name } : {}),
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    };
}
function readSecretHit(value) {
    const record = requireRecord(value);
    return {
        path: readString(record, 'path') ?? '',
        line: readNumber(record, 'line') ?? 0,
        ruleId: readString(record, 'rule_id', 'ruleId') ?? '',
        maskedValue: readString(record, 'masked_value', 'maskedValue') ?? '',
    };
}
function requireRecord(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw invalidResponse('response is not an object');
    }
    return value;
}
function readRecord(record, snake, camel = snake) {
    const value = record[snake] ?? record[camel];
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function readArray(record, snake, camel = snake) {
    const value = record[snake] ?? record[camel];
    return Array.isArray(value) ? value : undefined;
}
function readString(record, snake, camel = snake) {
    const value = record[snake] ?? record[camel];
    return typeof value === 'string' ? value : undefined;
}
/** i64 fields may arrive as JSON numbers or decimal strings. */
function readNumber(record, snake, camel = snake) {
    const value = record[snake] ?? record[camel];
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && /^-?\d+$/u.test(value))
        return Number(value);
    return undefined;
}
function readBoolean(record, snake, camel = snake) {
    const value = record[snake] ?? record[camel];
    return typeof value === 'boolean' ? value : undefined;
}
function invalidResponse(detail) {
    return new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', `Work Share Cloud response is invalid: ${detail}`);
}
//# sourceMappingURL=work-share-cloud.client.js.map