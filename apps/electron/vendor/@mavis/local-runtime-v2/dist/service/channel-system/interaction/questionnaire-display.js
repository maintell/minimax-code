import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { isChineseLocale, resolveLocalRuntimeLocale } from '../delivery/receipt-locale.js';
/** Resolved per render, so a runtime locale change is picked up without a restart. */
export function resolveQuestionnaireDisplayLanguage() {
    return isChineseLocale(resolveLocalRuntimeLocale()) ? 'zh' : 'en';
}
/**
 * Absolute `HH:mm` for a Goal auto-select deadline, in the resolved locale.
 *
 * Uses `Intl.DateTimeFormat` rather than a hand-rolled format so the hour
 * cycle and digits follow the same locale as the surrounding copy. The instant
 * is the one captured at creation — never "now + 60 s".
 *
 * @internal Exported only for focused tests.
 */
export function formatQuestionnaireDeadline(expiresAt, language = resolveQuestionnaireDisplayLanguage()) {
    const locale = language === 'zh' ? 'zh-CN' : 'en-US';
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(expiresAt));
}
/**
 * The inline marker itself, without the label.
 *
 * Exported so a transport with a hard option-length cap can reserve room for
 * the marker BEFORE truncating the raw label. Clamping the already-marked label
 * is what silently dropped the marker from a long option.
 */
export function recommendedOptionMarker(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '（推荐）' : ' (recommended)';
}
/** Inline marker for an option the model recommended. Display only. */
export function markRecommendedOptionLabel(label, recommended, language = resolveQuestionnaireDisplayLanguage()) {
    if (recommended !== true)
        return label;
    return `${label}${recommendedOptionMarker(language)}`;
}
// ---------------------------------------------------------------------------
// Form-card chrome: the fixed labels around a rendered questionnaire
// ---------------------------------------------------------------------------
/** Card-header tag and bare title for a questionnaire. */
export function questionnaireCardTagText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '问卷' : 'Questionnaire';
}
/** Label of the submit button that sends the whole form. */
export function questionnaireSubmitButtonText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '提交' : 'Submit';
}
/** Placeholder of a step's option picker, by selection mode. */
export function questionnaireSelectPlaceholder(multiple, language = resolveQuestionnaireDisplayLanguage()) {
    if (language === 'zh')
        return multiple ? '可多选' : '请选择';
    return multiple ? 'Select one or more' : 'Select one';
}
/** Link text for a step's attached image when it carries no alt text. */
export function questionnaireImageLinkText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '配图' : 'Image';
}
/**
 * The static behaviour block appended to every rendered v2 questionnaire.
 *
 * Returns an empty list for a legacy questionnaire (no `responseMode`): its
 * lifecycle copy is unchanged by this work.
 */
export function formatQuestionnaireBehaviorLines(renderable, language = resolveQuestionnaireDisplayLanguage()) {
    const mode = renderable.responseMode;
    if (!mode)
        return [];
    // Goal + `skip`: the runtime adopts the recommended options at an absolute
    // deadline. Stated as an automatic selection, never as an approval.
    if (mode === 'sync' && typeof renderable.expiresAt === 'number') {
        const time = formatQuestionnaireDeadline(renderable.expiresAt, language);
        return [
            language === 'zh'
                ? `若等待至 ${time} 仍未回答，将自动采用标注的推荐项。`
                : `If there is no answer by ${time}, the marked recommended option will be selected automatically.`,
        ];
    }
    if (mode === 'async') {
        return [
            language === 'zh'
                ? '助手会继续处理，你可以稍后回答。不会自动替你选择。'
                : 'The assistant will keep working. You can answer later — nothing will be chosen for you.',
        ];
    }
    // `syncWaiting` missing means UNKNOWN, so only an explicit `false` may claim
    // the wait already ended.
    if (renderable.syncWaiting === false) {
        return [
            language === 'zh'
                ? '等待已结束，你仍可以回答这份问卷。'
                : 'The wait has ended. You can still answer this questionnaire.',
        ];
    }
    return [
        language === 'zh'
            ? '等待你的回答。你也可以发送新消息继续。'
            : 'Waiting for your answer. You can also send a new message to continue.',
    ];
}
/**
 * The sync wait ended (a new message, Stop, or teardown) while the row stayed
 * pending. Distinct from a skip: the user never dismissed anything, so the copy
 * must not claim they did.
 */
