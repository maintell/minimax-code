/**
 * Migration copy (MR1) of v1 `channels/adapters/feishu/feishu-card.ts`.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { toRenderableQuestionnaire, decodeQuestionnaireOptionToken, } from '../../../interaction/questionnaire-bridge.js';
import { answeredElsewhereCardLabel, answeredElsewhereText, answerOnDesktopCardLabel, answerOnDesktopText, autoSelectedCardLabel, autoSelectedText, checkOnDesktopCardLabel, checkOnDesktopText, expiredQuestionnaireCardLabel, expiredQuestionnaireText, formatQuestionnaireBehaviorLines, interruptedSkippedCardLabel, questionnaireCardTagText, questionnaireImageLinkText, questionnaireSelectPlaceholder, questionnaireSubmitButtonText, recommendedOptionMarker, resolveQuestionnaireDisplayLanguage, submittedQuestionnaireLabel, } from '../../../interaction/questionnaire-display.js';
import { makeHeader, resolveFeishuCardBotName } from './feishu-card-header.js';
import { QUESTIONNAIRE_OTHER_SUFFIX, } from './feishu-card-form.js';
// Re-exports so call sites can keep importing from `./feishu-card.js` —
// the reply / thinking card builders live in `./feishu-reply-card.ts` and
// the shared header primitive lives in `./feishu-card-header.ts`.
export { buildReplyCard, buildThinkingCard } from './feishu-reply-card.js';
/**
 * Feishu / Lark card spec encoder + webhook helpers.
 *
 * Style is aligned with the historical `feat/im-genui-full-mr` (`im-slice-all`
 * worktree) implementation — we emit a Feishu **Card 2.0 form** card with a
 * `select_static` / `multi_select_static` per step plus a single submit
 * button (`form_action_type: 'submit'`), instead of one button per option.
 * The submit value carries `kind: 'questionnaire_submit'` + `requestId` so
 * the host card-action handler can route a `form_value` map back to a
 * structured {@link AskQuestionnaireReplyPayload}.
 *
 * No SDK import here — pure `node:crypto`. This keeps `feishu-card.ts` safe
 * to import from vitest test files without pulling axios/protobufjs in.
 *
 * Architecture-redline note: the historical implementation lived under the
 * IM Gateway in `apps/electron/main/modules/imGateway/questionnaire-card.ts`.
 * This file is the Local Runtime port — the IM Gateway / daemon are NOT
 * brought back, only the card-shape + decode helpers are reused.
 */
