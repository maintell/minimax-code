import { toRenderableQuestionnaire } from '../../../interaction/questionnaire-bridge.js';
import { acceptedReplyKeepsAnswerEntry, isQuestionnaireInterruptedByNewMessage, } from '../../../interaction/questionnaire-contracts.js';
import { ImQuestionnaireAnswerEntryRegistry, questionnaireAnswerEntryPolicyFor, questionnaireReplyTargetOf, resolveQuestionnaireCreatedAt, } from '../../../interaction/questionnaire-answer-entry.js';
import { answerOnDesktopText, appendLostEntryNotice, classifyQuestionnaireAnswerability, interruptedSkippedCardLabel, resolveQuestionnaireDisplayLanguage, restartFromFirstQuestionText, skippedStillAnswerableText, unauthorizedInteractiveActionText, waitEndedStillAnswerableText, } from '../../../interaction/questionnaire-display.js';
import { deferredTerminalFor, formatTelegramSubmittedText, readOnlyTerminalText, settledTerminalCopy, staleReadOnly, staleReadOnlyLabel, terminalStateCopy, } from './telegram-questionnaire-copy.js';
import { buildTelegramStepKeyboard, decodeTelegramQuestionnaireCallback, formatTelegramStepPrompt, telegramQuestionnaireLegacyRid, telegramQuestionnaireRidKey, } from './telegram-questionnaire.js';
import { restoreTelegramQuestionnaireAnswerEntry } from './telegram-questionnaire-recovery.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
export class TelegramQuestionnaireRuntime {
    /**
     * Pending questionnaires keyed by chatId, then by requestId. Telegram inline
     * buttons can only carry one step/option per click, so each pending is its own
     * per-questionnaire accumulator: a callback records one step answer on the ask
     * its button names and advances that ask's message to its next step; only the
     * final step returns a complete reply to the runner.
     *
     * Several asks of one chat stay live at once — a `callback_data` names the
     * questionnaire it belongs to, so an older ask is still answerable and its
     * step state can never leak into a newer one.
     */
    pendingByChat = new Map();
    resolveSender;
    answerEntries;
    questionnaireStatePort;
    nowMs;
    constructor(options) {
        this.resolveSender = options.resolveSender;
        this.answerEntries = options.answerEntries ?? new ImQuestionnaireAnswerEntryRegistry();
        this.questionnaireStatePort = options.questionnaireStatePort;
        this.nowMs = options.nowMs ?? (() => Date.now());
    }
    async sendInitial(input) {
        const language = resolveQuestionnaireDisplayLanguage();
        const renderable = toRenderableQuestionnaire(input.request);
        const target = questionnaireReplyTargetOf(input.ctx);
        const sent = await input.sender.sendText(input.ctx.chatId, formatTelegramStepPrompt(renderable, 0, language), buildTelegramStepKeyboard(renderable, 0, language), input.ctx.threadId);
        // Only a delivered message may register an answerable pending. Telegram
        // buttons name their own questionnaire, so this ask does not have to be the
        // newest one for the reply target — only a row already known to be finished
        // is refused here.
        const createdAt = resolveQuestionnaireCreatedAt(renderable, this.nowMs());
        const decision = await this.answerEntries.openForRender({
            target,
            requestId: input.request.id,
            createdAt,
            policy: questionnaireAnswerEntryPolicyFor(target.platform),
            ...(this.questionnaireStatePort ? { port: this.questionnaireStatePort } : {}),
        });
        if (decision.kind === 'denied') {
            logger.info({
                requestId: input.request.id,
                chatId: input.ctx.chatId,
                createdAt,
                reason: decision.reason,
            }, 'Telegram questionnaire delivered without answerable buttons');
            return;
        }
        this.rememberPending({
            requestId: input.request.id,
            ridKey: telegramQuestionnaireRidKey(input.request.id),
            rid6: telegramQuestionnaireLegacyRid(input.request.id),
            chatId: input.ctx.chatId,
            clientName: input.ctx.clientName,
            ...(target.threadId ? { threadId: target.threadId } : {}),
            ...(sent?.messageId !== undefined ? { messageId: sent.messageId } : {}),
            request: input.request,
            renderable,
            currentStepIndex: 0,
            answers: new Map(),
            createdAt,
        });
    }
    /**
     * Restart recovery: rebuild the pending for a questionnaire this chat already
     * has on screen, WITHOUT sending or editing anything. The rebuild itself
     * lives in `telegram-questionnaire-recovery.ts`; this only supplies the state
     * it writes into.
     */
    async restoreQuestionnaireAnswerEntry(input) {
        await restoreTelegramQuestionnaireAnswerEntry({
            ctx: input.ctx,
            request: input.request,
            answerEntries: this.answerEntries,
            questionnaireStatePort: this.questionnaireStatePort,
            nowMs: this.nowMs,
            remember: (pending) => this.rememberPending(pending),
            hasLivePending: (chatId, requestId) => this.pendingByChat.get(chatId)?.has(requestId) === true,
        });
    }
    rememberPending(pending) {
        const byRequest = this.pendingByChat.get(pending.chatId) ?? new Map();
        byRequest.set(pending.requestId, pending);
        this.pendingByChat.set(pending.chatId, byRequest);
    }
    async refuseUnauthorizedCallback(input) {
        const denial = await authorizeTelegramQuestionnaireCallback(input);
        if (!denial)
            return undefined;
        if (denial.kind === 'access_control') {
            const sender = await this.resolveSender(input.ctx);
            await answerQuestionnaireCallback(sender, input.callbackQueryId, unauthorizedInteractiveActionText());
        }
        return { unauthorized: true, reason: denial.reason };
    }
    forgetPending(pending) {
        const byRequest = this.pendingByChat.get(pending.chatId);
        if (!byRequest)
            return;
        byRequest.delete(pending.requestId);
        if (byRequest.size === 0)
            this.pendingByChat.delete(pending.chatId);
    }
    async tryHandleReply(input) {
        const callback = readQuestionnaireCallback(input.raw);
        if (!callback)
            return null;
        const { decoded, callbackQueryId, clickedMessage } = callback;
        const pending = this.resolvePending(input.ctx.chatId, decoded);
        const unauthorized = await this.refuseUnauthorizedCallback({
            ctx: input.ctx,
            authorize: input.authorize,
            pending,
            decoded,
            callbackQueryId,
        });
        if (unauthorized)
            return unauthorized;
        const sender = await this.resolveSender(input.ctx);
        if (!pending) {
            // The button outlived the process that rendered it, so this surface can no
            // longer submit for it. Toast first, then morph the clicked message into
            // its read-only form — the same pairing Feishu uses for a card that
            // outlived its pending, so a stale button never leaves a live keyboard
            // behind. Never forwarded to another questionnaire.
            const stale = await this.resolveStaleCallback(decoded);
            await answerQuestionnaireCallback(sender, callbackQueryId, stale.text);
            await this.makeStaleCallbackReadOnly({
                ctx: input.ctx,
                sender,
                clickedMessage,
                stale,
            });
            return { handled: true };
        }
        const active = pending;
        adoptClickedMessageId(active, clickedMessage, input.ctx.chatId);
        // A submit THIS surface started is still running, so the persisted row may
        // already carry this surface's own answer. Reading it here would report the
        // user's own click as somebody else's, consume the pending the settle still
        // needs and cost them the submitted summary — so an in-flight submit is
        // answered from memory, as a bare toast that leaves the keyboard alone.
        //
        // `inFlight` is only set once every step holds an answer (see
        // {@link advanceOrFinish}), so this can never pre-empt the recovery restart
        // below, which requires an empty accumulator.
        if (active.inFlight) {
            await answerQuestionnaireCallback(sender, callbackQueryId, inFlightSubmitText(resolveQuestionnaireDisplayLanguage()));
            return { handled: true };
        }
        // The PERSISTED row decides FIRST. A questionnaire that was answered
        // elsewhere, auto-selected, expired or superseded must never be handed back
        // a live keyboard — and the recovery restart below edits exactly that, so it
        // may only run once the row is proven still answerable.
        const persisted = await this.classifyPersistedRejection(active);
        if (persisted) {
            await this.refuseCallbackAsReadOnly({
                ctx: input.ctx,
                sender,
                callbackQueryId,
                active,
                rejection: persisted,
            });
            return { handled: true };
        }
        // A recovered pending starts at step 0 with an empty accumulator, while the
        // message on screen may still show a later step whose answer died with the
        // previous process. Put that message back on question 1 and say why —
        // recording this click as an answer would silently drop the earlier steps.
        //
        // `answers.size === 0` is what makes this fire exactly once: as soon as this
        // process holds an answer for the ask, its step state is real again and a
        // click on the step the message now shows is an ordinary advance.
        if (active.recovered && active.answers.size === 0 && decoded.stepIndex > 0) {
            await this.restartFromFirstStep({
                ctx: input.ctx,
                sender,
                active,
                callbackQueryId,
            });
            return { handled: true };
        }
        // In-memory guards only: a step that does not match, or a submit still in
        // flight, say nothing about the row — so they stay a toast and leave the
        // keyboard alone.
        const memory = this.classifyMemoryRejection(active, decoded);
        if (memory) {
            await answerQuestionnaireCallback(sender, callbackQueryId, memory);
            return { handled: true };
        }
        // classifyCallbackRejection proved these lookups succeed.
        const step = active.request.steps[decoded.stepIndex];
        const option = step.options[decoded.optionIndex];
        active.answers.set(step.id, {
            stepId: step.id,
            selectedOptionIds: [option.id],
            selectedOther: false,
        });
        return this.advanceOrFinish({
            ctx: input.ctx,
            active,
            decoded,
            sender,
            callbackQueryId,
            option,
        });
    }
    /**
     * Put a recovered questionnaire's clicked message back on question 1.
     *
     * Nothing is recorded: the click names a step whose predecessors were never
     * answered in this process, so an answer here would be a partial reply. The
     * accumulator is reset to match the step the message now shows, the toast
     * explains the restart, and the user answers from the top.
     */
    async restartFromFirstStep(input) {
        const { active } = input;
        active.currentStepIndex = 0;
        active.answers.clear();
        const language = resolveQuestionnaireDisplayLanguage();
        await answerQuestionnaireCallback(input.sender, input.callbackQueryId, restartFromFirstQuestionText(language));
        await editQuestionnaireMessage(input.sender, active, formatTelegramStepPrompt(active.renderable, 0, language), buildTelegramStepKeyboard(active.renderable, 0, language));
        logger.info({ requestId: active.requestId, chatId: active.chatId, reason: 'recovered_step_lost' }, 'Telegram questionnaire restarted at question 1 after recovery');
    }
    /** Post-answer step advance, or the final reply payload when all answered. */
    async advanceOrFinish(step) {
        const { active, sender, callbackQueryId } = step;
        const nextStepIndex = nextUnansweredStepIndex(active, step.decoded.stepIndex + 1);
        if (nextStepIndex === null) {
            // Mark before the callback acknowledgement await so two concurrent
            // final callbacks cannot both produce a host reply.
            active.inFlight = true;
        }
        await answerQuestionnaireCallback(sender, callbackQueryId, resolveQuestionnaireDisplayLanguage() === 'zh'
            ? `✓ 已选 ${step.option.label}`
            : `✓ Selected ${step.option.label}`);
        if (nextStepIndex !== null) {
            active.currentStepIndex = nextStepIndex;
            const language = resolveQuestionnaireDisplayLanguage();
            await editQuestionnaireMessage(sender, active, formatTelegramStepPrompt(active.renderable, nextStepIndex, language), buildTelegramStepKeyboard(active.renderable, nextStepIndex, language));
            return { handled: true };
        }
        const reply = {
            schemaVersion: 2,
            requestId: active.requestId,
            submittedAt: this.nowMs(),
            answers: orderedAnswers(active),
        };
        return { ctx: step.ctx, reply };
    }
    async settleReply(input) {
        const pending = this.pendingByChat.get(input.ctx.chatId)?.get(input.requestId);
        if (!pending)
            return;
        const language = resolveQuestionnaireDisplayLanguage();
        // A terminal state this surface deferred while its own submit was in flight
        // outranks the outcome's own shape — but only when the submit did NOT land.
        // An accepted reply proves this surface's own answer is the one on the row,
        // and the deferred state is then the projection of THAT answer; the row is
        // provably finished either way, so no branch below may hand back a form.
        const deferred = deferredTerminalFor(input.outcome, pending);
        if (input.outcome.status === 'retryable' && !deferred) {
            await this.restoreRetryableStep(input, pending, language);
            return;
        }
        if (!deferred && acceptedReplyKeepsAnswerEntry(input.outcome) && input.outcome.state) {
            await this.keepEntryAfterAcceptedSkip(input, pending, input.outcome.state, language);
            return;
        }
        await this.settleTerminalReply(input, pending, language);
    }
    /**
     * A retryable outcome restores the step BEFORE any Telegram API call: a
     * failed edit must not strand the request in-flight.
     */
    async restoreRetryableStep(input, pending, language) {
        pending.inFlight = false;
        try {
            const sender = await this.resolveSender(input.ctx);
            await editQuestionnaireMessage(sender, pending, formatTelegramStepPrompt(pending.renderable, pending.currentStepIndex, language), buildTelegramStepKeyboard(pending.renderable, pending.currentStepIndex, language));
        }
        catch (err) {
            logger.warn({ err, requestId: input.requestId }, 'Telegram questionnaire retry edit failed');
        }
    }
    /**
     * Every step was skipped: accepted, yet the row stays pending and answerable.
     * `accepted` must not close the entry — keep the accumulator and re-render the
     * current step so the user can still answer here.
     */
    async keepEntryAfterAcceptedSkip(input, pending, state, language) {
        this.answerEntries.noteState(state);
        pending.inFlight = false;
        logger.info({ requestId: input.requestId, chatId: pending.chatId, reason: 'skip_only_reply' }, 'Telegram questionnaire skipped; IM answer entry kept');
        // A wait that ended (new message / Stop / teardown) also leaves the row
        // pending, but the user skipped nothing — only a real all-skipped reply
        // carries dismissedAt.
        const settledCopy = state.dismissedAt !== undefined
            ? skippedStillAnswerableText(language)
            : waitEndedStillAnswerableText(language);
        try {
            const sender = await this.resolveSender(input.ctx);
            await editQuestionnaireMessage(sender, pending, appendLostEntryNotice(formatTelegramStepPrompt(pending.renderable, pending.currentStepIndex, language), settledCopy), buildTelegramStepKeyboard(pending.renderable, pending.currentStepIndex, language));
        }
        catch (err) {
            logger.warn({ err, requestId: input.requestId }, 'Telegram questionnaire skipped edit failed');
        }
    }
    /** Accepted-and-finished and terminal outcomes close the entry, then edit. */
    async settleTerminalReply(input, pending, language) {
        // The in-memory pending is consumed before the best-effort terminal edit.
        // Only THIS ask is settled: sibling questionnaires of the same chat keep
        // their own step state and stay answerable.
        this.forgetPending(pending);
        this.answerEntries.release({
            target: this.targetOf(pending),
            requestId: input.requestId,
        });
        const deferred = deferredTerminalFor(input.outcome, pending);
        const submitted = input.outcome.status === 'accepted';
        try {
            const sender = await this.resolveSender(input.ctx);
            await editQuestionnaireMessage(sender, pending, submitted
                ? formatTelegramSubmittedText(pending, language)
                : readOnlyTerminalText({
                    title: pending.request.title,
                    language,
                    ...settledTerminalCopy({ outcome: input.outcome, deferred, language }),
                }), { inline_keyboard: [] });
        }
        catch (err) {
            logger.warn({ err, requestId: input.requestId }, 'Telegram questionnaire settle edit failed');
        }
    }
    /**
     * Project a committed `questionnaire.state` onto a rendered questionnaire.
     *
     * Covers the answers this surface never saw: desktop, the runtime's
     * automatic Goal selection, a sync wait that ended, a real TTL expiry.
     * Best-effort and display-only — an edit failure never rolls back a saved
     * answer, never re-injects one, and never resurrects a closed entry. A state
     * for an unknown requestId does nothing, so a late event cannot revive a
     * stale pending.
     */
    async applyQuestionnaireState(input) {
        this.answerEntries.noteState(input.state);
        const pending = this.findPendingByRequestId(input.requestId);
        if (!pending)
            return;
        const language = resolveQuestionnaireDisplayLanguage();
        if (pending.inFlight) {
            this.deferStateToInFlightSubmit(pending, input);
            return;
        }
        if (input.state.status === 'pending') {
            pending.inFlight = false;
            if (isQuestionnaireInterruptedByNewMessage(input.state, input.dismissReason)) {
                await this.makeInterruptedReadOnly(input.requestId, pending, language);
                return;
            }
            if (pending.interruptedSkipped) {
                // Already read-only. A later state that names no reason (the ask_user
                // call's own `sync_wait_finished` publish) must not reopen it.
                return;
            }
            // Still answerable (a v2 skip only sets `dismissedAt`): keep the entry
            // and surface that it no longer waits.
            const projectedCopy = input.state.dismissedAt !== undefined
                ? skippedStillAnswerableText(language)
                : waitEndedStillAnswerableText(language);
            try {
                const sender = await this.resolveSender(this.ctxOf(pending));
                await editQuestionnaireMessage(sender, pending, appendLostEntryNotice(formatTelegramStepPrompt(pending.renderable, pending.currentStepIndex, language), projectedCopy), buildTelegramStepKeyboard(pending.renderable, pending.currentStepIndex, language));
            }
            catch (err) {
                logger.warn({ err, requestId: input.requestId }, 'Telegram questionnaire state edit failed');
            }
            return;
        }
        this.forgetPending(pending);
        this.answerEntries.release({
            target: this.targetOf(pending),
            requestId: input.requestId,
        });
        const text = readOnlyTerminalText({
            title: pending.request.title,
            language,
            ...terminalStateCopy(input.state, input.answeredAutomatically, language),
        });
        try {
            const sender = await this.resolveSender(this.ctxOf(pending));
            await editQuestionnaireMessage(sender, pending, text, { inline_keyboard: [] });
        }
        catch (err) {
            logger.warn({ err, requestId: input.requestId }, 'Telegram questionnaire state edit failed');
        }
        logger.info({ requestId: input.requestId, status: input.state.status }, 'Telegram questionnaire IM answer entry closed by committed state');
    }
    /**
     * Park a committed state this surface cannot project because its OWN submit
     * for the same request is still running.
     *
     * The answered event is published BEFORE the reply is delivered, so the
     * projection always wins that race. Editing here would report the user's own
     * answer as somebody else's and consume the pending the settle still needs,
     * so the terminal state is parked on the pending and the settle renders it.
     * A still-pending state changes nothing here.
     */
    deferStateToInFlightSubmit(pending, input) {
        if (input.state.status !== 'pending') {
            pending.deferredTerminal = {
                state: input.state,
                ...(input.answeredAutomatically !== undefined
                    ? { answeredAutomatically: input.answeredAutomatically }
                    : {}),
            };
        }
        logger.info({
            requestId: pending.requestId,
            status: input.state.status,
            reason: 'local_submit_in_flight',
        }, 'Telegram questionnaire state projection deferred to the in-flight local submit');
    }
    /**
     * A new user message ended the sync wait: this surface can no longer answer
     * the ask, so the message becomes read-only — the skipped tag plus the
     * answer-on-desktop line, with the keyboard removed.
     *
     * The in-memory pending is KEPT on purpose. The row is still `pending`, so a
     * later answer elsewhere or a real TTL expiry must still project onto this
     * exact message; only the IM answer entry is released. A callback that raced
     * the edit is settled by the persisted row, exactly like every other late
     * click — no extra interception is added here.
     */
    async makeInterruptedReadOnly(requestId, pending, language) {
        pending.interruptedSkipped = true;
        this.answerEntries.release({ target: this.targetOf(pending), requestId });
        try {
            const sender = await this.resolveSender(this.ctxOf(pending));
            await editQuestionnaireMessage(sender, pending, readOnlyTerminalText({
                title: pending.request.title,
                language,
                label: interruptedSkippedCardLabel(language),
                prompt: answerOnDesktopText(language),
            }), { inline_keyboard: [] });
        }
        catch (err) {
            logger.warn({ err, requestId }, 'Telegram questionnaire interrupted read-only edit failed');
        }
        logger.info({ requestId, chatId: pending.chatId, reason: 'new_message' }, 'Telegram questionnaire made read-only: a new message interrupted the wait');
    }
    findPendingByRequestId(requestId) {
        for (const byRequest of this.pendingByChat.values()) {
            const pending = byRequest.get(requestId);
            if (pending)
                return pending;
        }
        return undefined;
    }
    /**
     * Which rendered ask of this chat a button belongs to.
     *
     * A full-id button names exactly one questionnaire. A legacy `rid6` button
     * carries only six characters, which two asks of one chat can share, so it is
     * accepted ONLY when it matches exactly one pending here — an ambiguous rid6 is
     * reported as unknown rather than guessed at, because guessing would hand the
     * user's answer to a different questionnaire.
     */
    resolvePending(chatId, decoded) {
        const byRequest = this.pendingByChat.get(chatId);
        if (!byRequest)
            return undefined;
        if (!decoded.legacy) {
            for (const pending of byRequest.values()) {
                if (pending.ridKey === decoded.id)
                    return pending;
            }
            return undefined;
        }
        const matches = [...byRequest.values()].filter((pending) => pending.rid6 === decoded.id);
        return matches.length === 1 ? matches[0] : undefined;
    }
    targetOf(pending) {
        return questionnaireReplyTargetOf({
            platform: 'telegram',
            clientName: pending.clientName,
            chatId: pending.chatId,
            ...(pending.threadId ? { threadId: pending.threadId } : {}),
        });
    }
    ctxOf(pending) {
        return {
            platform: 'telegram',
            chatType: 'p2p',
            chatId: pending.chatId,
            senderId: '',
            clientName: pending.clientName,
            ...(pending.threadId ? { threadId: pending.threadId } : {}),
        };
    }
    /**
     * What the PERSISTED row says about this callback, or null when it is still
     * answerable here.
     *
     * A button names its own questionnaire, so this never asks "is it the newest
     * one" — it asks whether that row is still answerable, and reads the answer
     * from the persisted row rather than the in-memory mirror, because a
     * `questionnaire.state` event is best-effort and may not have arrived.
     *
     * Deliberately separate from the in-memory guards: this one runs BEFORE the
     * recovery restart, so a finished row can never be put back on question 1.
     *
     * A callback this layer cannot place on a pending at all is handled before
     * this runs, by {@link resolveStaleCallback}.
     */
    async classifyPersistedRejection(pending) {
        const verdict = await classifyQuestionnaireAnswerability({
            requestId: pending.requestId,
            ...(this.questionnaireStatePort ? { port: this.questionnaireStatePort } : {}),
            knownState: this.answerEntries.knownState(pending.requestId),
            language: resolveQuestionnaireDisplayLanguage(),
        });
        if (verdict.state)
            this.answerEntries.noteState(verdict.state);
        if (verdict.kind !== 'rejected')
            return null;
        return { reason: verdict.reason, text: verdict.text };
    }
    /**
     * The in-memory guards: a submit that started while this callback was already
     * past the {@link tryHandleReply} in-flight check, or a callback that does not
     * land on the pending's current step and option.
     *
     * None of these says anything about the row, so they stay a bare toast and
     * leave the keyboard exactly as it is — turning the message read-only here
     * would close a questionnaire that is still perfectly answerable.
     */
    classifyMemoryRejection(pending, decoded) {
        const language = resolveQuestionnaireDisplayLanguage();
        if (pending.inFlight)
            return inFlightSubmitText(language);
        return this.classifyStepRejection(pending, decoded, language);
    }
    /**
     * Answer a callback the persisted row refuses: toast, then morph the clicked
     * message into its read-only form in place.
     *
     * The pairing Feishu uses for the same refusal, so a finished row never keeps
     * a live keyboard on either surface. The pending is forgotten and the IM
     * answer entry released before the best-effort edit, exactly like a settled
     * reply — the row is provably finished either way.
     */
    async refuseCallbackAsReadOnly(input) {
        const { active, rejection } = input;
        await answerQuestionnaireCallback(input.sender, input.callbackQueryId, rejection.text);
        this.forgetPending(active);
        this.answerEntries.release({
            target: this.targetOf(active),
            requestId: active.requestId,
        });
        const language = resolveQuestionnaireDisplayLanguage();
        await editQuestionnaireMessage(input.sender, active, readOnlyTerminalText({
            title: active.request.title,
            label: staleReadOnlyLabel(rejection.reason, language),
            prompt: rejection.text,
            language,
        }), { inline_keyboard: [] });
        logger.info({ requestId: active.requestId, chatId: active.chatId, reason: rejection.reason }, 'Telegram questionnaire callback refused by persisted state and made read-only');
    }
    /**
     * The toast line AND the read-only form for a button whose pending render is
     * gone.
     *
     * A full-id button names exactly one questionnaire, so the persisted row can
     * be read and a still-pending ask gets the "answer it on desktop" line. A
     * legacy `rid6` names six characters two asks of a chat can share, so it is
     * never guessed at and gets the line that promises nothing about the state.
     *
     * `canAnswerHere: false` is the whole point of this path: the process that
     * rendered the button is gone, so a still-pending row is refused with the
     * "answer it on desktop" line rather than being called answerable here.
     */
    async resolveStaleCallback(decoded) {
        const language = resolveQuestionnaireDisplayLanguage();
        const requestId = requestIdOfTelegramCallback(decoded);
        if (!requestId)
            return staleReadOnly('unknown', language);
        const verdict = await classifyQuestionnaireAnswerability({
            requestId,
            ...(this.questionnaireStatePort ? { port: this.questionnaireStatePort } : {}),
            knownState: this.answerEntries.knownState(requestId),
            language,
            canAnswerHere: false,
        });
        if (verdict.kind !== 'rejected') {
            return staleReadOnly('unknown', language, { requestId });
        }
        return staleReadOnly(verdict.reason, language, { requestId, prompt: verdict.text });
    }
    /**
     * Edit the clicked message into its read-only form, in place.
     *
     * Only a callback that names BOTH the message it lives on and a chat matching
     * this context may be edited: without that pairing there is nothing safe to
     * address, and a mismatched chat would rewrite somebody else's message.
     * Best-effort — a failed edit never costs the user the toast and never throws.
     *
     * No title line: the persisted facts this path reads carry none, exactly like
     * the Feishu card a restart replaces.
     */
    async makeStaleCallbackReadOnly(input) {
        const target = input.clickedMessage;
        if (!input.sender || !target || target.chatId !== input.ctx.chatId)
            return;
        const text = readOnlyTerminalText({
            title: undefined,
            label: input.stale.label,
            prompt: input.stale.prompt,
            language: resolveQuestionnaireDisplayLanguage(),
        });
        const logFields = {
            ...(input.stale.requestId ? { requestId: input.stale.requestId } : {}),
            reason: input.stale.reason,
            chatId: target.chatId,
            messageId: target.messageId,
        };
        try {
            await input.sender.sender.editMessageText(target.chatId, target.messageId, text, {
                inline_keyboard: [],
            });
        }
        catch (err) {
            logger.warn({ err, ...logFields }, 'Telegram questionnaire stale button read-only edit failed');
            return;
        }
        logger.info(logFields, 'Telegram questionnaire stale button made read-only');
    }
    /** Does the callback map onto the pending's current step and option? */
    classifyStepRejection(pending, decoded, language) {
        if (decoded.stepIndex !== pending.currentStepIndex) {
            return localizedCopy(language, '请按当前题目作答', 'Please answer the current question');
        }
        const step = pending.request.steps[decoded.stepIndex];
        if (!step)
            return localizedCopy(language, '这个选项不可用', 'That option is unavailable');
        if (decoded.optionIndex === null) {
            return localizedCopy(language, 'Telegram 暂不支持 Others，请选择上方选项', 'Telegram does not support Others yet — please pick an option above');
        }
        if (!step.options[decoded.optionIndex]) {
            return localizedCopy(language, '这个选项不可用', 'That option is unavailable');
        }
        return null;
    }
}
/**
 * Learn the ask message's id from the click that reached it.
 *
 * A pending rebuilt by restart recovery has no message id — the process that
 * sent the message is gone — and the `callback_query` is the first place that
 * names it. Only a click on THIS chat's message may fill it in, and only when
 * the id is still unknown, so an already-known id can never be redirected.
 */
