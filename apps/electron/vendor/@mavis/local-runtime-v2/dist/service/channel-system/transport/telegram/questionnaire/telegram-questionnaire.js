import { formatQuestionnaireBehaviorLines, markRecommendedOptionLabel, questionnaireCardTagText, resolveQuestionnaireDisplayLanguage, } from '../../../interaction/questionnaire-display.js';
import { TELEGRAM_CALLBACK_DATA_MAX_BYTES, utf8ByteLength } from '../telegram-keyboard.js';
/**
 * Compact Telegram `callback_data` codec for questionnaire option buttons.
 *
 * Telegram caps `callback_data` at **64 UTF-8 bytes**. The shared JSON
 * questionnaire option token (used by Feishu, whose card value cap is ~1024)
 * carries the full requestId plus step/option ids and overflows 64 bytes on its
 * own — every button would fail with `BUTTON_DATA_INVALID` and the whole
 * questionnaire message would never send. So Telegram uses an index-based
 * layout instead:
 *
 *   `q:<rid>:<stepIdx>:<opt>`
 *
 *   - `rid`      = requestId with the `ask_` prefix stripped, in full (24 hex
 *                 chars for a v2 ask, ~31 bytes on the wire). A chat can hold
 *                 several answerable questionnaires at once, so the button has
 *                 to name the one it belongs to; a 6-char prefix could collide
 *                 and hand an answer to a different questionnaire.
 *   - `stepIdx` = 0-based index into `steps[]`.
 *   - `opt`     = 0-based index into `step.options[]`, or the literal `x` for
 *                 the Others row.
 *
 * Example: `q:37161e505cd44c34a6002963:0:2`, Others `q:37161e505cd44c34a6002963:0:x`.
 *
 * Buttons sent BEFORE this layout carry only `rid6` (the first 6 characters
 * of the same key). They stay decodable, and the adapter accepts one only when
 * it matches exactly one pending questionnaire of that chat — a rid6 that could
 * belong to two of them is treated as unknown rather than guessed at.
 */
/** Width of the legacy `rid6` identifier; also how a decoded id is recognised as one. */
const TELEGRAM_QUESTIONNAIRE_LEGACY_RID_LENGTH = 6;
/** The requestId as it travels on the wire: `ask_` prefix stripped, nothing truncated. */
export function telegramQuestionnaireRidKey(requestId) {
    return requestId.startsWith('ask_') ? requestId.slice(4) : requestId;
}
/** The legacy 6-character identifier a pre-full-id button carries. */
export function telegramQuestionnaireLegacyRid(requestId) {
    return telegramQuestionnaireRidKey(requestId).slice(0, TELEGRAM_QUESTIONNAIRE_LEGACY_RID_LENGTH);
}
/**
 * Encode a questionnaire option button into the compact `q:` layout. Returns
 * `null` when the result would exceed 64 UTF-8 bytes — production requestIds
 * are far below the cap, but the caller degrades that button defensively
 * (mirrors the permission codec's oversize handling) rather than emit an
 * invalid one Telegram would reject.
 *
 * `optionIndex === null` encodes the Others row as the literal `x`.
 */
/** @public exercised directly by the colocated unit suite (v1 twin). */
export function encodeTelegramQuestionnaireCallback(input) {
    const opt = input.optionIndex === null ? 'x' : String(input.optionIndex);
    const data = `q:${telegramQuestionnaireRidKey(input.requestId)}:${input.stepIndex}:${opt}`;
    if (utf8ByteLength(data) > TELEGRAM_CALLBACK_DATA_MAX_BYTES)
        return null;
    return data;
}
/**
 * Decode a compact `q:` callback_data. Returns `null` for any non-matching or
 * malformed payload (wrong prefix, wrong arity, non-numeric indices). The
 * adapter reconciles `id` / `stepIndex` / `optionIndex` against its per-chat
 * pendings to recover the full requestId and option id.
 */
export function decodeTelegramQuestionnaireCallback(data) {
    const parts = data.split(':');
    if (parts.length !== 4 || parts[0] !== 'q')
        return null;
    const [, id, stepRaw, optRaw] = parts;
    if (!id || stepRaw === undefined || optRaw === undefined)
        return null;
    if (!/^\d+$/.test(stepRaw))
        return null;
    const stepIndex = Number(stepRaw);
    let optionIndex;
    if (optRaw === 'x') {
        optionIndex = null;
    }
    else if (/^\d+$/.test(optRaw)) {
        optionIndex = Number(optRaw);
    }
    else {
        return null;
    }
    return {
        id,
        legacy: id.length === TELEGRAM_QUESTIONNAIRE_LEGACY_RID_LENGTH,
        stepIndex,
        optionIndex,
    };
}
/**
 * The message title line `问卷：<title>` / `Questionnaire: <title>`, or
 * `undefined` when the ask carries no title.
 *
 * The single owner of this line: the prompt module renders it, and the
 * read-only copy module imports it from here rather than keeping a second copy
 * that disagreed about the untitled case. Callers decide what an untitled ask
 * falls back to — the prompt uses {@link questionnaireCardTagText}, while a
 * read-only message drops the title segment whole.
 */