// ---------------------------------------------------------------------------
// Constants + types
// ---------------------------------------------------------------------------
// The submit-value constant/type live in `feishu-card-form.ts` (cycle-free
// host, since that file cannot import back from here); re-exported so
// existing callers keep importing them from this encoder module.
export {} from './feishu-card-form.js';
// ---------------------------------------------------------------------------
// String helpers
// ---------------------------------------------------------------------------
function normalizeText(s) {
    return s.replace(/\n/g, ' ').trim();
}
function escapeMarkdownCode(s) {
    return s.replace(/`/g, '\\`');
}
/** Feishu caps a `select_static` / `multi_select_static` option label at 100 chars. */
const FEISHU_OPTION_LABEL_MAX = 100;
function clampOptionLabel(label, maxLength = FEISHU_OPTION_LABEL_MAX) {
    const text = normalizeText(label) || '(empty)';
    return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}
/**
 * Clamp the RAW label first, reserving room for the recommended marker, then
 * append it.
 *
 * Clamping the already-marked label is what used to drop "（推荐）" from a long
 * option: the marker sat past the cut. Reserving its width keeps the marker
 * always visible and still fits the Feishu cap.
 */
function clampRecommendedOptionLabel(label, recommended, language) {
    if (recommended !== true)
        return clampOptionLabel(label);
    const marker = recommendedOptionMarker(language);
    return `${clampOptionLabel(label, FEISHU_OPTION_LABEL_MAX - marker.length)}${marker}`;
}
// ---------------------------------------------------------------------------
// Card encoders
// ---------------------------------------------------------------------------
/**
 * Build a Feishu Card 2.0 form card from an AskQuestionnaireRequest.
 *
 * Layout: one `form` container holding, per step, a question markdown block
 * plus a form element (`select_static` for single, `multi_select_static` for
 * multiple) named by the step id, an always-present `input` named
 * `${stepId}__other` for the "Others..." path, and a trailing submit `button`
 * whose `value` carries `{ kind: 'questionnaire_submit', requestId, sessionId }`.
 *
 * Mirrors `feat/im-genui-full-mr` (`im-slice-all`) shape so the rendered
 * card looks identical to what users saw before the onboard rewrite.
 */
export function buildQuestionnaireCard(questionnaire, botName) {
    const resolvedBotName = resolveFeishuCardBotName({
        botName,
        agentName: questionnaire.requester?.agentName,
    });
    const sessionId = questionnaire.requester?.sessionId ?? '';
    const language = resolveQuestionnaireDisplayLanguage();
    const formElements = [];
    questionnaire.steps.forEach((step, stepIndex) => {
        const headerText = step.header?.trim();
        const questionLines = [`**${stepIndex + 1}. ${escapeMarkdownCode(step.question)}**`];
        if (headerText) {
            questionLines.unshift(`<font color='grey'>${escapeMarkdownCode(headerText)}</font>`);
        }
        if (step.description?.trim()) {
            questionLines.push(`<font color='grey'>${escapeMarkdownCode(step.description.trim())}</font>`);
        }
        formElements.push({ tag: 'markdown', content: questionLines.join('\n') });
        if (step.image?.src) {
            const linkText = step.image.alt?.trim() || questionnaireImageLinkText(language);
            formElements.push({
                tag: 'markdown',
                content: `[${linkText}](${step.image.src})`,
            });
        }
        const options = step.options.map((opt) => ({
            text: {
                tag: 'plain_text',
                // Display-only marker; it never authorizes an automatic answer.
                content: clampRecommendedOptionLabel(opt.label, opt.recommended, language),
            },
            value: opt.id,
        }));
        if (options.length > 0) {
            const selectTag = step.selectionMode === 'multiple' ? 'multi_select_static' : 'select_static';
            formElements.push({
                tag: selectTag,
                name: step.id,
                placeholder: {
                    tag: 'plain_text',
                    content: questionnaireSelectPlaceholder(step.selectionMode === 'multiple', language),
                },
                options,
            });
        }
        // "Others..." free-text input is always available per schema invariant.
        formElements.push({
            tag: 'input',
            name: `${step.id}${QUESTIONNAIRE_OTHER_SUFFIX}`,
            placeholder: { tag: 'plain_text', content: step.otherPlaceholder },
        });
    });
    // Static statements only: what the runtime will do, plus the absolute
    // deadline of a Goal auto-selection. Never a remaining-seconds countdown, and
    // an automatic selection is never described as an approval.
    const behavior = formatQuestionnaireBehaviorLines(toRenderableQuestionnaire(questionnaire), language);
    if (behavior.length > 0) {
        formElements.push({
            tag: 'markdown',
            content: behavior
                .map((line) => `<font color='grey'>${escapeMarkdownCode(line)}</font>`)
                .join('\n'),
        });
    }
    const submitValue = {
        kind: 'questionnaire_submit',
        requestId: questionnaire.id,
        sessionId,
    };
    formElements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: questionnaireSubmitButtonText(language) },
        type: 'primary',
        form_action_type: 'submit',
        name: 'questionnaire_submit_btn',
        behaviors: [{ type: 'callback', value: submitValue }],
        value: submitValue,
    });
    return {
        schema: '2.0',
        config: { wide_screen_mode: true, update_multi: true },
        header: makeHeader({
            title: resolvedBotName,
            subtitle: 'ask',
            template: 'turquoise',
            icon: 'chat_outlined',
            tagText: questionnaireCardTagText(language),
            tagColor: 'turquoise',
        }),
        body: {
            elements: [
                {
                    tag: 'form',
                    name: 'questionnaire_form',
                    elements: formElements,
                },
            ],
        },
    };
}
/**
 * Read-only "已提交" card that replaces the questionnaire after the user
 * answers. Deliberately contains NO form container and NO buttons, so it can
 * never be re-submitted.
 */
export function buildQuestionnaireSubmittedCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire.requester?.agentName }),
        tagText: submittedQuestionnaireLabel(),
        tagColor: 'green',
        template: 'green',
        icon: 'succeed_filled',
        bodyPrefix: '✅ ',
        body: submittedQuestionnaireLabel(),
    });
}
/**
 * Read-only card for a questionnaire a HUMAN answered somewhere this card never
 * saw — desktop, or another IM chat.
 *
 * The runtime's automatic Goal selection is a different fact and renders
 * {@link buildQuestionnaireAutoSelectedCard}; neither may borrow the other's
 * wording, and neither may claim an approval. No form container and no buttons,
 * so it can never be re-submitted.
 *
 * The request is optional because this card renders no part of it: a card that
 * outlived the process that rendered it has only a requestId, and must still
 * morph into exactly this card.
 */
export function buildQuestionnaireAnsweredCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire?.requester?.agentName }),
        tagText: answeredElsewhereCardLabel(),
        tagColor: 'green',
        template: 'green',
        icon: 'succeed_filled',
        body: answeredElsewhereText(),
    });
}
/**
 * Read-only card for the runtime's automatic Goal selection — the recommended
 * options were adopted at the deadline and nobody answered.
 *
 * Deliberately NOT the answered-elsewhere card: calling it an answer from
 * another surface, or an approval, would claim a human decision that never
 * happened. Grey rather than green for the same reason.
 */
function buildQuestionnaireAutoSelectedCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire?.requester?.agentName }),
        tagText: autoSelectedCardLabel(),
        tagColor: 'grey',
        template: 'grey',
        body: autoSelectedText(),
    });
}
/**
 * Read-only card for a questionnaire a new user message interrupted: the sync
 * wait ended because the user sent a message instead of answering, which counts
 * as a skip.
 *
 * Reuses the answer-on-desktop body — the row really is still pending and
 * answerable — and adds its own "skipped" tag, so the card does not read as one
 * that merely outlived the process that rendered it
 * ({@link buildQuestionnaireAnswerOnDesktopCard}). Never says "expired", and no
 * form container or button survives, so it can never be re-submitted.
 */
export function buildQuestionnaireInterruptedSkippedCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire?.requester?.agentName }),
        tagText: interruptedSkippedCardLabel(),
        tagColor: 'grey',
        template: 'grey',
        body: answerOnDesktopText(),
    });
}
/**
 * Read-only card for a questionnaire that is still pending, but that this card
 * can no longer submit — it outlived the process that rendered it.
 *
 * Distinct from {@link buildQuestionnaireStaleCard}: the persisted row really is
 * answerable, so the copy names desktop as where to ANSWER it. It still never
 * says "expired" — nothing here proves a TTL.
 */
function buildQuestionnaireAnswerOnDesktopCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire?.requester?.agentName }),
        tagText: answerOnDesktopCardLabel(),
        tagColor: 'grey',
        template: 'grey',
        body: answerOnDesktopText(),
    });
}
/**
 * Shared shape for every read-only questionnaire card: no form container and no
 * buttons, so none of them can ever be re-submitted.
 *
 * `update_multi: true` is what makes a PATCH / callback replacement actually
 * morph the card (see buildQuestionnaireSubmittedCard).
 */
function buildReadOnlyQuestionnaireCard(input) {
    return {
        schema: '2.0',
        // `update_multi: true` is REQUIRED for Card 2.0 PATCH to apply at all —
        // without it Feishu silently no-ops the morph and the card snaps back to
        // its pre-patch state on the next render tick. Same fix already in place
        // on `buildThinkingCard` / `buildReplyCard` / `buildQuestionnaireCard`.
        config: { wide_screen_mode: true, update_multi: true },
        header: makeHeader({
            title: input.botName,
            subtitle: 'ask',
            template: input.template,
            ...(input.icon ? { icon: input.icon } : {}),
            tagText: input.tagText,
            tagColor: input.tagColor,
        }),
        body: {
            elements: [
                {
                    tag: 'markdown',
                    content: `${input.bodyPrefix ?? ''}**${input.body}**${input.bodySuffix ?? ''}`,
                },
            ],
        },
    };
}
/**
 * Read-only "已过期" card that replaces the questionnaire when a submit arrives
 * after the request was superseded by a newer ask or expired. No form
 * container, no buttons — purely informational.
 *
 * The request is optional: it only contributes the title suffix, and a card that
 * outlived the process that rendered it has no request to read one from.
 */
export function buildQuestionnaireExpiredCard(questionnaire, botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName, agentName: questionnaire?.requester?.agentName }),
        tagText: expiredQuestionnaireCardLabel(),
        tagColor: 'grey',
        template: 'grey',
        bodyPrefix: '⌛ ',
        body: expiredQuestionnaireText(),
        ...(questionnaire?.title
            ? { bodySuffix: ` — ${escapeMarkdownCode(questionnaire.title)}` }
            : {}),
    });
}
/**
 * Read-only card for a questionnaire whose state this layer may not name: any
 * other terminal status, a row that is gone, and a failed read all land here.
 *
 * The body therefore points at desktop as the place to LOOK and promises nothing
 * about being able to answer it — never that it expired, because nothing here
 * proves a TTL. A row that is provably still pending renders
 * {@link buildQuestionnaireAnswerOnDesktopCard} instead.
 */