function adoptClickedMessageId(pending, clickedMessage, chatId) {
    if (pending.messageId !== undefined)
        return;
    if (!clickedMessage || clickedMessage.chatId !== chatId)
        return;
    pending.messageId = clickedMessage.messageId;
}
/** Pick the localized variant; keeps the guard ladders free of ternaries. */
function localizedCopy(language, zh, en) {
    return language === 'zh' ? zh : en;
}
/**
 * The toast for a click that lands while this surface's own submit is running.
 *
 * @internal Exported so the guard suite asserts against this copy instead of
 * re-spelling it; production callers go through the reply handler.
 */
export function inFlightSubmitText(language) {
    return localizedCopy(language, '正在提交，请稍候', 'Submitting, please wait');
}
/**
 * The questionnaire a full-id button names, or `undefined` for a legacy `rid6`.
 *
 * `id` travels with the `ask_` prefix stripped (see
 * {@link telegramQuestionnaireRidKey}), so the prefix is put back to read the
 * row. A legacy id is six characters two asks of one chat can share, so it is
 * never reconstructed — guessing would read some other questionnaire's state.
 */
function requestIdOfTelegramCallback(decoded) {
    if (decoded.legacy)
        return undefined;
    return decoded.id.startsWith('ask_') ? decoded.id : `ask_${decoded.id}`;
}
async function authorizeTelegramQuestionnaireCallback(input) {
    if (!input.authorize)
        return undefined;
    const requestId = input.pending?.requestId ?? requestIdOfTelegramCallback(input.decoded);
    const sessionId = input.pending?.request.requester?.sessionId;
    const verdict = await input.authorize({
        ctx: input.ctx,
        ...(requestId ? { requestId } : {}),
        ...(sessionId ? { sessionId } : {}),
    });
    return verdict.allowed ? undefined : verdict;
}
async function answerQuestionnaireCallback(resolved, callbackQueryId, text) {
    if (!resolved || !callbackQueryId)
        return;
    try {
        await resolved.sender.answerCallbackQuery(callbackQueryId, { text });
    }
    catch (err) {
        logger.warn({ err }, 'Telegram answerCallbackQuery failed');
    }
}
async function editQuestionnaireMessage(resolved, pending, text, replyMarkup) {
    if (!resolved || pending.messageId === undefined)
        return;
    try {
        await resolved.sender.editMessageText(resolved.chatId, pending.messageId, text, replyMarkup);
    }
    catch (err) {
        logger.warn({ err, chatId: resolved.chatId, messageId: pending.messageId }, 'Telegram editMessageText failed');
    }
}
function nextUnansweredStepIndex(pending, startIndex) {
    for (let index = Math.max(0, startIndex); index < pending.request.steps.length; index += 1) {
        const step = pending.request.steps[index];
        if (!step)
            continue;
        if (!pending.answers.has(step.id))
            return index;
    }
    return null;
}
function orderedAnswers(pending) {
    const answers = [];
    for (const step of pending.request.steps) {
        const answer = pending.answers.get(step.id);
        if (answer)
            answers.push(answer);
    }
    return answers;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Decode the questionnaire callback_query, or null for unrelated updates.
 *
 * `clickedMessage` is the message the button lives on, which every real Telegram
 * `callback_query` carries. It is what lets a button whose pending render is gone
 * still be turned read-only in place; an update that omits either half leaves it
 * absent, and the caller then only answers the toast.
 */
function readQuestionnaireCallback(raw) {
    const record = isRecord(raw) ? raw : {};
    const update = isRecord(record.update) ? record.update : record;
    const callbackQuery = isRecord(update.callback_query) ? update.callback_query : undefined;
    if (!callbackQuery || typeof callbackQuery.data !== 'string')
        return null;
    const decoded = decodeTelegramQuestionnaireCallback(callbackQuery.data);
    if (!decoded)
        return null;
    const clickedMessage = readClickedMessage(callbackQuery.message);
    return {
        decoded,
        callbackQueryId: typeof callbackQuery.id === 'string' ? callbackQuery.id : undefined,
        ...(clickedMessage ? { clickedMessage } : {}),
    };
}
/**
 * The clicked message's chat and id, or `undefined` when the update names
 * neither.
 *
 * Telegram sends `chat.id` as an integer while the channel context carries every
 * chat id as a string, so it is normalized here for the caller's equality check.
 */
function readClickedMessage(message) {
    if (!isRecord(message))
        return undefined;
    const messageId = message.message_id;
    if (typeof messageId !== 'number' || !Number.isFinite(messageId))
        return undefined;
    const chat = message.chat;
    if (!isRecord(chat))
        return undefined;
    const chatId = chat.id;
    if (typeof chatId === 'number') {
        return Number.isFinite(chatId) ? { chatId: String(chatId), messageId } : undefined;
    }
    return typeof chatId === 'string' ? { chatId, messageId } : undefined;
}
//# sourceMappingURL=telegram-questionnaire-runtime.js.map