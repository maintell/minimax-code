import { isQuestionnaireInterruptedByNewMessage, } from '../../../interaction/questionnaire-contracts.js';
import { questionnaireAnswerRejectionReason } from '../../../interaction/questionnaire-display.js';
import { buildQuestionnaireInterruptedSkippedCard, buildQuestionnaireRejectionCard, } from './feishu-card.js';
import { resolveFeishuCardBotName } from './feishu-card-header.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
/**
 * Project a committed `questionnaire.state` onto a rendered card.
 *
 * Covers the answers this card never saw: desktop, the runtime's automatic Goal
 * selection, a sync wait that ended, a real TTL expiry. Narrow by contract —
 * `requestId` + state, no chat target.
 *
 * Best-effort and display-only: a PATCH failure never rolls back a saved answer,
 * never re-injects one, and never resurrects a closed entry. A state for an
 * unknown requestId does nothing, so a late event cannot revive a stale
 * pending.
 *
 * Every registered Feishu adapter receives every state event while the pending
 * map and the answer-entry registry are shared, so the card is consumed ONLY
 * once it has actually been morphed: a bot that cannot patch another bot's
 * message leaves the pending entry and the IM answer entry untouched, and the
 * bot that rendered the card still gets its turn in the same fan-out.
 */
export async function applyFeishuQuestionnaireState(input) {
    const interaction = input.interaction;
    if (!interaction)
        return;
    // The registry is shared by every adapter, so mirroring a committed fact is
    // correct no matter which bot observed the event.
    interaction.answerEntries.noteState(input.state);
    const pending = interaction.pendingQuestionnaires.get(input.requestId);
    if (!pending)
        return;
    if (!ownsRenderedCard(input.clientName, pending)) {
        logger.info({
            requestId: input.requestId,
            clientName: input.clientName,
            pendingClientName: pending.clientName,
            reason: 'foreign_client',
        }, 'Feishu questionnaire state projection skipped: card belongs to another client');
        return;
    }
    if (pending.inFlight) {
        // This card's own submit is still running, and the answered event is
        // published BEFORE the reply is delivered, so the projection always wins the
        // race. PATCHing here would flash "answered elsewhere" over the user's own
        // submit and consume the pending the settle still needs, so the terminal
        // state is parked on the pending and the settle renders it.
        if (input.state.status !== 'pending') {
            pending.deferredTerminal = {
                state: input.state,
                ...(input.answeredAutomatically !== undefined
                    ? { answeredAutomatically: input.answeredAutomatically }
                    : {}),
            };
        }
        logger.info({ requestId: input.requestId, status: input.state.status, reason: 'local_submit_in_flight' }, 'Feishu questionnaire state projection deferred to the in-flight local submit');
        return;
    }
    if (input.state.status === 'pending') {
        if (isQuestionnaireInterruptedByNewMessage(input.state, input.dismissReason)) {
            await makeInterruptedCardReadOnly(input, pending);
            return;
        }
        // Still answerable (a v2 skip only sets `dismissedAt`): keep the live form
        // and the IM answer entry. Nothing to morph — the card must stay
        // submittable. A manual skip and an async countdown collapse land here, so
        // an async card stays answerable after Desktop folds it away.
        //
        // That holds only WITHIN this process: restart recovery refuses a row that
        // carries `dismissedAt`, so after a restart the same card is read-only and
        // the questionnaire can only be answered on desktop.
        return;
    }
    await projectTerminalState(input, interaction, pending);
}
/**
 * Take a finished row's live form away and close its entry.
 *
 * A recovery-rebuilt entry has no message id yet, so there is no card to morph
 * — but the row IS finished, so the entry must still close. Leaving it open
 * would let a later click on the old card submit against a terminal row through
 * the in-memory path instead of the read-only one.
 *
 * A card that COULD be addressed but could not be morphed is still a live form,
 * so its pending entry and IM answer entry stay: the click path then answers
 * with what the questionnaire service knows instead of silently ignoring the
 * submit.
 */