export function waitEndedStillAnswerableText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '等待已结束，你仍可以回答这份问卷。'
        : 'The wait has ended. You can still answer this questionnaire.';
}
/**
 * Every step was skipped: the row stays `pending`.
 *
 * Names DESKTOP rather than "later", because that is the one promise that holds
 * on every surface this line reaches. Within the process that rendered it the
 * card / keyboard is still submittable; after a restart recovery refuses a row
 * carrying `dismissedAt` (see
 * {@link ImQuestionnaireAnswerEntryRegistry.restoreForRecovery}), so the old
 * card becomes read-only and desktop is the only place left to answer.
 */
export function skippedStillAnswerableText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '已跳过，仍可在桌面端回答。'
        : 'Skipped. You can still answer it on desktop.';
}
/**
 * A callback / numbered reply this surface cannot place at all: the row is
 * gone, its status is one this layer may not name, or the callback could belong
 * to more than one ask.
 *
 * Nothing is known about the questionnaire, so the copy promises nothing about
 * being able to answer it — it only points at desktop as the place to look.
 */
export function checkOnDesktopText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '请到桌面端查看这份问卷。'
        : 'Please check this questionnaire on desktop.';
}
/**
 * The questionnaire is still pending, but this surface can no longer submit for
 * it — a card or button that outlived the process that rendered it.
 *
 * Distinct from {@link checkOnDesktopText}: the persisted row really is
 * answerable, so the copy may say so and name desktop as where to answer. It
 * still never says "expired" — only a real TTL expiry may.
 */
export function answerOnDesktopText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '请到桌面端回答这份问卷。'
        : 'Please answer this questionnaire on desktop.';
}
/**
 * A recovered Telegram questionnaire was clicked on a later step: the answers
 * given before the restart only ever lived in memory, so the accumulator starts
 * from question 1 again. The clicked message is put back on that step and this
 * is the toast that says why.
 */
export function restartFromFirstQuestionText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '请从第 1 题重新作答。' : 'Please start again from question 1.';
}
/**
 * The one-time notice attached to the next real outbound message of a reply
 * target after one or more of its questionnaires lost the IM answer entry.
 *
 * Describes the lost ENTRY only. It never says the questionnaire expired, and
 * it is only ever emitted for rows that are still answerable — a row that
 * really hit its TTL is dropped from the queue instead (see the entry registry).
 */
export function lostImAnswerEntryNoticeText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '之前的问卷请到桌面端查看并回答。'
        : 'Please open the earlier questionnaire on desktop to view or answer it.';
}
/**
 * A human answered this questionnaire somewhere other than this IM surface —
 * desktop, or another IM chat.
 *
 * States what the committed state plus the persisted reply prove: that it was
 * answered, and that a person answered it. The runtime's automatic Goal
 * selection is a DIFFERENT fact and uses {@link autoSelectedText}; neither may
 * borrow the other's wording.
 */
export function answeredElsewhereText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '当前问卷已在其他端回答完成，请到桌面端查看。'
        : 'This questionnaire has already been answered elsewhere. Check it on desktop.';
}
/**
 * The runtime adopted the recommended options at the Goal auto-select deadline
 * (the persisted reply carries `source: 'automatic_timeout'`).
 *
 * Never described as an answer from another surface and never as an approval:
 * no human chose anything. It is still not an expiry — the row reached
 * `answered`, not its TTL.
 */
