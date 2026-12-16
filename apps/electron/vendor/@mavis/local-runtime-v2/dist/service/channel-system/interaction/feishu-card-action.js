import { json } from '../delivery/legacy-http/http-helpers.js';
import { isChannelEnglishLocale } from '../delivery/receipt-locale.js';
import { feishuClientId } from '../transport/feishu/feishu-store.js';
import { buildQuestionnaireAnsweredCard, buildQuestionnaireExpiredCard, buildQuestionnaireRejectionCard, buildQuestionnaireSubmittedCard, decodeCardAction, extractFormValue, extractQuestionnaireSubmitValue, mapFormValueToAnswers, } from '../transport/feishu/cards/feishu-card.js';
import { acceptedReplyKeepsAnswerEntry, } from './questionnaire-contracts.js';
import { answeredElsewhereText, checkOnDesktopText, classifyQuestionnaireAnswerability, questionnaireAnswerRejectionReason, questionnaireRejectionText, resolveQuestionnaireDisplayLanguage, skippedStillAnswerableText, submittedQuestionnaireLabel, unauthorizedInteractiveActionText, } from './questionnaire-display.js';
import { resolveFeishuCardBotName } from '../transport/feishu/cards/feishu-card-header.js';
import { buildPermissionResolvedCard, extractPermissionActionValue, } from '../transport/feishu/cards/feishu-permission-card.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
export function createFeishuCardActionHandler(input) {
    return async (body, source) => {
        const rawBody = normalizeCardBody(body);
        const payload = (rawBody.action && typeof rawBody.action === 'object' ? rawBody : { action: rawBody });
        // Dispatch on the button `value.kind` FIRST: a permission card and a
        // questionnaire card share this endpoint but carry disjoint discriminators
        // (`permission_action` vs `questionnaire_submit`), so neither branch can
        // ever eat the other's click.
        const permissionValue = extractPermissionActionValue(rawBody);
        const submitValue = extractQuestionnaireSubmitValue(rawBody);
        // Authorization first: a refused click never reaches either branch.
        const refusal = await refuseUnauthorizedCardAction({
            input,
            rawBody,
            source,
            permissionValue,
            submitValue,
        });
        if (refusal)
            return refusal;
        if (permissionValue)
            return handlePermissionAction({ ...input, rawBody, payload, permissionValue });
        if (submitValue)
            return handleFormSubmit({ ...input, rawBody, payload, submitValue });
        const decoded = decodeCardAction(payload);
        if (!decoded.token)
            return json({ ok: true, ignored: true, reason: 'no-questionnaire-token' });
        if (!input.getAdapter()) {
            return json({ ok: false, error: 'feishu adapter not registered', code: 'FEISHU_ADAPTER_MISSING' }, { status: 503 });
        }
        const reply = input.questionnaireBridge.buildReply({
            requestId: decoded.token.r,
            answers: [
                {
                    stepId: decoded.token.s,
                    selectedOptionIds: decoded.token.o === null ? [] : [decoded.token.o],
                    selectedOther: decoded.token.o === null,
                    ...(decoded.otherText ? { otherText: decoded.otherText } : {}),
                },
            ],
        });
        await input.questionnaireBridge.submit({
            ctx: legacyPayloadContext(payload, input.feishuPlatformAdapter.clientName),
            reply,
        });
        input.metrics?.incr('channel_ask_user_total', { channel: 'feishu', phase: 'replied' });
        return json({ ok: true, requestId: decoded.token.r });
    };
}
/**
 * Authorize a card click before dispatch and build the response when it is
 * refused; `undefined` means the click may proceed.
 *
 * A questionnaire submit whose pending render is gone is the one refusal that
 * may ANSWER the user — a restart drops the in-memory pending map and no later
 * layer will ever speak for that click — but it still authorizes nothing: the
 * reply is never submitted and the card is never patched. It is answered only
 * after the SAME gate the in-memory path runs (the coordinator check plus the
 * channel-binding check), with the session resolved from the PERSISTED row
 * instead of the missing pending. A click that gate refuses stays the bare 403
 * it was before this path existed: no toast, no card morph, because answering
 * it would speak for an actor this layer just refused.
 *
 * Every other refusal is a bare 403 for the same reason.
 */
