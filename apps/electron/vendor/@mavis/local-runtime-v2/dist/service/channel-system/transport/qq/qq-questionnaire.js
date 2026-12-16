import { createHash } from 'node:crypto';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
import { formatQuestionnaireText, parseNumberedReply, } from '../../interaction/numbered-questionnaire.js';
import { questionnaireReplyTargetOf, resolveQuestionnaireCreatedAt, } from '../../interaction/questionnaire-answer-entry.js';
import { restoreAnswerEntryFromRow } from '../../interaction/questionnaire-answer-entry-recovery.js';
import { toRenderableQuestionnaire } from '../../interaction/questionnaire-bridge.js';
import { acceptedReplyKeepsAnswerEntry, isQuestionnaireInterruptedByNewMessage, } from '../../interaction/questionnaire-contracts.js';
import { answerOnDesktopText, appendLostEntryNotice } from '../../interaction/questionnaire-display.js';
export class QQQuestionnaire {
    entries;
    statePort;
    nowMs;
    readCurrentSessionId;
    pending;
    constructor(entries, statePort, nowMs, readCurrentSessionId) {
        this.entries = entries;
        this.statePort = statePort;
        this.nowMs = nowMs;
        this.readCurrentSessionId = readCurrentSessionId;
    }
    async send(ctx, request, deliver, notice) {
        const renderable = toRenderableQuestionnaire(request);
        const desktopOnly = requiresDesktopAnswer(request);
        const text = desktopOnly
            ? [renderable.title, answerOnDesktopText()].filter(Boolean).join('\n\n')
            : formatQuestionnaireText(renderable, { useAnswerCommand: true });
        await deliver(appendLostEntryNotice(text, notice), desktopOnly ? undefined : buildKeyboard(request));
        const decision = await this.entries.openForRender({
            target: questionnaireReplyTargetOf(ctx),
            requestId: request.id,
            createdAt: resolveQuestionnaireCreatedAt(renderable, this.nowMs()),
            ...(this.statePort ? { port: this.statePort } : {}),
        });
        if (decision.kind === 'granted')
            this.remember(ctx, request);
    }
    async restore(ctx, request) {
        if (requiresDesktopAnswer(request))
            return;
        await restoreAnswerEntryFromRow({
            ctx,
            requestId: request.id,
            createdAtSource: toRenderableQuestionnaire(request),
            nowMs: this.nowMs,
            answerEntries: this.entries,
            port: this.statePort,
            hasLive: () => this.pending?.request.id === request.id,
            remember: () => this.remember(ctx, request),
            log: {
                kept: 'Existing QQ questionnaire entry kept',
                denied: 'QQ questionnaire entry recovery declined',
                restored: 'QQ questionnaire entry restored',
            },
        });
    }
    hasButton(action) {
        const pending = this.pending;
        return Boolean(pending &&
            !pending.inFlight &&
            this.entries.holds({
                target: questionnaireReplyTargetOf(pending.ctx),
                requestId: pending.request.id,
            }) &&
            readButton(pending.request, action));
    }
    async reply(input) {
        const pending = this.pendingForReply(input.ctx);
        const fromButton = typeof input.raw === 'string';
        const ignored = fromButton ? { handled: true } : null;
        if (!pending)
            return ignored;
        await this.closeIfConversationChanged();
        if (this.pending !== pending)
            return ignored;
        const verdict = await authorizeReply(input, pending.request);
        if (!verdict.allowed) {
            return fromButton ? { unauthorized: true, reason: verdict.reason } : null;
        }
        return this.acceptReply(pending, input, ignored);
    }
    acceptReply(pending, input, ignored) {
        const requestId = pending.request.id;
        const target = questionnaireReplyTargetOf(pending.ctx);
        if (this.pending !== pending || !this.entries.holds({ target, requestId }))
            return ignored;
        const text = answerText(pending.request, input);
        if (!text)
            return ignored;
        const fromButton = ignored !== null;
        const numberedOnly = fromButton || input.voiceAnswer === true ||
            (input.explicitAnswerOnly === true && !isExplicitTextAnswer(text));
        const reply = parseAnswer(pending, text, numberedOnly, this.nowMs);
        if (pending.inFlight)
            return reply ? { handled: true } : ignored;
        if (!reply)
            return this.unmatchedReply(fromButton, pending, input.voiceAnswer);
        pending.inFlight = text;
        return { ctx: input.ctx, reply, fromChatText: !fromButton };
    }
    pendingForReply(ctx) {
        const pending = this.pending;
        if (!pending || pending.ctx.chatId !== ctx.chatId || requiresDesktopAnswer(pending.request)) {
            return undefined;
        }
        const target = questionnaireReplyTargetOf(pending.ctx);
        if (this.entries.holds({ target, requestId: pending.request.id }))
            return pending;
        this.pending = undefined;
        return undefined;
    }
    unmatchedReply(fromButton, pending, voiceAnswer) {
        if (fromButton)
            return { handled: true };
        if (!voiceAnswer)
            this.loseEntry(pending);
        return null;
    }
    loseEntry({ ctx, request }) {
        this.pending = undefined;
        this.entries.markEntryLost({ target: questionnaireReplyTargetOf(ctx), requestId: request.id });
    }
    async closeIfConversationChanged() {
        const pending = this.pending;
        const sessionId = pending?.request.requester?.sessionId;
        if (!pending || !sessionId || !this.readCurrentSessionId)
            return;
        const currentSessionId = await this.readCurrentSessionId(pending.ctx);
        if (currentSessionId !== null && this.pending === pending && currentSessionId !== sessionId) {
            this.loseEntry(pending);
        }
    }
    settle(requestId, outcome) {
        if (this.pending?.request.id !== requestId)
            return;
        if (outcome.status === 'retryable' || acceptedReplyKeepsAnswerEntry(outcome)) {
            delete this.pending.inFlight;
        }
        else {
            this.clear();
        }
    }
    project(state, dismissReason) {
        this.entries.noteState(state);
        const pending = this.pending;
        if (pending?.request.id !== state.requestId)
            return;
        if (state.status !== 'pending')
            this.clear();
        else if (isQuestionnaireInterruptedByNewMessage(state, dismissReason))
            this.loseEntry(pending);
        else
            delete pending.inFlight;
    }
    clear() {
        if (!this.pending)
            return;
        const { ctx, request } = this.pending;
        this.pending = undefined;
        this.entries.release({ target: questionnaireReplyTargetOf(ctx), requestId: request.id });
    }
    remember(ctx, request) {
        this.pending = { ctx, request };
    }
}
function authorizeReply(input, request) {
    const sessionId = request.requester?.sessionId;
    return input.authorize?.({
        ctx: input.ctx,
        requestId: request.id,
        ...(sessionId ? { sessionId } : {}),
    }) ?? { allowed: true };
}
function requiresDesktopAnswer(request) {
    return request.steps.length > 1 && request.steps.some((step) => step.options.length === 0);
}
function answerText(request, input) {
    return typeof input.raw === 'string' ? readButton(request, input.raw) : input.text?.trim();
}
const TEXT_ANSWER_COMMAND = /^\/answer\s+/u;
function isExplicitTextAnswer(text) {
    return TEXT_ANSWER_COMMAND.test(text);
}
function parseAnswer({ request, inFlight }, text, numberedOnly, nowMs) {
    const numbered = parseNumberedReply({ text, request });
    if (numbered || numberedOnly || request.steps.length !== 1)
        return numbered;
    const explicitAnswerRequired = request.steps[0]?.options.length || (inFlight && inFlight !== text);
    if (explicitAnswerRequired && !isExplicitTextAnswer(text))
        return null;
    return buildTextReply(request, text.replace(TEXT_ANSWER_COMMAND, ''), nowMs());
}
function buildTextReply(request, text, submittedAt) {
    const step = request.steps[0];
    if (!step?.allowOther || !text)
        return null;
    return {
        schemaVersion: 2,
        requestId: request.id,
        submittedAt,
        answers: [{ stepId: step.id, selectedOptionIds: [], selectedOther: true, otherText: text }],
    };
}
function buttonPrefix(id) {
    return `ask-${createHash('sha256').update(id).digest('hex').slice(0, 16)}-`;
}
function readButton(request, action) {
    const prefix = buttonPrefix(request.id);
    const step = keyboardStep(request);
    if (!step || !action.startsWith(prefix))
        return undefined;
    const index = action.slice(prefix.length);
    return /^[1-5]$/u.test(index) && step.options[Number(index) - 1] ? index : undefined;
}
function keyboardStep(request) {
    const step = request.steps[0];
    if (request.steps.length !== 1 ||
        !step ||
        step.selectionMode !== 'single' ||
        step.options.length === 0 ||
        step.options.length > 5)
        return undefined;
    return step;
}
function buildKeyboard(request) {
    const step = keyboardStep(request);
    if (!step)
        return undefined;
    return {
        content: {
            rows: step.options.map((option, index) => {
                const id = buttonPrefix(request.id) + String(index + 1);
                const label = Array.from(option.label).slice(0, 12).join('');
                return {
                    buttons: [
                        {
                            id,
                            render_data: { label, visited_label: label, style: 1 },
                            action: {
                                type: 1,
                                permission: { type: 2 },
                                data: id,
                                unsupport_tips: isChannelEnglishLocale()
                                    ? 'Reply with an option number.'
                                    : '请回复选项编号。',
                            },
                        },
                    ],
                };
            }),
        },
    };
}
//# sourceMappingURL=qq-questionnaire.js.map