export function autoSelectedText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '当前问卷已按推荐项自动选择，请到桌面端查看。'
        : 'The recommended option was selected automatically. Check it on desktop.';
}
/** Short card-header tag for a questionnaire a human answered elsewhere. */
export function answeredElsewhereCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '✅ 已在其他端回答' : '✅ Answered elsewhere';
}
/** Short card-header tag for the runtime's automatic Goal selection. */
export function autoSelectedCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '已自动选择' : 'Auto-selected';
}
/**
 * Short tag for a questionnaire a new user message interrupted: the sync wait
 * ended because the user sent a message instead of answering, which counts as a
 * skip. Paired with {@link answerOnDesktopText}.
 *
 * Distinct from {@link answerOnDesktopCardLabel}, which is for a card that
 * merely outlived the process that rendered it — nothing was skipped there.
 */
export function interruptedSkippedCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '已跳过' : 'Skipped';
}
/** Short card-header tag for a pending row this surface can no longer submit. */
export function answerOnDesktopCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '请在桌面端回答' : 'Answer on desktop';
}
/** Short card-header tag for a row whose state this layer may not name. */
export function checkOnDesktopCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '请在桌面端查看' : 'Check on desktop';
}
/**
 * Attach a one-time lost-entry notice to an outbound body.
 *
 * The notice rides the next REAL outbound message of the reply target — a new
 * questionnaire message may carry it — instead of being sent as its own
 * notification. A body with no text still gets the notice, so a media-only
 * outbound is not a silent place to lose it.
 */
export function appendLostEntryNotice(text, notice) {
    const body = text ?? '';
    if (!notice)
        return body;
    return body.trim() ? `${body}\n\n${notice}` : notice;
}
/** A real TTL expiry. This is the only copy allowed to say "expired". */
export function expiredQuestionnaireText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '问卷已过期。' : 'This questionnaire has expired.';
}
/** Short card-header tag for a real TTL expiry. */
export function expiredQuestionnaireCardLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '已过期' : 'Expired';
}
/**
 * "已提交" — this surface's OWN submit was accepted.
 *
 * One function for all four places that say it, so they cannot drift: the
 * Feishu submit toast, the Feishu submitted card's tag and body, and the
 * Telegram submitted message's first line. A hardcoded toast was the reason an
 * English runtime used to answer "Submitted" on the card and "已提交" in the
 * toast.
 */
export function submittedQuestionnaireLabel(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh' ? '已提交' : 'Submitted';
}
/** Visible refusal copy when a non-whitelisted actor clicks an IM card or inline button. */
export function unauthorizedInteractiveActionText(language = resolveQuestionnaireDisplayLanguage()) {
    return language === 'zh'
        ? '无权限操作该请求'
        : 'You do not have permission to act on this request';
}
/**
 * Classify one questionnaire for an IM answer attempt.
 *
 * `knownState` is the in-memory mirror and is consulted ONLY when the row cannot
 * be read back (no port wired, or the read failed). It never overrides a
 * persisted fact, and a row the port reports as gone is never promised as
 * answerable. A read failure does not refuse the answer either: the
 * questionnaire service stays authoritative and rejects a duplicate downstream,
 * so a transient read error must not cost the user a valid answer.
 *
 * `canAnswerHere: false` is for a surface that has no way to submit for this
 * requestId at all — a card or button that outlived the process that rendered
 * it. A row that is still `pending` is then refused with the "answer it on
 * desktop" line instead of being called answerable, because this surface
 * demonstrably cannot take the answer.
 */