async function refuseUnauthorizedCardAction(scope) {
    const authorization = await authorizePendingCard(scope.input, scope.rawBody, scope.source);
    if (authorization.ok)
        return undefined;
    if (authorization.reason === 'access_control_denied') {
        return accessControlDeniedCardAction(authorization.requestId);
    }
    const { permissionValue, submitValue } = scope;
    if (submitValue && !permissionValue && authorization.reason === 'pending_not_in_memory') {
        const staleGate = await authorizeStaleQuestionnaireCard(scope, submitValue.requestId);
        if (staleGate)
            return staleGate;
        const staleClient = scope.source?.clientName ?? scope.input.feishuPlatformAdapter.clientName;
        return staleQuestionnaireSubmitResponse({
            questionnaireStatePort: scope.input.questionnaireStatePort,
            requestId: submitValue.requestId,
            clientName: scope.source?.clientName,
            botName: resolveActionCardBotName(scope.input.getAdapter(staleClient), staleClient, scope.source ? undefined : scope.input.agentName),
        });
    }
    return unauthorizedCardAction();
}
/** Visible warning toast for an ordinary-Agent access-control denial; keeps pending & card intact. */
function accessControlDeniedCardAction(requestId) {
    return json({
        ok: true,
        ignored: true,
        reason: 'unauthorized',
        ...(requestId ? { requestId } : {}),
        toast: { type: 'warning', content: unauthorizedInteractiveActionText() },
    });
}
function normalizeCardAuthResult(result) {
    if (typeof result === 'boolean') {
        return result
            ? { allowed: true }
            : { allowed: false, kind: 'coordinator', reason: 'unauthorized' };
    }
    return result;
}
/** The pre-existing silent refusal: no toast, no card morph, no reply. */
function unauthorizedCardAction() {
    return json({ ok: false, code: 'CHANNEL_COORDINATOR_CREATOR_REQUIRED' }, { status: 403 });
}
/**
 * Run the in-memory path's authorization for a card whose pending render is
 * gone, with the session resolved from the persisted questionnaire row.
 *
 * The pending map is empty after a restart, so `pendingCardSessionId` has
 * nothing to read; the row is the only trustworthy owner of the session, and a
 * row that cannot be read leaves nothing to authorize — which fails CLOSED
 * rather than speaking for an unverified actor.
 *
 * A host that wires no authorizer has no gate to run, exactly as on the
 * in-memory path, so that case keeps its existing behaviour.
 */
