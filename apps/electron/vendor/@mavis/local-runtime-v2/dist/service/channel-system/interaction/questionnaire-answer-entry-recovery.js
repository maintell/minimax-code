import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { questionnaireAnswerEntryPolicyFor, questionnaireReplyTargetOf, resolveQuestionnaireCreatedAt, } from './questionnaire-answer-entry.js';
/**
 * Reopen (or refuse to reopen) the IM answer entry of one persisted row and
 * rebuild the transport's pending for it.
 *
 * Idempotent: replaying the same requestId overwrites the same pending slot, so
 * the startup pass, the auth pass and the answer-entry retry converge on one
 * entry.
 *
 * `hasLive` is what keeps the auth-context pass — which replays recovery on
 * every token rotation — from wiping an entry this process is still serving: a
 * live pending carries state the persisted row cannot (a Feishu card's message
 * id, a Telegram step accumulator, a WeChat outbound id), and rebuilding it
 * from the row would drop all of it.
 */
export async function restoreAnswerEntryFromRow(input) {
    if (input.hasLive()) {
        logger.info({ requestId: input.requestId, chatId: input.ctx.chatId, reason: 'live_entry_kept' }, input.log.kept);
        return;
    }
    const target = questionnaireReplyTargetOf(input.ctx);
    const createdAt = resolveQuestionnaireCreatedAt(input.createdAtSource, input.nowMs());
    const decision = await input.answerEntries.restoreForRecovery({
        target,
        requestId: input.requestId,
        createdAt,
        policy: questionnaireAnswerEntryPolicyFor(target.platform),
        ...(input.port ? { port: input.port } : {}),
    });
    if (decision.kind === 'denied') {
        logger.info({
            requestId: input.requestId,
            chatId: input.ctx.chatId,
            createdAt,
            reason: decision.reason,
            ...(input.log.deniedFields ?? {}),
        }, input.log.denied);
        return;
    }
    input.remember({ target, createdAt, decision });
    logger.info({ requestId: input.requestId, chatId: input.ctx.chatId, createdAt }, input.log.restored);
}
//# sourceMappingURL=questionnaire-answer-entry-recovery.js.map