export async function classifyQuestionnaireAnswerability(input) {
    const language = input.language ?? resolveQuestionnaireDisplayLanguage();
    const canAnswerHere = input.canAnswerHere ?? true;
    const facts = await readQuestionnaireFacts(input.requestId, input.port);
    if (facts === 'unreadable') {
        const mirrored = input.knownState;
        // Without a row read there is no proof of an automatic selection, so an
        // answered row falls back to the human line rather than guessing.
        const rejection = mirrored
            ? rejectionForState(mirrored, language, canAnswerHere, false)
            : undefined;
        if (rejection)
            return rejection;
        if (!canAnswerHere)
            return unknownRejection(language);
        return mirrored ? { kind: 'answerable', state: mirrored } : { kind: 'answerable' };
    }
    if (!facts)
        return unknownRejection(language);
    return (rejectionForState(facts.state, language, canAnswerHere, facts.answeredAutomatically === true) ?? {
        kind: 'answerable',
        state: facts.state,
    });
}
/** The row is gone: nothing is known, so nothing may be claimed. */
function unknownRejection(language) {
    return { kind: 'rejected', reason: 'unknown', text: checkOnDesktopText(language) };
}
/**
 * Which refusal reason one committed state maps to, given its provenance.
 *
 * The ONE classification every surface shares — the answerability verdict, the
 * Feishu state card, the Feishu deferred terminal card and the Telegram
 * terminal copy all read it, so the three can never disagree about which line a
 * state earns. `undefined` means the row is answerable here.
 *
 * Only THREE states may be named in copy: `answered` proves it was answered,
 * `answeredAutomatically` proves no human chose anything, and `expired` is the
 * one real TTL expiry. Everything else — `superseded`, `dismissed`, or a status
 * added later — is `stale`, which promises nothing about the state. Calling a
 * superseded row expired would invent a fact this layer does not have.
 */
export function questionnaireAnswerRejectionReason(input) {
    const { state } = input;
    if (state.status === 'pending') {
        return (input.canAnswerHere ?? true) ? undefined : 'answer-on-desktop';
    }
    if (state.status === 'answered') {
        return input.answeredAutomatically === true ? 'answered-automatically' : 'answered';
    }
    if (state.status === 'expired')
        return 'expired';
    return 'stale';
}
/** The line each refusal reason earns; the counterpart of the classifier above. */
export function questionnaireRejectionText(reason, language) {
    if (reason === 'answered')
        return answeredElsewhereText(language);
    if (reason === 'answered-automatically')
        return autoSelectedText(language);
    if (reason === 'expired')
        return expiredQuestionnaireText(language);
    if (reason === 'answer-on-desktop')
        return answerOnDesktopText(language);
    return checkOnDesktopText(language);
}
/**
 * `pending` is answerable — a v2 skip only sets `dismissedAt` and the row really
 * is still answerable. Every other status is terminal.
 *
 * Only THREE of them may be named in copy: `answered` proves it was answered,
 * `answeredAutomatically` proves no human chose anything, and `expired` is the
 * one real TTL expiry. `expiredQuestionnaireText` is the only copy allowed to say
 * "expired", so `superseded` / `dismissed` / any status added later must NOT
 * borrow it — they fall back to the generic line that promises nothing about the
 * state. Calling a superseded row expired would invent a fact this layer does not
 * have.
 *
 * `answeredAutomatically` is read off the persisted reply, so it is only ever
 * passed from a row read; the mirrored fallback passes `false` because a
 * committed state event carries no provenance.
 */
function rejectionForState(state, language, canAnswerHere, answeredAutomatically) {
    const reason = questionnaireAnswerRejectionReason({
        state,
        answeredAutomatically,
        canAnswerHere,
    });
    if (!reason)
        return undefined;
    return { kind: 'rejected', reason, text: questionnaireRejectionText(reason, language), state };
}
async function readQuestionnaireFacts(requestId, port) {
    if (!port)
        return 'unreadable';
    try {
        return (await port.getQuestionnaireFacts(requestId)) ?? null;
    }
    catch (err) {
        logger.warn({ err, requestId }, 'Questionnaire answerability row read failed');
        return 'unreadable';
    }
}
//# sourceMappingURL=questionnaire-display.js.map