async function authorizeStaleQuestionnaireCard(scope, requestId) {
    const authorize = scope.input.authorizeCardAction;
    const facts = await readStaleCardFacts(scope.input.questionnaireStatePort, requestId);
    const mismatch = rejectStaleCardChatMismatch(scope.rawBody, facts, requestId);
    if (mismatch)
        return mismatch;
    if (!authorize)
        return undefined;
    if (!facts?.sessionId) {
        logger.warn({ requestId, reason: 'session_unresolved' }, 'Feishu questionnaire stale-card authorization refused: no persisted session');
        return unauthorizedCardAction();
    }
    // The WS connection's own client identifies this bot; the chat and operator
    // come from the provider-typed callback, with chatType from the persisted row.
    const clientName = scope.source?.clientName ?? scope.input.feishuPlatformAdapter.clientName;
    const verdict = normalizeCardAuthResult(await authorize({
        ...cardActorContext(scope.rawBody, clientName, facts.chatType ?? 'p2p'),
        feishuWsSource: scope.source,
    }, facts.sessionId));
    if (verdict.allowed)
        return undefined;
    logger.warn({ requestId, clientName, reason: 'not_authorized', kind: verdict.kind }, 'Feishu questionnaire stale-card authorization refused');
    return verdict.kind === 'access_control'
        ? accessControlDeniedCardAction(requestId)
        : unauthorizedCardAction();
}
function rejectStaleCardChatMismatch(rawBody, facts, requestId) {
    const persistedChatId = facts?.chatId?.trim();
    const payloadChatId = nonEmptyPayloadChatId(rawBody.open_chat_id);
    if (!persistedChatId || !payloadChatId || payloadChatId === persistedChatId)
        return undefined;
    logger.warn({ requestId, persistedChatId, payloadChatId, reason: 'chat_id_mismatch' }, 'Feishu questionnaire stale-card submit rejected for persisted chat mismatch');
    return json({ ok: true, ignored: true, reason: 'questionnaire-chat-mismatch', requestId });
}
/** Persisted row facts for a card whose in-memory pending render is gone. */
async function readStaleCardFacts(port, requestId) {
    if (!port)
        return undefined;
    try {
        return await port.getQuestionnaireFacts(requestId);
    }
    catch (err) {
        logger.warn({ err, requestId }, 'Feishu questionnaire stale-card session lookup failed');
        return undefined;
    }
}
/** The requestId a card action names, across both card kinds and legacy tokens. */
function cardActionRequestId(body) {
    return (extractPermissionActionValue(body)?.requestId ??
        extractQuestionnaireSubmitValue(body)?.requestId ??
        decodeCardAction(body).token?.r);
}
/** The session a pending card belongs to, for the host authorizer. */
function pendingCardSessionId(permission, questionnaire) {
    return permission?.renderable.sessionId ?? questionnaire?.request.requester?.sessionId;
}
async function authorizePendingCard(input, body, source) {
    if (!input.authorizeCardAction)
        return { ok: true };
    const requestId = cardActionRequestId(body);
    if (!requestId)
        return { ok: false, reason: 'no_request_id' };
    const permission = input.feishuPendingPermissions.get(requestId);
    const questionnaire = input.feishuPendingQuestionnaires.get(requestId);
    const pending = permission ?? questionnaire;
    if (!pending)
        return { ok: false, reason: 'pending_not_in_memory', requestId };
    if (source && source.clientName !== pending.clientName) {
        return { ok: false, reason: 'client_mismatch', requestId };
    }
    return evaluatePendingCardAuthorizer({
        authorize: input.authorizeCardAction,
        body,
        source,
        pending,
        sessionId: pendingCardSessionId(permission, questionnaire),
        requestId,
    });
}
async function evaluatePendingCardAuthorizer(scope) {
    const { body, pending, requestId } = scope;
    const verdict = normalizeCardAuthResult(await scope.authorize({
        ...cardActorContext(body, pending.clientName, pending.chatType),
        feishuWsSource: scope.source,
    }, scope.sessionId));
    const payloadChatId = nonEmptyPayloadChatId(body.open_chat_id);
    if (payloadChatId && payloadChatId !== pending.chatId) {
        return !verdict.allowed && verdict.kind === 'coordinator'
            ? { ok: false, reason: 'unauthorized', requestId }
            : { ok: true };
    }
    if (verdict.allowed)
        return { ok: true };
    return {
        ok: false,
        reason: verdict.kind === 'access_control' ? 'access_control_denied' : 'unauthorized',
        requestId,
    };
}
/**
 * Answer a questionnaire submit whose pending render is gone.
 *
 * A restart drops the in-memory pending map, so a card sent before it can never
 * be authorized again. The click still has to be answered — it is a real user
 * action on a card this runtime rendered — and a toast is the only thing the
 * Feishu card callback surfaces: `channel-apis.ts` hands any response body that
 * carries `toast` straight back to the WS `card.action.trigger` handler.
 *
 * It authorizes nothing: the reply is never submitted, no pending entry is
 * re-created and the patch API is never called, so answering from a stale card
 * stays impossible. The copy comes from the persisted row, and only `answered` /
 * `expired` may be named.
 */
async function staleQuestionnaireSubmitResponse(scope) {
    const { requestId } = scope;
    const answer = await staleQuestionnaireAnswer(scope.questionnaireStatePort, requestId, scope.botName);
    logger.info({
        requestId,
        // The WS connection's client only: no operator id, no answers and no
        // credentials belong in this line.
        clientName: scope.clientName ?? null,
        reason: 'pending_not_in_memory',
    }, 'Feishu questionnaire submit rejected: card has no pending render');
    return json({
        ok: true,
        ignored: true,
        reason: 'questionnaire-pending-not-in-memory',
        requestId,
        toast: { type: 'info', content: answer.text },
        // Feishu replaces the CLICKED card with this one, so the stale form stops
        // being clickable without a message id and without an in-memory pending.
        // Same `{ type: 'raw', data }` envelope the terminal-submit responses use,
        // carrying the same Card 2.0 JSON `patchCard` sends.
        card: { type: 'raw', data: answer.card },
    });
}
/**
 * The toast line AND the replacement card for a card click with no pending
 * render, both decided by the one classifier from the persisted row.
 *
 * `canAnswerHere: false` is the whole point of this path: the process that
 * rendered the card is gone, so this surface can no longer submit for it. A row
 * that is still `pending` therefore gets the "answer it on desktop" card instead
 * of being called answerable here, and the answered / automatic / expired cards
 * are the ones the committed-state projection renders, so a card that outlived
 * its pending morphs exactly like a live one.
 */
