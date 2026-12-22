import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, QQBot, } from '@tencent-connect/qqbot-nodejs';
import { isVoiceAttachment } from '@tencent-connect/qqbot-nodejs/protocol';
import { isPathInside } from '@mavis/shared/local-runtime-paths';
import { formatQQMessageText, readQQQuote } from './qq-quote.js';
const C2C_AND_GROUP_INTENT = 1 << 25;
const BUTTON_INTENT = 1 << 26;
export function createQQPeer(credentials) {
    const bot = new QQBot({ ...credentials, intents: C2C_AND_GROUP_INTENT | BUTTON_INTENT });
    return {
        start: () => bot.start(),
        stop: () => bot.stop(),
        status: () => {
            switch (bot.connectionState) {
                case 'connected':
                    return { status: 'connected' };
                case 'connecting':
                case 'resuming':
                    return { status: 'connecting' };
                case 'disconnected':
                    return { status: 'error', errorCategory: 'unknown' };
                case 'idle':
                    return { status: 'idle' };
            }
        },
        onMessage: (handler) => bot.on('message', async (_, message) => {
            if (message.kind !== 'c2c' ||
                message.author.isBot ||
                !message.author.id ||
                message.replyTarget.targetId !== message.author.id ||
                !message.messageId)
                return;
            const voice = message.attachments?.find(isQQVoiceMessage);
            const attachments = message.attachments?.filter((attachment) => !isQQVoiceMessage(attachment));
            const transcript = typeof voice?.asr_refer_text === 'string' ? voice.asr_refer_text.trim() : '';
            const quote = readQQQuote(message);
            await handler({
                ownerOpenId: message.author.id,
                text: formatQQMessageText(message.content),
                messageId: message.messageId,
                messageIndex: message.msgIdx,
                ...(quote ? { quote } : {}),
                ...(attachments?.length ? { attachments } : {}),
                ...(voice ? { voiceTranscript: transcript } : {}),
            });
        }),
        onButton: (handler) => bot.on('interaction', async (ctx, event) => {
            if (event.type !== 11 || event.scene !== 'c2c' || !event.user_openid)
                return;
            await handler({
                ownerOpenId: event.user_openid,
                interactionId: event.id,
                eventId: ctx.eventId,
                action: event.data?.resolved?.button_data ?? '',
            });
        }),
        send: async (target, text, keyboard) => {
            if (!target.msgId && !target.eventId)
                throw new Error('QQ needs an incoming message or button event to reply.');
            if (keyboard) {
                try {
                    return (await bot.sendMarkdown(target, text, { keyboard })).id;
                }
                catch (error) {
                    // A bot without keyboard permission may still send the text version.
                    // Do not resend if we cannot tell whether QQ received the first request.
                    if (!isKeyboardRejected(error))
                        throw error;
                }
            }
            return (await bot.sendText(target, text)).id;
        },
        sendAttachment: async (target, { path, kind }, workspaceDir) => {
            if (!target.msgId && !target.eventId)
                throw new Error('QQ needs an incoming message or button event to reply.');
            const localPath = path.startsWith('file:') ? fileURLToPath(path) : path;
            if (!isAbsolute(workspaceDir) ||
                !isAbsolute(localPath) ||
                !isPathInside(workspaceDir, localPath)) {
                throw new Error('QQ can only send files from the reply workspace.');
            }
            const verifiedPath = await realpath(localPath);
            if (!isPathInside(await realpath(workspaceDir), verifiedPath) ||
                !(await stat(verifiedPath)).isFile()) {
                throw new Error('QQ can only send files from the reply workspace.');
            }
            const { message } = await uploadQQAttachment(bot, target, {
                kind, localPath: verifiedPath, fileName: basename(localPath),
            });
            if (!message?.id)
                throw new Error('QQ did not confirm file delivery.');
            return message.id;
        },
        sendProactive: async (targetId, text) => (await bot.sendText({ scope: 'c2c', targetId }, text)).id,
        sendProactiveAttachment: async (targetId, { path, kind, name }) => {
            // The notify tool already fenced this path to the session workspace, so
            // only the file itself is verified here.
            const localPath = path.startsWith('file:') ? fileURLToPath(path) : path;
            const verifiedPath = await realpath(localPath);
            if (!(await stat(verifiedPath)).isFile()) {
                throw new Error('QQ can only send a regular file.');
            }
            const { message } = await uploadQQAttachment(bot, { scope: 'c2c', targetId }, {
                kind,
                localPath: verifiedPath,
                fileName: name?.trim() || basename(localPath),
            });
            if (!message?.id)
                throw new Error('QQ did not confirm file delivery.');
            return message.id;
        },
        acknowledge: async (id, success) => {
            await bot.acknowledgeInteraction(id, success ? 0 : 4);
        },
    };
}
function isQQVoiceMessage(attachment) {
    if (typeof attachment.asr_refer_text === 'string' || attachment.voice_wav_url)
        return true;
    const type = typeof attachment.content_type === 'string' ? attachment.content_type : '';
    return isVoiceAttachment({ filename: attachment.filename }) || /^(?:voice|audio\/(?:amr|silk|x-silk))$/iu.test(type);
}
function uploadQQAttachment(bot, target, { kind, localPath, fileName }) {
    const source = { localPath };
    switch (kind) {
        case 'image':
            return bot.sendImage(target, source);
        case 'video':
            return bot.sendVideo(target, source);
        case 'audio':
            return bot.sendVoice(target, source);
        case 'file':
            return bot.sendFile(target, source, { fileName });
    }
}
function isKeyboardRejected(error) {
    return error instanceof ApiError && (error.httpStatus === 400 || error.httpStatus === 403);
}
//# sourceMappingURL=qq-peer.js.map