export function questionnaireTitleLine(title, language) {
    if (!title)
        return undefined;
    return language === 'zh' ? `问卷：${title}` : `Questionnaire: ${title}`;
}
export function formatTelegramQuestionnairePrompt(renderable, language = resolveQuestionnaireDisplayLanguage()) {
    const lines = [];
    // An untitled ask still gets the bare localized tag — never a dangling colon.
    lines.push(questionnaireTitleLine(renderable.title, language) ?? questionnaireCardTagText(language));
    for (const [index, step] of renderable.steps.entries()) {
        lines.push('');
        lines.push(`Q${index + 1}: ${step.question}`);
        if (step.description)
            lines.push(step.description);
        if (step.selectionMode === 'multiple') {
            lines.push(language === 'zh' ? '请在下方选择一个或多个选项。' : 'Choose one or more options below.');
        }
    }
    appendBehaviorLines(lines, renderable, language);
    return lines.join('\n').trim();
}
export function formatTelegramStepPrompt(renderable, stepIndex, language = resolveQuestionnaireDisplayLanguage()) {
    const step = renderable.steps[stepIndex];
    if (!step)
        return formatTelegramQuestionnairePrompt(renderable, language);
    const lines = [];
    const titleLine = questionnaireTitleLine(renderable.title, language);
    if (titleLine) {
        lines.push(titleLine);
        lines.push('');
    }
    lines.push(language === 'zh'
        ? `问题 ${stepIndex + 1}/${renderable.steps.length}`
        : `Question ${stepIndex + 1}/${renderable.steps.length}`);
    lines.push('');
    lines.push(step.question);
    if (step.description)
        lines.push(step.description);
    if (step.selectionMode === 'multiple') {
        lines.push(language === 'zh'
            ? '（Telegram 目前按单选逐题处理，请先选择一个最合适的选项）'
            : '(Telegram handles one choice per question here — please pick the single best option.)');
    }
    appendBehaviorLines(lines, renderable, language);
    return lines.join('\n').trim();
}
export function buildTelegramQuestionnaireKeyboard(renderable, language = resolveQuestionnaireDisplayLanguage()) {
    const rows = [];
    for (const [stepIndex, step] of renderable.steps.entries()) {
        for (const [optionIndex, option] of step.options.entries()) {
            const callback_data = encodeTelegramQuestionnaireCallback({
                requestId: renderable.requestId,
                stepIndex,
                optionIndex,
            });
            // Defensive: index scheme is tiny so this never trips, but skip any
            // button whose callback_data somehow overflowed 64 bytes rather than
            // emit an invalid one Telegram would reject.
            if (callback_data === null)
                continue;
            rows.push([
                {
                    text: markRecommendedOptionLabel(option.label, option.recommended, language),
                    callback_data,
                },
            ]);
        }
        const othersData = encodeTelegramQuestionnaireCallback({
            requestId: renderable.requestId,
            stepIndex,
            optionIndex: null,
        });
        if (othersData !== null) {
            rows.push([{ text: 'Others...', callback_data: othersData }]);
        }
    }
    return { inline_keyboard: rows };
}
export function buildTelegramStepKeyboard(renderable, stepIndex, language = resolveQuestionnaireDisplayLanguage()) {
    const rows = [];
    const step = renderable.steps[stepIndex];
    if (!step)
        return { inline_keyboard: rows };
    for (const [optionIndex, option] of step.options.entries()) {
        const callback_data = encodeTelegramQuestionnaireCallback({
            requestId: renderable.requestId,
            stepIndex,
            optionIndex,
        });
        if (callback_data === null)
            continue;
        rows.push([
            {
                text: markRecommendedOptionLabel(option.label, option.recommended, language),
                callback_data,
            },
        ]);
    }
    const othersData = encodeTelegramQuestionnaireCallback({
        requestId: renderable.requestId,
        stepIndex,
        optionIndex: null,
    });
    if (othersData !== null) {
        rows.push([{ text: 'Others...', callback_data: othersData }]);
    }
    return { inline_keyboard: rows };
}
/**
 * Static behaviour statements for an AskUser v2 questionnaire.
 *
 * Rendered once per message — never refreshed per second, and never a
 * remaining-seconds count.
 */
function appendBehaviorLines(lines, renderable, language) {
    const behavior = formatQuestionnaireBehaviorLines(renderable, language);
    if (behavior.length === 0)
        return;
    lines.push('');
    for (const line of behavior)
        lines.push(line);
}
//# sourceMappingURL=telegram-questionnaire.js.map