async function staleQuestionnaireAnswer(port, requestId, botName) {
    const verdict = await classifyQuestionnaireAnswerability({
        requestId,
        ...(port ? { port } : {}),
        canAnswerHere: false,
    });
    if (verdict.kind === 'rejected') {
        return { text: verdict.text, card: staleCardFor(verdict.reason, botName) };
    }
    return genericStaleAnswer(botName);
}
/**
 * The read-only card each refusal reason morphs the clicked card into.
 *
 * No request: a card that outlived the process that rendered it has none to
 * read a title from, which is exactly what the shared mapper's optional
 * `request` is for.
 */
function staleCardFor(reason, botName) {
    return buildQuestionnaireRejectionCard(reason, undefined, botName);
}
/** The line and the card that name no state at all. */
function genericStaleAnswer(botName) {
    return {
        text: checkOnDesktopText(),
        card: buildQuestionnaireRejectionCard('unknown', undefined, botName),
    };
}
/** SDK v2 wraps operator/context; keep legacy typed open_id callbacks readable too. */
function normalizeCardBody(body) {
    const event = objectRecord(body.event) ?? body;
    const operator = objectRecord(event.operator);
    const context = objectRecord(event.context);
    return {
        ...event,
        open_id: operator?.open_id ?? event.open_id,
        open_chat_id: context?.open_chat_id ?? event.open_chat_id,
        open_message_id: context?.open_message_id ?? event.open_message_id,
    };
}
/** Provider typed actor/context only: neither user_id nor card action values authenticate a user. */
function cardActorContext(body, clientName, chatType) {
    const event = objectRecord(body.event) ?? body;
    const operator = objectRecord(event.operator);
    const context = objectRecord(event.context);
    const openId = typeof operator?.open_id === 'string' ? operator.open_id : event.open_id;
    const chatId = typeof context?.open_chat_id === 'string' ? context.open_chat_id : event.open_chat_id;
    return {
        platform: 'feishu',
        chatType: chatType || 'p2p',
        clientName,
        chatId: typeof chatId === 'string' ? chatId : '',
        senderId: typeof openId === 'string' ? openId : '',
        feishuSenderOpenId: typeof openId === 'string' ? openId : undefined,
    };
}
function objectRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
/**
 * Shared pending-card lookup for both card kinds: find the requestId-keyed
 * pending render, reject a cross-chat click, and resolve the exact adapter
 * that rendered the card. Returns a terminal Response when the click must be
 * ignored/failed; both outcomes preserve the v1 log lines verbatim.
 */
function resolvePendingCardTarget(input) {
    const { kind, requestId } = input;
    const pending = input.pendingMap.get(requestId);
    logger.info({
        requestId,
        ...input.receivedLog,
        pendingFound: Boolean(pending),
        pendingMsgId: pending?.messageId ?? null,
        pendingCount: input.pendingMap.size,
    }, input.receivedMessage);
    if (!pending) {
        return { response: json({ ok: true, ignored: true, reason: `${kind}-not-pending` }) };
    }
    if (input.payloadChatId && input.payloadChatId !== pending.chatId) {
        logger.warn({
            requestId,
            pendingClientName: pending.clientName,
            pendingChatId: pending.chatId,
            payloadChatId: input.payloadChatId,
            reason: 'chat_id_mismatch',
        }, kind === 'permission'
            ? 'Feishu permission action rejected for pending chat mismatch'
            : 'Feishu questionnaire submit rejected for pending chat mismatch');
        return {
            response: json({ ok: true, ignored: true, reason: `${kind}-chat-mismatch`, requestId }),
        };
    }
    const adapter = input.getAdapter(pending.clientName);
    if (!adapter) {
        logger.warn({ requestId, pendingClientName: pending.clientName, reason: 'adapter_missing' }, kind === 'permission'
            ? 'Feishu permission action adapter missing for pending client'
            : 'Feishu questionnaire submit adapter missing for pending client');
        return {
            response: json({
                ok: false,
                requestId,
                error: 'Feishu adapter is not registered for the originating client',
                code: 'FEISHU_PENDING_ADAPTER_MISSING',
            }, { status: 503 }),
        };
    }
    return { pending, adapter };
}
/**
 * Resolve a permission-card click. The button value already carries
 * `requestId` + `behavior` (decoded at dispatch), so this looks up the
 * `requestId`-keyed pending render, settles the decision through the host
 * `applyPermissionReply` seam (the SAME seam MR-1 wired for Telegram inbound),
 * then PATCHes the card into its terminal state.
 *
 * Consume-once at the Feishu layer: a missing pending → the card was already
 * clicked (or the desktop UI settled it first), so we ignore the duplicate
 * without re-settling. When a pending IS present but the route seam no-ops
 * (desktop-first race, NOT_PENDING treated as idempotent by
 * `applyPermissionReplyFromChannel`), we STILL patch the terminal card so the
 * IM surface never dangles.
 */