function buildQuestionnaireStaleCard(botName) {
    return buildReadOnlyQuestionnaireCard({
        botName: resolveFeishuCardBotName({ botName }),
        tagText: checkOnDesktopCardLabel(),
        tagColor: 'grey',
        template: 'grey',
        body: checkOnDesktopText(),
    });
}
/**
 * The read-only card ONE refusal reason morphs a rendered questionnaire into.
 *
 * The single mapper behind every place that has to take a live form away: a
 * card click whose pending render is gone, a submit the persisted row refuses,
 * a terminal state this card's own in-flight submit deferred, and a committed
 * terminal state projection. Four separate mappers is how they drifted — one
 * of them had no card for `stale` / `unknown` at all, so a finished row kept a
 * submittable form while the other three closed it.
 *
 * `stale` and `unknown` share the card that names no state: nothing here proves
 * WHICH terminal status the row reached, so no card may claim one.
 *
 * `request` is optional and only contributes the expired card's title suffix;
 * a card that outlived the process that rendered it has none to read.
 */
export function buildQuestionnaireRejectionCard(reason, request, botName) {
    const resolvedBotName = resolveFeishuCardBotName({
        botName,
        agentName: request?.requester?.agentName,
    });
    if (reason === 'answered')
        return buildQuestionnaireAnsweredCard(request, resolvedBotName);
    if (reason === 'answered-automatically')
        return buildQuestionnaireAutoSelectedCard(request, resolvedBotName);
    if (reason === 'expired')
        return buildQuestionnaireExpiredCard(request, resolvedBotName);
    if (reason === 'answer-on-desktop')
        return buildQuestionnaireAnswerOnDesktopCard(request, resolvedBotName);
    return buildQuestionnaireStaleCard(resolvedBotName);
}
/**
 * Extract a {@link ChannelQuestionnaireOptionToken} from a Feishu card
 * action payload. The decoder is intentionally permissive on the wrapper —
 * Feishu's `value` field can be a JSON-string OR a parsed object; both
 * decode the same way via `decodeQuestionnaireOptionToken`. The Others
 * text comes from either `value.otherText` (preferred) or `action.option`
 * (Feishu input fallback).
 */
export function decodeCardAction(payload) {
    const rawValue = payload.action?.value;
    const valueRecord = isRecord(rawValue) ? rawValue : undefined;
    const tokenCandidate = valueRecord?.token ?? rawValue;
    const token = decodeQuestionnaireOptionToken(tokenCandidate);
    const otherText = pickString(valueRecord?.otherText) ??
        pickString(valueRecord?.other) ??
        pickString(payload.action?.option);
    return {
        token,
        ...(otherText ? { otherText } : {}),
        rawValue,
    };
}
function pickString(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
// ---------------------------------------------------------------------------
// Encrypt payload decoder (standard Feishu AES-256-CBC)
// ---------------------------------------------------------------------------
/**
 * Decrypt a Feishu webhook body that arrived in the encrypted envelope
 * `{ "encrypt": "<base64>" }`. Returns the decoded JSON object, or
 * `undefined` when decryption fails (wrong key, malformed base64, padding
 * mismatch) so the adapter can choose its own response code.
 *
 * Algorithm per Feishu docs:
 *   1. key = sha256(encrypt_key) — 32 bytes.
 *   2. ciphertext = base64-decode(encrypt).
 *   3. iv = ciphertext[0..16], payload = ciphertext[16..].
 *   4. AES-256-CBC decrypt with PKCS#7 padding.
 *   5. JSON.parse the resulting UTF-8 string.
 */
function decryptFeishuEvent(encryptedBase64, encryptKey) {
    if (!encryptedBase64 || !encryptKey)
        return undefined;
    try {
        const key = createHash('sha256').update(encryptKey, 'utf8').digest();
        const cipherBytes = Buffer.from(encryptedBase64, 'base64');
        if (cipherBytes.length <= 16)
            return undefined;
        const iv = cipherBytes.subarray(0, 16);
        const payload = cipherBytes.subarray(16);
        const decipher = createDecipheriv('aes-256-cbc', key, iv);
        const plain = Buffer.concat([decipher.update(payload), decipher.final()]);
        const parsed = JSON.parse(plain.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Unwrap a webhook body that MAY be encrypted. When `body.encrypt` exists
 * AND `encryptKey` is configured, decrypt; otherwise pass through. This is
 * the single entry point adapters call before forwarding the body to
 * `parseLocalFeishuEvent` so the rest of the pipeline can stay
 * encryption-agnostic.
 */
export function unwrapMaybeEncryptedFeishuEvent(body, encryptKey) {
    const encrypted = typeof body.encrypt === 'string' ? body.encrypt : undefined;
    if (!encrypted)
        return body;
    if (!encryptKey)
        return undefined;
    return decryptFeishuEvent(encrypted, encryptKey);
}
// ---------------------------------------------------------------------------
// Card 2.0 form-submit decoder (split into feishu-card-form.ts)
// ---------------------------------------------------------------------------
export { extractFormValue, extractQuestionnaireSubmitValue, mapFormValueToAnswers, } from './feishu-card-form.js';
//# sourceMappingURL=feishu-card.js.map