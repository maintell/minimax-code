// Scaffolded by @mavis/thrift-gen — this file is yours after generation; edit freely.
// Regeneration never overwrites an existing controller file.
import {} from '@mavis/thrift-gen/generated/desktop-service/types';
import { AppError } from '../errors.js';
import { ShareControllerBase } from '../generated/share-controller-base.gen.js';
import { WorkShareError, } from '../../service/work-share/index.js';
/** DesktopService share domain: validation, delegation and error mapping only. */
export class ShareController extends ShareControllerBase {
    share;
    constructor(share) {
        super();
        this.share = share;
    }
    async packShareWork(ctx, req) {
        void ctx;
        const result = await mapWorkShareError(() => this.share.packShareWork(req));
        return {
            kind: result.shareKind,
            ...(result.name ? { name: result.name } : {}),
            ...(result.pack
                ? {
                    packId: result.pack.packId,
                    summaryJson: result.pack.summaryJson,
                    archiveSha256: result.pack.archiveSha256,
                    contentDigest: result.pack.contentDigest,
                    sizeBytes: result.pack.sizeBytes,
                }
                : {}),
            secretHits: [...result.secretHits],
            diagnostics: [...result.diagnostics],
        };
    }
    async publishShareWork(ctx, req) {
        void ctx;
        return mapWorkShareError(() => this.share.publishShareWork({
            packId: req.packId,
            requestId: req.requestId,
            ...(req.examples ? { examples: req.examples } : {}),
        }));
    }
    async prepareSharedInstall(ctx, req) {
        void ctx;
        const result = await mapWorkShareError(() => this.share.prepareSharedInstall({ code: req.code, versionId: req.versionId }));
        return {
            stagedId: result.stagedId,
            kind: result.shareKind,
            name: result.name,
            consent: result.consent,
            conflict: result.conflict,
        };
    }
    async commitSharedInstall(ctx, req) {
        void ctx;
        const result = await mapWorkShareError(() => this.share.commitSharedInstall({ stagedId: req.stagedId, overwrite: req.overwrite === true }));
        return {
            kind: result.shareKind,
            name: result.name,
            localKey: result.localKey,
        };
    }
    async discardSharedInstall(ctx, req) {
        void ctx;
        await mapWorkShareError(() => this.share.discardSharedInstall(req.stagedId));
        return {};
    }
    async listShareInstallations(ctx, req) {
        void ctx;
        void req;
        return mapWorkShareError(() => this.share.listShareInstallations());
    }
}
const STATUS_BY_CODE = {
    WORK_SHARE_AUTH_REQUIRED: 401,
    WORK_SHARE_CLOUD_UNAVAILABLE: 502,
    WORK_SHARE_REVOKED: 410,
    WORK_SHARE_TAKEN_DOWN: 410,
    WORK_SHARE_UNAVAILABLE: 410,
    WORK_SHARE_NOT_FOUND: 404,
    WORK_SHARE_QUOTA_EXCEEDED: 429,
    WORK_SHARE_PACK_EXPIRED: 422,
    WORK_SHARE_PACK_STORE_FAILED: 500,
    WORK_SHARE_STAGED_EXPIRED: 422,
    WORK_SHARE_PACKAGE_INVALID: 422,
    WORK_SHARE_CONFLICT: 409,
    WORK_SHARE_INVALID_REQUEST: 400,
};
async function mapWorkShareError(operation) {
    try {
        return await operation();
    }
    catch (error) {
        if (error instanceof WorkShareError) {
            throw new AppError(STATUS_BY_CODE[error.code], error.code, error.message);
        }
        throw error;
    }
}
//# sourceMappingURL=share.controller.js.map