async function handlePermissionAction(input) {
    const { requestId, behavior } = input.permissionValue;
    const target = resolvePendingCardTarget({
        kind: 'permission',
        requestId,
        pendingMap: input.feishuPendingPermissions,
        payloadChatId: nonEmptyPayloadChatId(input.payload.open_chat_id),
        getAdapter: input.getAdapter,
        receivedLog: { behavior },
        receivedMessage: 'Feishu permission action received',
    });
    if ('response' in target)
        return target.response;
    const { pending, adapter } = target;
    // Consume-once: drop the pending BEFORE any await so a rapid double-click
    // cannot both settle + double-patch.
    input.feishuPendingPermissions.delete(requestId);
    // The click IS the user decision; count it regardless of settle outcome.
    input.metrics?.incr('channel_permission_ask_total', { channel: 'feishu', phase: 'replied' });
    if (input.applyPermissionReply) {
        try {
            await input.applyPermissionReply({ requestId, behavior });
        }
        catch (err) {
            // Never surface a settle failure as a hard error — the click was real
            // and the card must still reach a terminal state. (The route seam
            // already folds the desktop-first NOT_PENDING race into a no-op.)
            logger.warn({ err, requestId, behavior }, 'Feishu permission applyPermissionReply failed');
        }
    }
    const resolvedCard = buildPermissionResolvedCard(pending.renderable, behavior, input.payload.open_id ?? input.payload.user_id, resolveActionCardBotName(adapter, pending.clientName));
    await patchResolvedCard(adapter, pending.messageId || input.payload.open_message_id, resolvedCard, requestId);
    return json({
        ok: true,
        requestId,
        toast: {
            type: behavior === 'deny' ? 'info' : 'success',
            content: isChannelEnglishLocale() ? 'Processed' : '已处理',
        },
        card: { type: 'raw', data: resolvedCard },
    });
}
async function handleFormSubmit(input) {
    const requestId = input.submitValue.requestId;
    const target = resolvePendingCardTarget({
        kind: 'questionnaire',
        requestId,
        pendingMap: input.feishuPendingQuestionnaires,
        payloadChatId: nonEmptyPayloadChatId(input.payload.open_chat_id),
        getAdapter: input.getAdapter,
        receivedLog: {},
        receivedMessage: 'Feishu questionnaire submit received',
    });
    if ('response' in target)
        return target.response;
    const { pending, adapter } = target;
    adoptClickedMessageId(pending, input.payload.open_message_id, requestId);
    // This card's OWN submit is still running, so the persisted row may already
    // carry that submit's answer. Reading it here would patch an
    // answered-elsewhere card over a form that is about to settle, and which card
    // the user ends up looking at would depend on patch ordering. Answer from
    // memory instead — a bare acknowledgement that patches nothing, so the settle
    // stays the only writer of the final card.
    //
    // The flag lives on the shared pending record, so the committed-state
    // projection can see that this card's own submit is still running.
    if (pending.inFlight) {
        return json({ ok: true, ignored: true, reason: 'questionnaire-in-flight', requestId });
    }
    // A card action names its own questionnaire, so an older card stays
    // answerable: the only thing that can refuse this submit is the persisted row
    // itself. Read it rather than trusting the in-memory mirror — the committed
    // questionnaire.state event is best-effort and may not have arrived.
    const verdict = await classifyQuestionnaireAnswerability({
        requestId,
        ...(input.questionnaireStatePort ? { port: input.questionnaireStatePort } : {}),
        knownState: input.answerEntries.knownState(requestId),
    });
    if (verdict.state)
        input.answerEntries.noteState(verdict.state);
    if (verdict.kind === 'rejected') {
        return rejectUnanswerableSubmit({ adapter, pending, requestId, verdict });
    }
    const built = buildSubmitReply(input, pending, requestId);
    if ('response' in built)
        return built.response;
    const agentName = pending.request.requester?.agentName ?? input.agentName;
    pending.inFlight = true;
    // The submit IS the user reply; count it regardless of downstream outcome.
    input.metrics?.incr('channel_ask_user_total', { channel: 'feishu', phase: 'replied' });
    try {
        await input.questionnaireBridge.submit({
            ctx: legacyPayloadContext(input.payload, adapter.clientName, pending.chatId, pending.chatType),
            reply: built.reply,
        });
        return await settleSubmittedReply({
            input,
            adapter,
            pending,
            requestId,
            agentName,
            reply: built.reply,
        });
    }
    catch (err) {
        logger.error({ err, requestId, pendingClientName: pending.clientName }, 'Feishu questionnaire submission failed unexpectedly');
        pending.inFlight = false;
        return submissionFailureResponse(requestId, err);
    }
}
/**
 * The persisted row refuses this submit.
 *
 * A terminal row's live form is dead, so the card is morphed into the matching
 * read-only card — the same one the committed-state projection renders — and the
 * click is never forwarded anywhere.
 *
 * Every refusal reason now morphs, `stale` and `unknown` included. Those two
 * used to leave the card alone on the grounds that nothing may be claimed about
 * a row this layer could not name — but the replacement card claims nothing
 * either (it only points at desktop), while the card it replaced stayed a
 * submittable form for a row that is provably finished. The other three refusal
 * paths already closed it.
 */
