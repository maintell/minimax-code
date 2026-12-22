import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { sameArtifactPath } from '@mavis/shared/asset-markup';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { prepareChannelOutboundMessage } from '../../delivery/outbound-message.js';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
import { parseLocalChannelSlashCommand } from '../../ingress/channel-inbound-utils.js';
import { NOTIFY_CONTENT_TIMEOUT_MS, NOTIFY_MEDIA_TIMEOUT_MS, withNotifyTimeout, } from '../../notify/notify-failure.js';
import { assembleWeChatNotify } from '../../notify/notify-format.js';
import { ImNotifyPartialContentError, } from '../../notify/notify-sender.js';
import { QQ_ATTACHMENT_LIMIT_MB, downloadQQAttachments, } from './qq-inbound-attachments.js';
import { isQQPermissionCommand, makeQQPermission, parseQQPermission } from './qq-permission.js';
import { QQQuestionnaire } from './qq-questionnaire.js';
import { formatQQQuoteContext, qqImages, resolveQQQuote } from './qq-quote.js';
const QQ_INTERACTION_SOURCE = 'qq-interaction:';
const RECENT_QQ_MESSAGES = 100;
function attachmentNotice(counts) {
    const notices = [];
    if (counts.questionnaireAnswer) {
        notices.push(isChannelEnglishLocale()
            ? 'Attachments are not included in questionnaire replies. Send them separately.'
            : '附件未随问卷回复提交，请单独发送附件。');
    }
    if (counts.ownFailures)
        notices.push(failedAttachmentNotice(counts));
    if (counts.failedQuotedImages) {
        notices.push(isChannelEnglishLocale()
            ? `Quoted images could not be included (${counts.failedQuotedImages}).`
            : `有 ${counts.failedQuotedImages} 张引用图片未能带入。`);
    }
    if (counts.skippedOwn) {
        notices.push(isChannelEnglishLocale()
            ? `The QQ attachment limit was reached. Send the skipped attachments (${counts.skippedOwn}) separately.`
            : `这条消息的 QQ 附件数量超过上限，另有 ${counts.skippedOwn} 个未处理，请分开发送。`);
    }
    if (counts.skippedQuotedImages) {
        notices.push(isChannelEnglishLocale()
            ? `Quoted images skipped due to the QQ attachment limit: ${counts.skippedQuotedImages}.`
            : `有 ${counts.skippedQuotedImages} 张引用图片因 QQ 附件数量上限未带入。`);
    }
    return notices.join('\n');
}
function failedAttachmentNotice({ ownFailures, allOversized, attachmentOnlyFailure }) {
    if (allOversized)
        return attachmentSizeLimitNotice();
    if (attachmentOnlyFailure) {
        return isChannelEnglishLocale()
            ? 'I could not open the QQ attachment. Please send it again.'
            : '暂时没能打开这条 QQ 附件，请重新发送。';
    }
    return isChannelEnglishLocale()
        ? `${ownFailures} of the QQ attachments could not be opened. Please send them again.`
        : `有 ${ownFailures} 个 QQ 附件未能打开，请重新发送。`;
}
function attachmentSizeLimitNotice() {
    return isChannelEnglishLocale()
        ? `The QQ attachment exceeds the ${QQ_ATTACHMENT_LIMIT_MB} MB limit. Please send a smaller file.`
        : `QQ 附件超过 ${QQ_ATTACHMENT_LIMIT_MB} MB 上限，请发送小一点的文件。`;
}
export class QQAdapter {
    binding;
    peer;
    runner;
    platform = 'qq';
    clientName;
    questions;
    dataDir;
    recentMessages = new Map();
    closed = false;
    constructor(binding, peer, runner, options) {
        this.binding = binding;
        this.peer = peer;
        this.runner = runner;
        this.clientName = binding.clientName;
        this.questions = options.questions;
        this.dataDir = options.dataDir;
    }
    bind() {
        return Promise.reject(new Error('QQ bots must be paired in IM Bot settings.'));
    }
    unbind() {
        return Promise.reject(new Error('Disconnect QQ bots in IM Bot settings.'));
    }
    async status() {
        return {
            configured: !this.closed,
            connected: !this.closed && this.peer.status().status === 'connected',
            clientName: this.clientName,
        };
    }
    normalizeInbound() {
        return Promise.reject(new Error('QQ inbound events require the live QQ gateway.'));
    }
    shutdown() {
        this.closed = true;
        this.recentMessages.clear();
        this.questions.clear();
        this.peer.stop();
    }
    matches(ctx, direction) {
        return (!this.closed &&
            ctx.platform === 'qq' &&
            ctx.clientName === this.clientName &&
            ctx.chatType === 'p2p' &&
            ctx.chatId === this.binding.ownerOpenId &&
            ctx.senderId === this.binding.ownerOpenId &&
            (direction === 'outbound' || ctx.qqPairingProofId === this.binding.proofId));
    }
    canAttachTaskFiles(ctx) {
        return this.binding.verifiedByScan === true && this.matches(ctx, 'outbound');
    }
    async receive(message) {
        if (/^MCode-[a-f0-9]{16}$/u.test(message.text))
            return;
        const ctx = { ...this.context(message.ownerOpenId), sourceMessageId: message.messageId };
        if (!this.matches(ctx, 'inbound'))
            return;
        const body = prepareInboundBody(message);
        const quote = this.resolveQuote(message.quote);
        this.rememberMessage(message, body.original);
        const hasContext = Boolean(message.attachments?.length || quote);
        const input = { ctx, eventId: message.messageId, text: body.text, raw: body.raw };
        if (hasContext && !body.command) {
            await this.receiveWithContext(input, message.attachments, quote, body.voiceNotice);
        }
        else if (input.text) {
            await this.receiveText(input, hasContext, body.voiceNotice);
        }
        else if (body.voiceNotice) {
            await this.receiveNotice(input, body.voiceNotice);
        }
    }
    async receiveText(input, hasContext, voiceNotice) {
        const { ctx } = input;
        const result = await this.runner.dispatchInbound(input);
        const command = result.inbound?.command;
        if (command === 'new' || command === 'clear')
            await this.questions.closeIfConversationChanged();
        if (result.deduplicated || result.inbound?.accessDeniedReason)
            return;
        const commandNotice = hasContext ? skippedCommandContextNotice() : '';
        const notice = [voiceNotice, commandNotice, questionnaireNotice(input.raw, result)].filter(Boolean).join('\n');
        if (notice)
            await this.sendInboundNotice(ctx, notice);
    }
    resolveQuote(quote) {
        if (!quote)
            return undefined;
        const cached = quote.referenceIndex ? this.recentMessages.get(quote.referenceIndex) : undefined;
        return resolveQQQuote(quote, cached);
    }
    rememberMessage(message, text) {
        const key = message.messageIndex ?? message.messageId;
        const images = qqImages(message.attachments);
        if (!text && !images.length)
            return;
        this.recentMessages.delete(key);
        this.recentMessages.set(key, { text, images });
        if (this.recentMessages.size > RECENT_QQ_MESSAGES) {
            const oldest = this.recentMessages.keys().next().value;
            if (oldest !== undefined)
                this.recentMessages.delete(oldest);
        }
    }
    async receiveWithContext(input, attachments, quote, voiceNotice) {
        const { ctx, eventId, text } = input;
        const ownAttachments = attachments ?? [];
        const refs = [...ownAttachments, ...(quote?.images ?? [])];
        const access = await this.runner.preflightInbound(input);
        if (!access.allowed)
            return;
        const { attachments: downloaded, skippedCount } = await downloadQQAttachments(this.dataDir(), refs);
        if (!this.matches(ctx, 'inbound'))
            return;
        const available = downloaded.filter((attachment) => !attachment.error);
        const downloadedOwn = downloaded.slice(0, ownAttachments.length);
        const failedOwn = downloadedOwn.filter((attachment) => attachment.error);
        const downloadedQuoted = downloaded.slice(ownAttachments.length);
        const failedQuotedImages = downloadedQuoted.filter((attachment) => attachment.error).length;
        const skippedOwn = ownAttachments.length - downloadedOwn.length;
        const counts = {
            ownFailures: failedOwn.length,
            failedQuotedImages,
            skippedOwn,
            skippedQuotedImages: skippedCount - skippedOwn,
            allOversized: failedOwn.every((attachment) => attachment.error === 'asset_too_large'),
            attachmentOnlyFailure: available.length === 0 && !text && !quote,
        };
        if (counts.attachmentOnlyFailure) {
            await this.notifyInboundContext(ctx, counts, voiceNotice);
            return;
        }
        const result = await this.runner.dispatchInbound({
            ...input,
            conversationText: quote
                ? formatQQQuoteContext(quote, eventId, text, downloadedQuoted.length - failedQuotedImages)
                : undefined,
            attachments: available,
            preflight: access.token,
            raw: { ...input.raw, hasAttachments: ownAttachments.length > 0 },
        });
        await this.notifyInboundContext(ctx, { ...counts, questionnaireAnswer: Boolean(result.questionnaireReply && ownAttachments.length) }, [voiceNotice, questionnaireNotice(input.raw, result)].filter(Boolean).join('\n'), quoteUnavailableNotice(quote, result.questionnaireReply));
    }
    async notifyInboundContext(ctx, counts, voiceNotice, quoteNotice = '') {
        const notice = [voiceNotice, attachmentNotice(counts), quoteNotice].filter(Boolean).join('\n');
        if (notice)
            await this.sendInboundNotice(ctx, notice);
    }
    async sendInboundNotice(ctx, text) {
        try {
            await this.sendText({ ctx, text });
        }
        catch {
            logger.warn({ platform: 'qq' }, 'QQ inbound notice could not be sent');
        }
    }
    async receiveNotice({ ctx, eventId, text }, notice) {
        const access = await this.runner.preflightInbound({ ctx, eventId, text });
        if (access.allowed)
            await this.sendInboundNotice(ctx, notice);
    }
    async clicked(click) {
        const ctx = this.context(click.ownerOpenId);
        let accepted = false;
        try {
            if (!this.matches(ctx, 'inbound'))
                return;
            const permission = click.action.startsWith('permit-');
            if (!permission && !this.questions.hasButton(click.action))
                return;
            const result = await this.runner.dispatchInbound({
                ctx: { ...ctx, sourceMessageId: QQ_INTERACTION_SOURCE + click.eventId },
                eventId: click.interactionId,
                text: '',
                raw: click.action,
            });
            accepted = permission ? result.permissionReply === true : result.questionnaireReply === true;
        }
        finally {
            try {
                await this.peer.acknowledge(click.interactionId, accepted);
            }
            catch {
                // The reply may already have committed even if QQ rejects the acknowledgement.
            }
        }
    }
    async renderPermission(input) {
        const { text, keyboard } = makeQQPermission(input.renderable);
        const outboundMessageId = await this.sendParts(input.ctx, text, keyboard);
        return outboundMessageId ? { outboundMessageId } : {};
    }
    async parsePermissionReply(input) {
        const behavior = parseQQPermission(input.raw, input.pending.requestId);
        return behavior ? { behavior } : null;
    }
    async rejectPermissionCallback() {
        return true;
    }
    sendMessage(input) {
        return this.deliver(input);
    }
    get id() {
        return this.clientName;
    }
    sendText(input) {
        return this.deliver(input);
    }
    async restoreQuestionnaireAnswerEntry(input) {
        if (this.matches(input.ctx, 'outbound')) {
            await this.questions.restore(input.ctx, input.questionnaire);
        }
    }
    async sendMessageCarryingLostEntryNotice(input, notice) {
        let noticeDelivered = false;
        const message = await this.deliver(input, notice.text, () => {
            noticeDelivered = true;
        });
        return { message, noticeDelivered };
    }
    tryHandleQuestionnaireReply(input) {
        const message = readQQReplyText(input.raw);
        const text = message?.text ?? input.text;
        const command = classifyQQControlCommand(text);
        if (command === 'slash')
            return Promise.resolve(null);
        if (command === 'permission') {
            return Promise.resolve({ handled: true });
        }
        const voiceAnswer = !text ? message?.voiceTranscript : undefined;
        return this.questions.reply({
            ...input,
            text: voiceAnswer ?? text,
            explicitAnswerOnly: message?.hasAttachments,
            voiceAnswer: Boolean(voiceAnswer),
        });
    }
    async settleQuestionnaireReply(input) {
        this.questions.settle(input.requestId, input.outcome);
    }
    async applyQuestionnaireState(input) {
        this.questions.project(input.state, input.dismissReason);
    }
    context(ownerOpenId) {
        return {
            platform: 'qq',
            clientName: this.clientName,
            chatType: 'p2p',
            chatId: ownerOpenId,
            senderId: ownerOpenId,
            qqPairingProofId: this.binding.proofId,
        };
    }
    async deliver(input, notice, noticeSent) {
        const outbound = prepareChannelOutboundMessage(input);
        if (!this.matches(outbound.ctx, 'outbound'))
            throw new Error('QQ reply target is not paired.');
        const text = outbound.text.trim();
        const questionnaire = outbound.questionnaire;
        let providerId;
        if (questionnaire) {
            await this.questions.send(outbound.ctx, questionnaire, async (body, keyboard) => {
                providerId = await this.sendParts(outbound.ctx, body, keyboard);
            }, notice);
            noticeSent?.();
        }
        // The host supplies the title (or first question) as fallback text.
        // The rendered form already contains it.
        const plain = isQuestionnaireFallback(text, questionnaire) ? '' : text;
        const plainNotice = questionnaire ? undefined : notice;
        const body = [plain, plainNotice].filter(Boolean).join('\n\n');
        if (body) {
            providerId = await this.sendParts(outbound.ctx, body);
            if (plainNotice)
                noticeSent?.();
        }
        const media = await this.sendAttachments(outbound, providerId !== undefined);
        providerId = media.providerId ?? providerId;
        const message = await this.runner.outboundStore.append({
            ctx: outbound.ctx,
            text: [text, plainNotice, media.notice].filter(Boolean).join('\n\n'),
            ...(media.sent.length ? { media: media.sent } : {}),
            sessionId: outbound.sessionId,
            queueItemId: outbound.queueItemId,
        });
        return providerId ? { ...message, id: providerId } : message;
    }
    async sendAttachments(outbound, sentText) {
        const { sent, providerId } = await this.uploadAttachments(outbound);
        if (sent.length === (outbound.media?.length ?? 0))
            return { sent, providerId };
        const notice = isChannelEnglishLocale()
            ? 'Some attachments could not be sent to QQ. Open MiniMax Code to view them.'
            : '有附件未能发到 QQ，请在 MiniMax Code 中查看。';
        try {
            return { sent, notice, providerId: await this.sendParts(outbound.ctx, notice) };
        }
        catch (error) {
            if (!sentText && !providerId)
                throw error;
            logger.warn({ sessionId: outbound.sessionId }, 'QQ attachment failure notice could not be sent');
            return { sent, providerId };
        }
    }
    async uploadAttachments(outbound) {
        const sent = [];
        let providerId;
        const taskWorkspaces = this.canAttachTaskFiles(outbound.ctx)
            ? [...(outbound.taskFileWorkspaces ?? [])]
            : [];
        for (const ref of outbound.media ?? []) {
            const fileWorkspace = taskWorkspaces.find(([path]) => sameArtifactPath(path, ref.path))?.[1]
                ?? outbound.workspaceDir;
            if (!fileWorkspace)
                continue;
            try {
                const target = this.replyTarget(outbound.ctx);
                providerId = await this.peer.sendAttachment(target, ref, fileWorkspace);
                sent.push(ref);
            }
            catch (error) {
                logger.warn({
                    sessionId: outbound.sessionId,
                    status: error instanceof ApiError ? error.httpStatus : undefined,
                }, 'QQ file delivery failed');
            }
        }
        return { sent, providerId };
    }
    replyTarget(ctx) {
        if (!this.matches(ctx, 'outbound'))
            throw new Error('QQ binding has been removed.');
        const source = ctx.sourceMessageId;
        const reply = source?.startsWith(QQ_INTERACTION_SOURCE)
            ? { eventId: source.slice(QQ_INTERACTION_SOURCE.length) }
            : { msgId: source };
        return { scope: 'c2c', targetId: this.binding.ownerOpenId, ...reply };
    }
    async sendParts(ctx, text, keyboard) {
        const parts = splitText(text);
        let providerId;
        for (const [index, part] of parts.entries()) {
            providerId = await this.peer.send(this.replyTarget(ctx), part, index === parts.length - 1 ? keyboard : undefined);
        }
        return providerId;
    }
    // ── Proactive notification edge (notify/notify-sender.ts) ─────────────────
    /** QQ addresses the paired account directly, so the gate judges that chat. */
    async deliveryChatId() {
        return undefined;
    }
    /** A proactive push needs no inbound context, only a live binding. */
    hasPrivateContext() {
        return !this.closed;
    }
    async botName() {
        return undefined;
    }
    /** QQ notifications never go to a group. */
    async groupName() {
        return undefined;
    }
    /**
     * The paired account is the only identity QQ records — it writes no owner
     * store row — so it answers for an ordinary Agent and for Bunny alike.
     */
    async verifiedCreator() {
        if (this.closed)
            return undefined;
        return { receiveId: this.binding.ownerOpenId, receiveIdType: 'chat_id' };
    }
    async sendNotifyContent(input) {
        if (this.closed)
            throw new Error('QQ binding has been removed.');
        if (input.content.type !== 'text') {
            throw new Error(`QQ notifications require text content, got ${input.content.type}`);
        }
        if (input.receiveId !== this.binding.ownerOpenId) {
            throw new Error('QQ notifications only go to the paired account.');
        }
        const parts = splitText(assembleWeChatNotify(input.content.text ?? '', input.footer));
        let sentChunks = 0;
        for (const part of parts) {
            try {
                await withNotifyTimeout(this.peer.sendProactive(input.receiveId, part), NOTIFY_CONTENT_TIMEOUT_MS, 'QQ notify content');
            }
            catch (error) {
                if (sentChunks === 0)
                    throw error;
                // The platform error stays reachable through `cause`, so the notify
                // layer can still classify a timeout or a QQ business code.
                throw new ImNotifyPartialContentError(sentChunks, error instanceof Error ? error.message : String(error), error);
            }
            sentChunks += 1;
        }
    }
    async sendNotifyMedia(input) {
        if (this.closed)
            throw new Error('QQ binding has been removed.');
        if (input.receiveId !== this.binding.ownerOpenId) {
            throw new Error('QQ notifications only go to the paired account.');
        }
        await withNotifyTimeout(this.peer.sendProactiveAttachment(input.receiveId, input.ref), NOTIFY_MEDIA_TIMEOUT_MS, 'QQ notify media');
    }
}
function classifyQQControlCommand(text) {
    if (!text)
        return undefined;
    if (parseLocalChannelSlashCommand(text))
        return 'slash';
    return isQQPermissionCommand(text) ? 'permission' : undefined;
}
function readQQReplyText(raw) {
    if (!raw || typeof raw !== 'object' || !('qqMessageText' in raw) || typeof raw.qqMessageText !== 'string') {
        return undefined;
    }
    return {
        text: raw.qqMessageText,
        voiceTranscript: 'qqVoiceTranscript' in raw && typeof raw.qqVoiceTranscript === 'string'
            ? raw.qqVoiceTranscript
            : undefined,
        hasAttachments: 'hasAttachments' in raw && raw.hasAttachments === true,
    };
}
function skippedCommandContextNotice() {
    return isChannelEnglishLocale()
        ? 'This command did not include the attached or quoted content. Send it in a separate message.'
        : '这条命令未处理附带的附件或引用，请单独发送。';
}
function voiceMessageNotice(voiceCommand, typedCommand, transcript) {
    if (voiceCommand) {
        return isChannelEnglishLocale()
            ? 'Send commands and approval replies as text.'
            : '命令和权限审批请用文字发送。';
    }
    if (typedCommand && transcript)
        return skippedVoiceNotice();
    if (transcript !== '')
        return '';
    return isChannelEnglishLocale()
        ? 'QQ did not provide a transcript for this voice message. Please send it as text.'
        : '这条 QQ 语音没有转写结果，请转成文字后再发。';
}
function questionnaireNotice(raw, result) {
    const notices = [];
    if (result.questionnaireSubmissionStatus === 'retryable') {
        notices.push(isChannelEnglishLocale()
            ? 'The questionnaire answer could not be submitted. Send your answer again.'
            : '问卷答案暂未提交，请重新发一次答案。');
    }
    if (result.questionnaireReply && raw.qqMessageText && raw.qqVoiceTranscript) {
        notices.push(skippedVoiceNotice());
    }
    return notices.join('\n');
}
function skippedVoiceNotice() {
    return isChannelEnglishLocale()
        ? 'The voice message was not processed. Send it separately.'
        : '这条消息里的语音未处理，请单独发送语音。';
}
function prepareInboundBody({ text, voiceTranscript }) {
    const command = classifyQQControlCommand(text);
    const voiceCommand = !text && Boolean(classifyQQControlCommand(voiceTranscript));
    const transcript = voiceCommand ? undefined : voiceTranscript;
    const original = formatOriginalText(text, transcript);
    return {
        command,
        voiceNotice: voiceMessageNotice(voiceCommand, Boolean(command), voiceTranscript),
        original,
        text: command ? text : original,
        raw: {
            qqMessageText: text,
            ...(transcript && !command ? { qqVoiceTranscript: transcript } : {}),
        },
    };
}
function formatOriginalText(text, transcript) {
    if (!transcript)
        return text;
    const label = isChannelEnglishLocale() ? '[Voice transcription]' : '[语音转写]';
    return [text, `${label} ${transcript}`].filter(Boolean).join('\n');
}
function quoteUnavailableNotice(quote, questionnaireReply) {
    if (!quote || questionnaireReply || quote.text || quote.images.length)
        return '';
    return isChannelEnglishLocale()
        ? 'The quoted message was unavailable. Send the original message separately.'
        : '引用原文未能带入，请单独发送原文。';
}
function isQuestionnaireFallback(text, questionnaire) {
    const fallback = questionnaire?.title ?? questionnaire?.steps[0]?.question;
    return text === fallback?.trim();
}
function splitText(text) {
    const parts = [];
    const limit = 1800;
    let remaining = text;
    while (remaining.length > limit) {
        const line = remaining.lastIndexOf('\n', limit);
        const hardLimit = /[\ud800-\udbff]/u.test(remaining.charAt(limit - 1)) ? limit - 1 : limit;
        const end = line >= limit / 2 ? line + 1 : hardLimit;
        parts.push(remaining.slice(0, end));
        remaining = remaining.slice(end);
    }
    if (remaining)
        parts.push(remaining);
    return parts;
}
//# sourceMappingURL=qq-adapter.js.map