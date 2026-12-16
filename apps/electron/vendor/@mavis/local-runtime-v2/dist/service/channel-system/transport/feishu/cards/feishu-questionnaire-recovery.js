import { restoreAnswerEntryFromRow } from '../../../interaction/questionnaire-answer-entry-recovery.js';
/**
 * Rebuild the pending for a card this chat already has on screen.
 *
 * A cold start never re-asks a question the user already saw, so nothing goes
 * out here — the old card stays exactly as it was rendered. What is rebuilt is
 * the bookkeeping the card-action handler needs to accept a submit: without it,
 * a click on a still-open card falls through to the "answer it on desktop"
 * refusal, which is what made an IM-answerable questionnaire unanswerable from
 * IM after a restart.
 *
 * The pending carries no `messageId`: the process that rendered the card is
 * gone, so the id is unknown until the user clicks and the callback names it.
 * Every card-morph path skips its PATCH while it is absent, and a terminal row
 * still closes the entry.
 *
 * WHICH rows may reopen is the registry's decision from the persisted facts
 * (see {@link ImQuestionnaireAnswerEntryRegistry.restoreForRecovery}): still
 * `pending` with no recorded skip. Feishu names its questionnaire in the click,
 * so every such row of the target reopens — the same set that was answerable
 * from IM before the restart.
 *
 * Idempotent: replaying the same requestId overwrites the same map slot, so the
 * startup pass, the auth pass and the answer-entry retry converge on one entry.
 */
export async function restoreFeishuQuestionnaireAnswerEntry(input) {
    const { interaction } = input;
    if (!interaction)
        return;
    await restoreAnswerEntryFromRow({
        ctx: input.ctx,
        requestId: input.request.id,
        createdAtSource: input.request,
        nowMs: Date.now,
        answerEntries: interaction.answerEntries,
        port: interaction.questionnaireStatePort,
        // A live pending in THIS process is the entry the rendered card is actually
        // answered through: it carries the message id, the in-flight flag and any
        // deferred terminal projection. Rebuilding it from the persisted row would
        // drop all three, and the auth-context pass replays recovery on every token
        // rotation — so a signed-in desktop session could silently un-hook a card
        // that is still perfectly answerable.
        hasLive: () => interaction.pendingQuestionnaires.has(input.request.id),
        remember: ({ target, createdAt }) => {
            interaction.pendingQuestionnaires.set(input.request.id, {
                request: input.request,
                clientName: input.clientName,
                chatId: input.ctx.chatId,
                ...(input.ctx.chatType ? { chatType: input.ctx.chatType } : {}),
                createdAtMs: createdAt,
                replyTarget: target,
            });
        },
        log: {
            kept: 'Feishu questionnaire recovery kept the live IM answer entry',
            denied: 'Feishu questionnaire recovery kept no IM answer entry',
            restored: 'Feishu questionnaire IM answer entry restored',
        },
    });
}
//# sourceMappingURL=feishu-questionnaire-recovery.js.map