async function rejectUnanswerableSubmit(scope) {
    const { adapter, pending, requestId, verdict } = scope;
    const botName = resolveActionCardBotName(adapter, pending.clientName, pending.request.requester?.agentName);
    const card = buildQuestionnaireRejectionCard(verdict.reason, pending.request, botName);
    await patchSubmittedCard(adapter, pending.messageId, card, requestId);
    logger.info({ requestId, pendingClientName: pending.clientName, reason: verdict.reason }, 'Feishu questionnaire submit rejected by persisted questionnaire state');
    return json({
        ok: true,
        ignored: true,
        reason: `questionnaire-${verdict.reason}`,
        requestId,
        toast: { type: 'info', content: verdict.text },
        card: { type: 'raw', data: card },
    });
}
/** Decode the submitted form into a reply, or the exact v1 failure response. */
function buildSubmitReply(input, pending, requestId) {
    try {
        return {
            reply: input.questionnaireBridge.buildReply({
                requestId,
                answers: mapFormValueToAnswers(pending.request, extractFormValue(input.rawBody)),
            }),
        };
    }
    catch (err) {
        logger.error({ err, requestId, pendingClientName: pending.clientName }, 'Feishu questionnaire reply construction failed');
        return { response: submissionFailureResponse(requestId, err) };
    }
}
/** The shared v1 failure body for a construction or submission failure. */
function submissionFailedToastText() {
    return isChannelEnglishLocale()
        ? 'Submission failed, please try again later'
        : '提交失败，请稍后再试';
}
function submissionFailureResponse(requestId, err) {
    return json({
        ok: false,
        requestId,
        error: err instanceof Error ? err.message : String(err),
        toast: { type: 'error', content: submissionFailedToastText() },
    });
}
/**
 * Settle one submitted reply: drive the host outcome seam, keep the IM answer
 * entry for an all-skipped reply, and consume the pending entry for every
 * finished / terminal outcome.
 */
