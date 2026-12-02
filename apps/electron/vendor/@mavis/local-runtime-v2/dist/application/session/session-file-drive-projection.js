import { deriveMediaKind, inferAssetMimeType } from '@mavis/shared';
import { getCloudDriveNodeId, isCommitIdTransportId } from '@mavis/shared/asset-markup';
import { DriveNodeSource, DriveNodeType } from '@mavis/thrift-gen/generated/desktop-service/types';
export function toDriveNode(sessionId, file) {
    const metadata = parseAssetMetadata(file.dataJson);
    const driveNodeId = getCloudDriveNodeId({
        path: file.path,
        ...(metadata.driveNodeId ? { driveNodeId: metadata.driveNodeId } : {}),
        ...(metadata.artifactId ? { artifactId: metadata.artifactId } : {}),
    });
    const name = file.name?.trim() || fileBasename(file.path);
    const assetType = file.assetType ?? undefined;
    return {
        nodeId: driveNodeId ?? (isCommitIdTransportId(file.path) ? file.path.slice(10) : ''),
        nodeType: DriveNodeType.File,
        parentId: '',
        name,
        fileExt: fileExtension(file.name || '') || fileExtension(file.path),
        category: deriveCategory({ path: file.path, name, type: assetType }),
        mimeType: inferAssetMimeType({ path: file.path, name, type: assetType }) ?? '',
        cdnUrl: '',
        source: DriveNodeSource.AgentDeliverable,
        sessionId,
        createdAt: file.messageCreatedAtMs,
        updatedAt: file.messageCreatedAtMs,
        path: file.path,
    };
}
function deriveCategory(input) {
    const type = input.type?.trim().toLowerCase() ?? '';
    if (type === 'website')
        return 'website';
    const kind = deriveMediaKind(input);
    if (kind === 'image')
        return 'images';
    if (kind === 'video')
        return 'videos';
    if (kind === 'audio')
        return 'audio';
    const extension = fileExtension(input.name) || fileExtension(input.path);
    if (matchesFileCategory(PRESENTATION_TYPES, extension, type))
        return 'ppt';
    if (matchesFileCategory(SPREADSHEET_TYPES, extension, type))
        return 'excel';
    if (matchesFileCategory(DOCUMENT_TYPES, extension, type))
        return 'documents';
    return '';
}
function parseAssetMetadata(raw) {
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return {};
        const record = value;
        const driveNodeId = readMetadataString(record, [
            'driveNodeId',
            'drive_node_id',
            'nodeId',
            'node_id',
        ]);
        const artifactId = readMetadataString(record, ['artifactId', 'artifact_id']);
        return {
            ...(driveNodeId ? { driveNodeId } : {}),
            ...(artifactId ? { artifactId } : {}),
        };
    }
    catch {
        return {};
    }
}
function readMetadataString(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (value !== undefined && value !== null) {
            return typeof value === 'string' ? value : undefined;
        }
    }
    return undefined;
}
function fileBasename(filePath) {
    const normalized = filePath.replace(/\\/gu, '/');
    return normalized.slice(normalized.lastIndexOf('/') + 1);
}
function fileExtension(nameOrPath) {
    const base = fileBasename(nameOrPath.split('#')[0]?.split('?')[0] ?? nameOrPath);
    const dot = base.lastIndexOf('.');
    return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}
const PRESENTATION_TYPES = new Set(['ppt', 'pptx', 'key']);
const SPREADSHEET_TYPES = new Set(['xls', 'xlsx', 'csv', 'tsv']);
const DOCUMENT_TYPES = new Set(['doc', 'docx', 'pdf', 'txt', 'md', 'markdown', 'html', 'htm']);
function matchesFileCategory(values, extension, type) {
    return values.has(extension) || values.has(type);
}
//# sourceMappingURL=session-file-drive-projection.js.map