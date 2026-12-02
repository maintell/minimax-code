import { restoreAnswerEntryFromRow } from '../../../interaction/questionnaire-answer-entry-recovery.js';
import { toRenderableQuestionnaire } from '../../../interaction/questionnaire-bridge.js';
import { telegramQuestionnaireLegacyRid, telegramQuestionnaireRidKey, } from './telegram-questionnaire.js';
/**
 * Rebuild the pending for a questionnaire this chat already has on screen.
 *
 * A cold start never re-asks a question the user already saw, so nothing goes
 * out here — the rendered message stays exactly as it was. What is rebuilt is
 * the bookkeeping a `callback_data` click needs to be recorded: without it a
 * button on a still-open ask falls through to the read-only "answer it on
 * desktop" refusal, which is what made an IM-answerable questionnaire
 * unanswerable from IM after a restart.
 *
 * The step accumulator starts EMPTY and `currentStepIndex` at 0, because the
 * answers given before the restart only ever lived in memory. The message id is
 * unknown until the user clicks, so it is left absent and filled in from the
 * clicked callback; every edit path already skips an absent id.
 *
 * WHICH rows may reopen is the registry's decision from the persisted facts
 * (see {@link ImQuestionnaireAnswerEntryRegistry.restoreForRecovery}): still
 * `pending` with no recorded skip. Telegram names its questionnaire in the
 * `callback_data`, so every such row of the target reopens — the same set that
 * was answerable from IM before the restart.
 *
 * Idempotent: replaying the same requestId overwrites the same map slot, so the
 * startup pass, the auth pass and the answer-entry retry converge on one entry.
 */
export async function restoreTelegramQuestionnaireAnswerEntry(input) {
    const renderable = toRenderableQuestionnaire(input.request);
    await restoreAnswerEntryFromRow({
        ctx: input.ctx,
        requestId: input.request.id,
        createdAtSource: renderable,
        nowMs: input.nowMs,
        answerEntries: input.answerEntries,
        port: input.questionnaireStatePort,
        // The auth-context pass replays recovery on every token rotation, so this
        // guard is what keeps a signed-in session from wiping the answers a user has
        // already given on a keyboard that is still on screen.
        hasLive: () => input.hasLivePending(input.ctx.chatId, input.request.id),
        remember: ({ target, createdAt }) => {
            input.remember({
                requestId: input.request.id,
                ridKey: telegramQuestionnaireRidKey(input.request.id),
                rid6: telegramQuestionnaireLegacyRid(input.request.id),
                chatId: input.ctx.chatId,
                clientName: input.ctx.clientName,
                ...(target.threadId ? { threadId: target.threadId } : {}),
                request: input.request,
                renderable,
                currentStepIndex: 0,
                answers: new Map(),
                createdAt,
                recovered: true,
            });
        },
        log: {
            kept: 'Telegram questionnaire recovery kept the live IM answer entry',
            denied: 'Telegram questionnaire recovery kept no IM answer entry',
            restored: 'Telegram questionnaire IM answer entry restored',
        },
    });
}
//# sourceMappingURL=telegram-questionnaire-recovery.js.map