async function settleSubmittedReply(scope) {
    const { input, adapter, pending, requestId, agentName, reply } = scope;
    const outcome = await resolveSubmitOutcome(input, agentName, requestId, reply);
    pending.inFlight = false;
    // A terminal state this card's own in-flight submit deferred outranks the
    // outcome's own shape — but only when the submit did NOT land. An accepted
    // reply proves this surface's own answer is the one on the row, and the
    // deferred state is then the projection of THAT answer; the row is provably
    // finished either way, so no branch below may hand back a live form.
    const deferred = outcome.status === 'accepted' ? undefined : pending.deferredTerminal;
    if (outcome.status === 'retryable' && !deferred) {
        return json({
            ok: false,
            requestId,
            error: outcome.code ?? 'QUESTIONNAIRE_REPLY_RETRYABLE',
            toast: { type: 'error', content: submissionFailedToastText() },
        });
    }
    if (!deferred && acceptedReplyKeepsAnswerEntry(outcome) && outcome.state) {
        // Every step was skipped: accepted, yet the row stays pending and
        // answerable. `accepted` must NOT close the IM entry — keep both the
        // pending card and the live form so the user can still answer here, and
        // leave the card un-morphed on purpose.
        input.answerEntries.noteState(outcome.state);
        logger.info({ requestId, reason: 'skip_only_reply' }, 'Feishu questionnaire skipped; IM answer entry and form kept');
        return json({
            ok: true,
            requestId,
            skipped: true,
            toast: { type: 'info', content: skippedStillAnswerableText() },
        });
    }
    // Accepted-and-finished and terminal outcomes consume the pending entry
    // before the best-effort Feishu card patch.
    input.feishuPendingQuestionnaires.delete(requestId);
    input.answerEntries.release({ target: pending.replyTarget, requestId });
    return finishAcceptedOrTerminalSubmit({
        adapter,
        pending,
        requestId,
        outcome,
        ...(deferred ? { deferred } : {}),
    });
}
/**
 * Terminal-state completion for an accepted / terminal questionnaire submit:
 * pick the matching card morph, PATCH it best-effort and shape the exact v1
 * response body (toast + raw card).
 */
async function finishAcceptedOrTerminalSubmit(scope) {
    const { adapter, pending, requestId, outcome } = scope;
    const terminal = outcome.status === 'terminal';
    const terminalCode = outcome.status === 'terminal' ? outcome.code : undefined;
    const presentation = settledSubmitPresentation({
        outcome,
        deferred: scope.deferred,
        request: pending.request,
        botName: resolveActionCardBotName(adapter, pending.clientName, pending.request.requester?.agentName),
    });
    await patchSubmittedCard(adapter, pending.messageId, presentation.card, requestId);
    return json({
        ok: true,
        requestId,
        ...(terminal ? { terminal: true, error: terminalCode ?? 'QUESTIONNAIRE_TERMINAL' } : {}),
        toast: {
            type: terminal ? 'info' : 'success',
            content: presentation.toast,
        },
        card: { type: 'raw', data: presentation.card },
    });
}
/**
 * The card and toast a settled submit ends on.
 *
 * Only an `accepted` outcome may claim the user's answer landed. A deferred
 * terminal projection carries the provenance the outcome cannot — answered
 * elsewhere, the runtime's automatic selection, or a real TTL expiry. Without
 * one, `QUESTIONNAIRE_ALREADY_ANSWERED` still proves the row holds an answer
 * this submit did not write (the v2 lifecycle only raises it when the persisted
 * reply DIFFERS, and an identical replay comes back accepted), so it renders
 * the answered-elsewhere card instead of the submitted one.
 */
function settledSubmitPresentation(scope) {
    if (scope.outcome.status === 'accepted') {
        return {
            card: buildQuestionnaireSubmittedCard(scope.request, scope.botName),
            // Same copy as the card's tag and body, so an English runtime can never
            // answer "Submitted" on the card and "已提交" in the toast.
            toast: submittedQuestionnaireLabel(),
        };
    }
    if (scope.deferred) {
        return {
            card: deferredTerminalCard(scope.deferred, scope.request, scope.botName),
            toast: deferredTerminalText(scope.deferred),
        };
    }
    if (scope.outcome.status === 'terminal' &&
        scope.outcome.code === 'QUESTIONNAIRE_ALREADY_ANSWERED') {
        return {
            card: buildQuestionnaireAnsweredCard(scope.request, scope.botName),
            toast: answeredElsewhereText(),
        };
    }
    return {
        card: buildQuestionnaireExpiredCard(scope.request, scope.botName),
        toast: isChannelEnglishLocale()
            ? 'This questionnaire has already been handled or expired'
            : '该问卷已处理或已过期',
    };
}
/**
 * The read-only card a deferred terminal state morphs the live form into.
 *
 * Straight through the ONE mapper ({@link buildQuestionnaireRejectionCard}), so
 * a deferred settle and a click refusal can never disagree about which card a
 * reason earns. Only a real TTL expiry may render the expired card.
 */