async function projectTerminalState(input, interaction, pending) {
    if (!pending.messageId) {
        interaction.pendingQuestionnaires.delete(input.requestId);
        interaction.answerEntries.release({ target: pending.replyTarget, requestId: input.requestId });
        logger.info({ requestId: input.requestId, status: input.state.status, reason: 'missing_message_id' }, 'Feishu questionnaire recovered entry closed without a card patch');
        return;
    }
    const morphed = await patchStateCard({
        patchCard: input.patchCard,
        messageId: pending.messageId,
        card: terminalStateCard(input.state, pending.request, input.answeredAutomatically, pendingCardBotName(pending, input.botName)),
        requestId: input.requestId,
        status: input.state.status,
    });
    if (!morphed)
        return;
    interaction.pendingQuestionnaires.delete(input.requestId);
    interaction.answerEntries.release({
        target: pending.replyTarget,
        requestId: input.requestId,
    });
}
/**
 * A new user message ended the sync wait: morph the live form into the
 * read-only "skipped, answer it on desktop" card.
 *
 * The pending entry and the IM answer entry are deliberately KEPT. The row is
 * still `pending`, so a later answer elsewhere or a real TTL expiry must still
 * project onto this very card — dropping the mapping would strand it as a
 * read-only card that never updates. A click that raced the morph is settled by
 * the persisted row, exactly like every other late click; no extra interception
 * is added here.
 *
 * A card that could not be morphed stays a live form, which is the
 * pre-existing best-effort rule: the service stays authoritative.
 */
async function makeInterruptedCardReadOnly(input, pending) {
    const morphed = await patchStateCard({
        patchCard: input.patchCard,
        messageId: pending.messageId,
        card: buildQuestionnaireInterruptedSkippedCard(pending.request, pendingCardBotName(pending, input.botName)),
        requestId: input.requestId,
        status: input.state.status,
    });
    if (!morphed)
        return;
    logger.info({ requestId: input.requestId, reason: 'new_message' }, 'Feishu questionnaire card made read-only: a new message interrupted the wait');
}
/**
 * The read-only card a committed terminal state morphs the live form into.
 *
 * The reason comes from the ONE classifier every surface shares
 * ({@link questionnaireAnswerRejectionReason}) and the card from the ONE mapper
 * every Feishu refusal shares ({@link buildQuestionnaireRejectionCard}), so this
 * card and the Telegram message can never disagree. Only `expired` may render
 * the expired card; a superseded / dismissed row gets the card that promises
 * nothing about the state, because nothing here proves a TTL.
 */
function terminalStateCard(state, request, answeredAutomatically, botName) {
    const reason = questionnaireAnswerRejectionReason({ state, answeredAutomatically }) ?? 'stale';
    return buildQuestionnaireRejectionCard(reason, request, botName);
}
function pendingCardBotName(pending, botName) {
    return resolveFeishuCardBotName({
        botName,
        clientName: pending.clientName,
        agentName: pending.request.requester?.agentName,
    });
}
/**
 * Does `clientName` own the card this pending entry describes?
 *
 * An absent `clientName` means the caller did not identify itself, which keeps
 * the pre-existing behaviour; a card whose rendering client is unknown is never
 * claimed by an identified caller.
 */
function ownsRenderedCard(clientName, pending) {
    if (clientName === undefined)
        return true;
    return pending.clientName === clientName;
}
/**
 * Card morphs are best-effort: a failure must not surface as a delivery error,
 * and the questionnaire service stays authoritative.
 */
async function patchStateCard(scope) {
    if (!scope.messageId) {
        logger.info({ requestId: scope.requestId, status: scope.status, reason: 'missing_message_id' }, 'Feishu questionnaire state card patch skipped');
        return false;
    }
    try {
        await scope.patchCard(scope.messageId, scope.card);
        return true;
    }
    catch (err) {
        logger.warn({ err, requestId: scope.requestId, status: scope.status }, 'Feishu questionnaire state card patch failed');
        return false;
    }
}
//# sourceMappingURL=feishu-questionnaire-state.js.map