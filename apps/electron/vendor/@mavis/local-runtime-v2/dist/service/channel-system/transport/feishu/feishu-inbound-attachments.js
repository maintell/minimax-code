import { parseLocalChannelSlashCommand } from '../../ingress/channel-inbound-utils.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
const ELECTRON_NET_FETCH_BYTESTRING_CODE = 'ELECTRON_NET_FETCH_BYTESTRING';
export async function resolveInboundAttachments(envelope, downloader) {
    const refs = envelope.attachmentRefs ?? [];
    if (refs.length === 0 || !downloader)
        return [];
    const messageId = envelope.messageId ?? envelope.eventId ?? '';
    if (!messageId)
        return [];
    const sessionId = envelope.ctx.chatId || envelope.ctx.senderId || 'unknown';
    const settled = await Promise.allSettled(refs.map((ref) => downloader({ messageId, ref, sessionId })));
    const out = [];
    for (let i = 0; i < settled.length; i += 1) {
        out.push(settleDownloadedAttachment(settled[i], refs[i]));
    }
    return out;
}
/**
 * One settled download → attachment. A failed download degrades to a
 * text-only marker (error: 'download_failed'), except the Electron
 * net.fetch ByteString bug which must surface so the caller can retry
 * through the fallback transport.
 */
function settleDownloadedAttachment(result, ref) {
    if (result.status === 'fulfilled')
        return result.value;
    if (isElectronNetFetchByteStringError(result.reason))
        throw result.reason;
    return {
        type: ref.type === 'image' ? 'image' : 'file',
        filePath: '',
        fileName: ref.name ?? ref.key ?? 'attachment',
        mimeType: ref.mimeType ?? 'application/octet-stream',
        error: 'download_failed',
    };
}
export function isElectronNetFetchByteStringError(error) {
    return (!!error &&
        typeof error === 'object' &&
        error.code === ELECTRON_NET_FETCH_BYTESTRING_CODE);
}
/**
 * Pairs a Feishu file message with the caption sent right after it.
 *
 * Sharing a file into Feishu with a comment (for example a WeChat file
 * forwarded through the system share sheet) produces two Feishu messages: the
 * file, then the comment as a separate text message. Both are handled
 * concurrently and only the file waits for its download, so the caption used
 * to reach the runner first: it started a Turn on its own and the file was
 * queued behind it as a second message the agent answered again.
 *
 * A file-only message (one file ref, empty body) now waits briefly, before the
 * access preflight and before any Feishu side effect, for a text message from
 * the same sender in the same chat and thread. A caption that arrives in time
 * is folded into the file message — one preflight, one ack, one placeholder,
 * one dispatch — and its own event ends there. Images, voice, video and
 * rich-text posts never wait: the pairing only matters for a shared file, and
 * holding them would only delay the ack the user expects at once. Text that
 * finds no waiting file is never held. Slash commands are never a caption.
 */
const FEISHU_MEDIA_CAPTION_WINDOW_MS = 2_000;
export function createFeishuMediaCaptionPairing(windowMs = FEISHU_MEDIA_CAPTION_WINDOW_MS) {
    const waiting = new Map();
    return {
        absorbCaption(envelope) {
            if (!isCaptionCandidate(envelope))
                return false;
            const slot = waiting.get(pairingKey(envelope));
            if (!slot || slot.caption)
                return false;
            slot.caption = envelope;
            logger.info({
                chatId: envelope.ctx.chatId,
                mediaMessageId: slot.messageId ?? null,
                captionMessageId: envelope.messageId ?? null,
            }, 'Feishu caption merged into the file message it follows');
            slot.release();
            return true;
        },
        async awaitCaption(envelope) {
            if (windowMs <= 0 || !isFileOnly(envelope))
                return envelope;
            const key = pairingKey(envelope);
            // The newest file message takes the caption; an older one waiting in
            // the same conversation goes ahead on its own.
            waiting.get(key)?.release();
            const slot = await new Promise((resolve) => {
                const entry = {
                    messageId: envelope.messageId,
                    release: () => {
                        clearTimeout(timer);
                        if (waiting.get(key) === entry)
                            waiting.delete(key);
                        resolve(entry);
                    },
                };
                const timer = setTimeout(entry.release, windowMs);
                waiting.set(key, entry);
            });
            return slot.caption ? mergeCaption(envelope, slot.caption) : envelope;
        },
    };
}
/** A Feishu `file` message: exactly one file ref and no body of its own. */
function isFileOnly(envelope) {
    const refs = envelope.attachmentRefs ?? [];
    return refs.length === 1 && refs[0]?.type === 'file' && !envelope.text.trim();
}
/**
 * Text that may caption a waiting file. A slash command is decided by the one
 * channel rule (`parseLocalChannelSlashCommand`), so text that only starts
 * with `/`, such as a path, still joins the file it describes.
 */
function isCaptionCandidate(envelope) {
    const text = envelope.text.trim();
    return ((envelope.attachmentRefs?.length ?? 0) === 0 &&
        text !== '' &&
        parseLocalChannelSlashCommand(text) === undefined);
}
function pairingKey(envelope) {
    const { clientName, chatId, threadId, senderId } = envelope.ctx;
    return JSON.stringify([clientName, chatId, threadId?.trim() || '', senderId]);
}
/**
 * The file message stays the anchor (its event id, ack, placeholder and
 * download); the caption contributes the body, and its mention counts for
 * group admission since the file itself cannot carry one.
 */
function mergeCaption(media, caption) {
    const quotedMessage = media.quotedMessage ?? caption.quotedMessage;
    return {
        ...media,
        text: caption.text,
        ctx: {
            ...media.ctx,
            ...(media.ctx.hasMention || caption.ctx.hasMention ? { hasMention: true } : {}),
        },
        ...(quotedMessage ? { quotedMessage } : {}),
    };
}
//# sourceMappingURL=feishu-inbound-attachments.js.map