import { formatQuestionnaireBehaviorLines, markRecommendedOptionLabel, resolveQuestionnaireDisplayLanguage, } from '../../interaction/questionnaire-display.js';
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
/**
 * Render the questionnaire as a numbered-text WeChat message body:
 *   - Title line is `【请补充信息】<title>` (trailing space trimmed when no
 *     title).
 *   - Each step is `N. [<header> · ]<question>` (1-based).
 *   - Optional `(<description>)` lines indented 3 spaces.
 *   - Options use a CONTINUOUS global counter spanning all steps so a typed
 *     integer maps unambiguously back to `(stepId, optionId)` — step 2's
 *     first option continues from step 1's last number.
 *   - Zero-option steps print a "type your answer" hint.
 *   - Trailer hint explaining the numbered-reply format.
 *   - AskUser v2 appends a STATIC behaviour block (sync / async / Goal
 *     auto-select deadline) and marks recommended options inline.
 *
 * Copy follows the resolved display language rather than being pinned to one
 * language: WeChat's inbound shape carries no per-sender language signal, so
 * the shared runtime locale is the signal (see `questionnaire-display.ts`).
 * The numbering itself is language-neutral and unchanged.
 */
export function formatQuestionnaireText(renderable) {
    const language = resolveQuestionnaireDisplayLanguage();
    const lines = [];
    lines.push(language === 'zh'
        ? `【请补充信息】${renderable.title ?? ''}`.trimEnd()
        : `[More information needed] ${renderable.title ?? ''}`.trimEnd());
    let counter = 0;
    renderable.steps.forEach((step, stepIndex) => {
        lines.push('');
        lines.push(`${stepIndex + 1}. ${step.question}`);
        if (step.description?.trim())
            lines.push(`   (${step.description.trim()})`);
        for (const opt of step.options) {
            counter += 1;
            const desc = opt.description ? ` — ${opt.description}` : '';
            const label = markRecommendedOptionLabel(opt.label, opt.recommended, language);
            lines.push(`   ${counter}) ${label}${desc}`);
        }
        if (step.options.length === 0) {
            lines.push(language === 'zh' ? '   （请直接输入文字作答）' : '   (Type your answer directly.)');
        }
    });
    lines.push('');
    lines.push(language === 'zh'
        ? '请回复编号选择（多选/多题用逗号分隔，中英文逗号均可，如 1,3 或 1，3）；无合适项可直接输入文字作答。'
        : 'Reply with the option number(s), comma-separated for multiple choices or questions (e.g. 1,3). If none of them fits, just type your answer.');
    // Static statements only: what the runtime will do, and the absolute
    // deadline for a Goal auto-selection. Never a remaining-seconds countdown.
    for (const line of formatQuestionnaireBehaviorLines(renderable, language)) {
        lines.push(line);
    }
    return lines.join('\n');
}
/**
 * Parse an inbound reply against ALL steps of the pending questionnaire,
 * using a continuous global option numbering (matches `formatQuestionnaireText`).
 *
 * Returns `null` — "this is not a questionnaire answer" — unless the trimmed
 * text consists solely of digits and separators AND at least one of those
 * numbers names an option. Everything else (free text, digits glued to words,
 * numbers that are all out of range) is an ordinary message for the agent.
 *
 * Mapping rules:
 *   - Extract all integers → map each back to (stepId, optionId) via the
 *     global numbering → group into per-step selectedOptionIds (a
 *     single-choice step keeps only the first selected option). Out-of-range
 *     numbers are ignored.
 *   - Separators are intentionally tolerant: ASCII `,`, Chinese full-width
 *     `，`, Chinese pause `、`, and any whitespace are all accepted (a user
 *     typing `1，3` or `1、3` or `1 3` all map identically to `1, 3`).
 *   - Every step gets an answer; a step with no in-range number is emitted as
 *     an explicit `skipped: true` answer (omitting it would make the server
 *     reject the whole reply, because every step is `required`).
 */
export function parseNumberedReply(input) {
    const steps = input.request.steps ?? [];
    if (steps.length === 0)
        return null;
    // Build global numbering (1,2,3,… spanning steps).
    const numbering = [];
    let counter = 0;
    for (const step of steps) {
        for (const opt of step.options ?? []) {
            counter += 1;
            numbering.push({ index: counter, stepId: step.id, optionId: opt.id });
        }
    }
    const maxIndex = numbering.length;
    const trimmed = input.text.trim();
    // A numbered answer is digits + separators and nothing else. Free text, or
    // digits glued to words ("2 换一批", "2024年"), is a normal message.
    if (!/^[\d\s,，、]+$/u.test(trimmed))
        return null;
    // Collect selected numbers (only those within range).
    const numberMatches = trimmed.match(/\d+/g) ?? [];
    const selectedIndexes = numberMatches
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => n >= 1 && n <= maxIndex);
    // Digits only, but none of them names an option ("99") — not an answer.
    if (selectedIndexes.length === 0)
        return null;
    return {
        schemaVersion: 2,
        requestId: input.request.id,
        submittedAt: Date.now(),
        answers: buildNumberedAnswers({
            steps,
            perStep: collectPerStepSelections(numbering, selectedIndexes),
        }),
    };
}
/**
 * Build a `ChannelQuestionnairePending['request']` shell from a renderable.
 * The adapter stores this so a numbered reply can be mapped back to a
 * questionnaire even when the original `AskQuestionnaireRequest` is not on
 * hand (the questionnaire bridge keeps its own authoritative copy).
 *
 * The v2 metadata (`createdAt` / `responseMode` / `expiresAt` / `syncWaiting`
 * and each option's `recommended` marker) is carried through verbatim. A shell
 * that dropped it would leave the pending entry unable to re-render the same
 * static statements after a step advance or a recovery replay, and unable to
 * order itself against a newer ask.
 *
 * @internal Exported only for focused tests; production callers go through
 * {@link applyWeChatPendingDecision}.
 */
