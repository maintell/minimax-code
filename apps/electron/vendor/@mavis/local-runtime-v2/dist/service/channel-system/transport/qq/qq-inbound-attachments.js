import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { imLogger } from '@mavis/shared/local-runtime-logging/im-logger';
import { readRemoteAssetSource } from '../../../../infra/file/assets-remote-source.js';
const MAX_ATTACHMENTS = 9;
const QQ_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;
export const QQ_ATTACHMENT_LIMIT_MB = 20;
const MAX_ATTACHMENT_BYTES = QQ_ATTACHMENT_LIMIT_MB * 1024 * 1024;
export function isQQImageAttachment(ref) {
    return typeof ref.content_type === 'string' && /^image(?:\/|$)/iu.test(ref.content_type);
}
function attachmentDescriptor(ref) {
    const declaredType = typeof ref.content_type === 'string' ? ref.content_type.toLowerCase() : '';
    const name = typeof ref.filename === 'string' ? ref.filename : '';
    const fileName = basename(name.replace(/\\/gu, '/'))
        .replace(/[\u0000-\u001f\\?%*:|"<>]/gu, '_')
        .trim()
        .slice(0, 120);
    const type = isQQImageAttachment(ref) ? 'image' : 'file';
    return {
        type,
        fileName: fileName || 'attachment',
        mimeType: declaredType.includes('/') ? declaredType : 'application/octet-stream',
    };
}
export async function downloadQQAttachments(dataDir, refs) {
    if (refs.length === 0)
        return { attachments: [], skippedCount: 0 };
    const dir = join(dataDir, 'tmp', 'im-attachments', 'qq');
    const signal = AbortSignal.timeout(QQ_ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
    const attachments = [];
    for (const ref of refs.slice(0, MAX_ATTACHMENTS)) {
        attachments.push(await downloadAttachment(dir, ref, signal));
    }
    return { attachments, skippedCount: refs.length - attachments.length };
}
async function downloadAttachment(dir, ref, signal) {
    const attachment = attachmentDescriptor(ref);
    try {
        if ((ref.size ?? 0) > MAX_ATTACHMENT_BYTES)
            throw new Error('asset_too_large');
        const url = ref.url.startsWith('//') ? `https:${ref.url}` : ref.url;
        const { buffer, mimeType } = await readRemoteAssetSource({
            url, maxBytes: MAX_ATTACHMENT_BYTES, signal,
        });
        if (!buffer.length)
            throw new Error('asset_remote_unreadable');
        const extension = extname(attachment.fileName);
        const filePath = join(dir, randomUUID() + (/^\.[a-z\d]{1,12}$/iu.test(extension) ? extension : ''));
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(filePath, buffer, { mode: 0o600, flag: 'wx' });
        return {
            ...attachment,
            filePath,
            mimeType: attachment.mimeType === 'application/octet-stream' && mimeType
                ? mimeType
                : attachment.mimeType,
        };
    }
    catch (error) {
        const reason = attachmentFailureReason(error);
        imLogger.warn({ platform: 'qq', attachmentType: attachment.type, reason }, 'QQ inbound attachment download failed');
        return { ...attachment, filePath: '', error: reason };
    }
}
function attachmentFailureReason(error) {
    const reason = error instanceof Error ? error.message : '';
    return reason === 'asset_too_large' || reason === 'asset_remote_url_invalid'
        ? reason
        : 'download_failed';
}
//# sourceMappingURL=qq-inbound-attachments.js.map