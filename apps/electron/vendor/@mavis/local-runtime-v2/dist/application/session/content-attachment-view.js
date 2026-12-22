import { isInlineDisplayDataUrl } from '../../service/session-system/index.js';
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function asRecord(value) {
    return isRecord(value) ? value : {};
}
function firstDefined(values) {
    for (const value of values) {
        if (value !== undefined && value !== null)
            return value;
    }
    return undefined;
}
function maybeString(value) {
    return typeof value === 'string' ? value : undefined;
}
function maybeNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function displayUrl(value) {
    const url = maybeString(value);
    return isInlineDisplayDataUrl(url) ? undefined : url;
}
export function toAttachmentView(value) {
    const attachment = asRecord(value);
    const meta = asRecord(attachment.meta);
    const local = asRecord(attachment.local);
    const cloud = asRecord(attachment.cloud);
    const filePath = firstDefined([
        attachment.filePath,
        attachment.file_path,
        local.filePath,
        local.file_path,
    ]);
    const dataUrl = firstDefined([
        attachment.dataUrl,
        attachment.data_url,
        local.dataUrl,
        local.data_url,
    ]);
    const assetId = firstDefined([
        attachment.assetId,
        attachment.asset_id,
        local.assetId,
        local.asset_id,
    ]);
    const desktopPath = firstDefined([
        attachment.desktopPath,
        attachment.desktop_path,
        local.desktopPath,
        local.desktop_path,
    ]);
    const fileName = firstDefined([
        attachment.fileName,
        attachment.file_name,
        meta.fileName,
        meta.file_name,
    ]);
    const mimeType = firstDefined([
        attachment.mimeType,
        attachment.mime_type,
        meta.mimeType,
        meta.mime_type,
    ]);
    return {
        meta: {
            attachmentType: maybeString(firstDefined([attachment.type, meta.attachmentType, meta.attachment_type])),
            fileName: maybeString(fileName),
            mimeType: maybeString(mimeType),
            sizeBytes: maybeNumber(firstDefined([meta.sizeBytes, meta.size_bytes])),
        },
        local: {
            assetId: maybeString(assetId),
            filePath: maybeString(filePath),
            desktopPath: maybeString(desktopPath),
            dataUrl: displayUrl(dataUrl),
            driveNodeId: maybeString(firstDefined([local.driveNodeId, local.drive_node_id])),
            drivePath: maybeString(firstDefined([local.drivePath, local.drive_path])),
        },
        cloud: {
            uploadId: maybeString(firstDefined([cloud.uploadId, cloud.upload_id])),
            driveNodeId: maybeString(firstDefined([cloud.driveNodeId, cloud.drive_node_id])),
            url: maybeString(cloud.url),
            dataUrl: displayUrl(firstDefined([cloud.dataUrl, cloud.data_url])),
        },
        previewUrl: displayUrl(firstDefined([attachment.previewUrl, attachment.preview_url])),
        status: maybeString(attachment.status),
    };
}
//# sourceMappingURL=content-attachment-view.js.map