export function pendingShellRequest(renderable) {
    return {
        schemaVersion: 2,
        id: renderable.requestId,
        ...(renderable.title ? { title: renderable.title } : {}),
        ...(typeof renderable.createdAt === 'number' ? { createdAt: renderable.createdAt } : {}),
        ...(renderable.responseMode ? { responseMode: renderable.responseMode } : {}),
        ...(typeof renderable.expiresAt === 'number' ? { expiresAt: renderable.expiresAt } : {}),
        ...(typeof renderable.syncWaiting === 'boolean' ? { syncWaiting: renderable.syncWaiting } : {}),
        presentation: {
            replaceComposer: true,
            showProgress: true,
            allowBackNavigation: true,
        },
        steps: renderable.steps.map((step) => ({
            id: step.stepId,
            question: step.question,
            ...(step.description ? { description: step.description } : {}),
            selectionMode: step.selectionMode,
            allowOther: true,
            otherPlaceholder: 'Others...',
            required: true,
            options: step.options.map((option) => ({
                id: option.optionId,
                label: option.label,
                ...(option.description ? { description: option.description } : {}),
                ...(option.recommended === true ? { recommended: true } : {}),
            })),
        })),
    };
}
/** Per-step selected option ids (preserving user typing order). */
function collectPerStepSelections(numbering, selectedIndexes) {
    const perStep = new Map();
    for (const idx of selectedIndexes) {
        const entry = numbering.find((n) => n.index === idx);
        if (!entry)
            continue;
        const arr = perStep.get(entry.stepId) ?? [];
        if (!arr.includes(entry.optionId))
            arr.push(entry.optionId);
        perStep.set(entry.stepId, arr);
    }
    return perStep;
}
/**
 * One answer per step, in request order. A step the user did not number is
 * emitted as an explicit `skipped: true` answer: omitting it would make the
 * server reject the whole reply, because `normalizeAskUserInput` pins every
 * step to `required: true`.
 */
function buildNumberedAnswers(input) {
    const answers = [];
    for (const step of input.steps) {
        let selected = input.perStep.get(step.id) ?? [];
        if (step.selectionMode === 'single' && selected.length > 1) {
            selected = [selected[0]];
        }
        answers.push(selected.length === 0
            ? { stepId: step.id, selectedOptionIds: [], selectedOther: false, skipped: true }
            : { stepId: step.id, selectedOptionIds: selected, selectedOther: false });
    }
    return answers;
}
/**
 * Record (or refuse) the per-chat pending a bare numbered reply is parsed
 * against, for the RENDER path.
 *
 * Lives here rather than on the adapter so `wechat-adapter.ts` stays inside
 * the layout line budget; the adapter owns the map and passes it in, exactly
 * as the Feishu recovery module takes the composition-owned interaction.
 *
 * A denied decision records NOTHING: a bare number must never be parsed
 * against an ask that lost the entry, while its row stays untouched and
 * answerable on desktop for the rest of its TTL.
 *
 * Restart recovery does NOT come through here: it shares one flow with Feishu
 * and Telegram (see `restoreAnswerEntryFromRow`), which owns its own kept /
 * denied / restored lines and calls {@link rememberWeChatPending} for the write.
 */
export function applyWeChatPendingDecision(scope) {
    const { input, createdAt, decision } = scope;
    if (decision.kind === 'denied') {
        logger.info({
            requestId: input.renderable.requestId,
            chatId: input.ctx.chatId,
            createdAt,
            reason: decision.reason,
        }, 'WeChat questionnaire delivered without an IM answer entry');
        return;
    }
    rememberWeChatPending({ ...scope, decision });
}
/**
 * Write the per-chat pending for a GRANTED decision.
 *
 * The one place the WeChat pending is built, so the render path and restart
 * recovery cannot disagree about the shape a bare numbered reply is parsed
 * against. Logging the displacement stays here because it is a property of the
 * write, not of the flow that asked for it.
 */
export function rememberWeChatPending(scope) {
    const { input, target, createdAt, decision } = scope;
    const pending = {
        requestId: input.renderable.requestId,
        platform: 'wechat',
        clientName: scope.clientName,
        chatId: input.ctx.chatId,
        ...(target.threadId ? { threadId: target.threadId } : {}),
        ...(scope.outboundMessageId ? { outboundMessageId: scope.outboundMessageId } : {}),
        request: pendingShellRequest(input.renderable),
        createdAt,
    };
    if (decision.supersededRequestId) {
        logger.info({
            requestId: pending.requestId,
            supersededRequestId: decision.supersededRequestId,
            chatId: pending.chatId,
        }, 'WeChat questionnaire superseded an older IM answer entry');
    }
    scope.pendingByChat.set(input.ctx.chatId, pending);
}
//# sourceMappingURL=wechat-questionnaire.js.map