function deferredTerminalCard(deferred, request, botName) {
    return buildQuestionnaireRejectionCard(deferredRejectionReason(deferred), request, botName);
}
function resolveActionCardBotName(adapter, clientName, agentName) {
    return resolveFeishuCardBotName({
        botName: adapter?.cardBotName,
        clientName: clientName ?? adapter?.clientName,
        agentName,
    });
}
/** The ONE classifier, so the deferred card and toast cannot disagree. */
function deferredRejectionReason(deferred) {
    return (questionnaireAnswerRejectionReason({
        state: deferred.state,
        answeredAutomatically: deferred.answeredAutomatically,
    }) ?? 'stale');
}
/** The toast line that matches {@link deferredTerminalCard}. */
function deferredTerminalText(deferred) {
    return questionnaireRejectionText(deferredRejectionReason(deferred), resolveQuestionnaireDisplayLanguage());
}
/** Drive the host reply seam; absent seam or void result defaults to accepted. */
async function resolveSubmitOutcome(input, agentName, requestId, reply) {
    if (!input.submitQuestionnaireReply)
        return { status: 'accepted' };
    const resolved = await input.submitQuestionnaireReply({ agentName, requestId, reply });
    return resolved ?? { status: 'accepted' };
}
function legacyPayloadContext(payload, clientName, fallbackChatId = '', chatType = 'p2p') {
    return {
        platform: 'feishu',
        chatType,
        chatId: String(payload.open_chat_id ?? fallbackChatId),
        senderId: String(payload.open_id ?? payload.user_id ?? ''),
        clientName: clientName || feishuClientId('mavis'),
    };
}
function nonEmptyPayloadChatId(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
/**
 * Learn the card's message id from the click that reached it.
 *
 * A pending rebuilt by restart recovery has no message id — the process that
 * rendered the card is gone — and the card-action callback is the first place
 * that names it. Recording it here is what lets the submit's own card morph and
 * every later state projection address the real message.
 *
 * Only fills a gap: a pending that already knows its message id keeps it, so a
 * click whose `open_message_id` disagrees can never redirect a PATCH at another
 * message.
 */
function adoptClickedMessageId(pending, openMessageId, requestId) {
    if (pending.messageId)
        return;
    const messageId = nonEmptyPayloadChatId(openMessageId);
    if (!messageId) {
        logger.warn({ requestId, reason: 'missing_open_message_id' }, 'Feishu questionnaire submit has no message id to patch');
        return;
    }
    pending.messageId = messageId;
}
async function patchSubmittedCard(adapter, messageId, submittedCard, requestId) {
    if (!messageId) {
        logger.warn({ requestId, reason: 'missing_pending_message_id' }, 'Feishu questionnaire submitted card patch skipped');
        return;
    }
    try {
        logger.info({ messageId, requestId }, 'Feishu questionnaire submitted card patch started');
        await adapter.patchCard(messageId, submittedCard);
        logger.info({ messageId }, 'Feishu questionnaire submitted card patch completed');
    }
    catch (err) {
        logger.warn({ err, messageId, requestId }, 'Feishu questionnaire submitted card patch failed');
    }
}
/**
 * PATCH the permission card into its terminal (resolved) state. Best-effort —
 * a missing message id or a transport failure is logged, never thrown, so a
 * failed morph cannot turn a settled permission into an HTTP error.
 */
async function patchResolvedCard(adapter, messageId, resolvedCard, requestId) {
    if (!messageId) {
        logger.warn({ requestId, reason: 'missing_pending_message_id' }, 'Feishu permission resolved card patch skipped');
        return;
    }
    try {
        await adapter.patchCard(messageId, resolvedCard);
        logger.info({ messageId, requestId }, 'Feishu permission resolved card patch completed');
    }
    catch (err) {
        logger.warn({ err, messageId, requestId }, 'Feishu permission resolved card patch failed');
    }
}
//# sourceMappingURL=feishu-card-action.js.map