import { answeredElsewhereCardLabel, answeredElsewhereText, answerOnDesktopCardLabel, autoSelectedCardLabel, checkOnDesktopCardLabel, checkOnDesktopText, expiredQuestionnaireCardLabel, expiredQuestionnaireText, questionnaireAnswerRejectionReason, questionnaireRejectionText, submittedQuestionnaireLabel, } from '../../../interaction/questionnaire-display.js';
import { questionnaireTitleLine } from './telegram-questionnaire.js';
/**
 * The read-only form every terminal edit uses: the status tag, the
 * questionnaire's own title line, and the prompt sentence.
 *
 * The title line is what makes an edited message still say WHICH questionnaire
 * it belonged to — a chat can hold several asks at once, and a bare prompt
 * sentence names none of them. An ask with no title drops the title segment
 * whole rather than rendering a bare label.
 */
export function readOnlyTerminalText(input) {
    const lines = [input.label];
    const titleLine = questionnaireTitleLine(input.title, input.language);
    if (titleLine) {
        lines.push('');
        lines.push(titleLine);
    }
    lines.push('');
    lines.push(input.prompt);
    return lines.join('\n');
}
/**
 * The status tag each refusal reason edits the clicked message into.
 *
 * The same five pairs the Feishu read-only cards pick between; `stale` and
 * `unknown` share the tag that names no state.
 */
export function staleReadOnlyLabel(reason, language) {
    if (reason === 'answered')
        return answeredElsewhereCardLabel(language);
    if (reason === 'answered-automatically')
        return autoSelectedCardLabel(language);
    if (reason === 'expired')
        return expiredQuestionnaireCardLabel(language);
    if (reason === 'answer-on-desktop')
        return answerOnDesktopCardLabel(language);
    return checkOnDesktopCardLabel(language);
}
/**
 * The read-only pair one refusal reason renders, and the toast that goes with it.
 *
 * `prompt` is the reason's own classifier line, which is exactly the toast this
 * path always answered with — one refusal, one sentence, in both places. Only a
 * real TTL expiry may say "expired", and an automatic selection is never
 * described as a human answering elsewhere.
 */
export function staleReadOnly(reason, language, options = {}) {
    const prompt = options.prompt ?? checkOnDesktopText(language);
    return {
        text: prompt,
        label: staleReadOnlyLabel(reason, language),
        prompt,
        reason,
        ...(options.requestId ? { requestId: options.requestId } : {}),
    };
}
/**
 * The status tag plus prompt sentence a committed terminal state edits the
 * rendered questionnaire into.
 */
export function terminalStateCopy(state, answeredAutomatically, language) {
    // Only terminal states reach here; a still-pending row has its own branch.
    const reason = questionnaireAnswerRejectionReason({ state, answeredAutomatically }) ?? 'answer-on-desktop';
    return {
        label: staleReadOnlyLabel(reason, language),
        prompt: questionnaireRejectionText(reason, language),
    };
}
/**
 * The status tag plus prompt sentence a settled reply that did NOT land as this
 * surface's own answer edits the rendered ask into.
 *
 * `deferred` is the committed state this surface saw while its own submit was
 * still in flight, so it carries the provenance the outcome cannot: answered
 * elsewhere, the runtime's automatic selection, or a real TTL expiry.
 *
 * Without one, `QUESTIONNAIRE_ALREADY_ANSWERED` still proves the row holds an
 * answer this submit did not write — the v2 lifecycle only raises it when the
 * persisted reply DIFFERS, and an identical replay comes back accepted — so it
 * may not claim the submit succeeded. Every other terminal code keeps the
 * historical expiry line.
 */
export function settledTerminalCopy(input) {
    if (input.deferred) {
        return terminalStateCopy(input.deferred.state, input.deferred.answeredAutomatically, input.language);
    }
    if (input.outcome.status === 'terminal' &&
        input.outcome.code === 'QUESTIONNAIRE_ALREADY_ANSWERED') {
        return {
            label: answeredElsewhereCardLabel(input.language),
            prompt: answeredElsewhereText(input.language),
        };
    }
    return {
        label: expiredQuestionnaireCardLabel(input.language),
        prompt: expiredQuestionnaireText(input.language),
    };
}
/**
 * The terminal state this surface deferred while its own submit was in flight,
 * or `undefined` when the submit landed.
 *
 * An accepted reply proves this surface's own answer is the one on the row, so
 * the deferred state is then the projection of THAT answer and must not
 * override the submitted summary.
 */
export function deferredTerminalFor(outcome, pending) {
    return outcome.status === 'accepted' ? undefined : pending.deferredTerminal;
}
/** The message a settled submit edits the rendered ask into. */
export function formatTelegramSubmittedText(pending, language) {
    const lines = [`✅ ${submittedQuestionnaireLabel(language)}`];
    const titleLine = questionnaireTitleLine(pending.request.title, language);
    if (titleLine) {
        lines.push('');
        lines.push(titleLine);
    }
    for (const [index, step] of pending.request.steps.entries()) {
        const answer = pending.answers.get(step.id);
        const labels = (answer?.selectedOptionIds ?? [])
            .map((id) => step.options.find((option) => option.id === id)?.label)
            .filter((label) => Boolean(label));
        lines.push('');
        lines.push(`${index + 1}. ${step.question}`);
        lines.push(language === 'zh'
            ? `已选：${labels.join(', ') || '—'}`
            : `Selected: ${labels.join(', ') || '—'}`);
    }
    return lines.join('\n').trim();
}
//# sourceMappingURL=telegram-questionnaire-copy.js.map