import { isAdvisorReviewUserContent } from '@mavis/shared/advisor-call';
import { stripMiniAppSuggestionTags } from '@mavis/shared/miniapp-suggestion';
import { RECALL_POINTERS_HEADING, WAKE_LINE_PREFIX, } from '../../execution/turn-state-layer/state-delta-message.js';
/**
 * Recent-conversation context for the next-message suggestion.
 *
 * The suggestion runs as its own small request instead of replaying the main
 * request, so its cost does not grow with the Session and it shares no cache
 * parameters with the main Turn. The shape below is the configuration that won
 * the 150-sample offline evaluation (harness-study, 2026-10-16): the last three
 * turns as plain text — user messages and the assistant's final reply. Adding
 * tool calls or truncated tool results tripled the prompt without a measurable
 * quality gain, one turn was worse, and five turns were no better.
 */
const RECENT_TURNS = 3;
const MESSAGE_CHARS = 2_000;
/** User text keeps its head: the request is usually stated first. */
const USER_HEAD_SHARE = 0.75;
/** Replies keep more of their tail: the next step is usually written last. */
const REPLY_HEAD_SHARE = 0.4;
/** Hard ceiling for the rendered transcript; oldest content goes first. */
const TRANSCRIPT_CHARS = 24_000;
const PREAMBLE = 'The following is the recent conversation between the user and an AI assistant, in chronological order. Long content has been truncated.';
/** Task suggestion cards fork independent work off the conversation; they never continue it. */
const FORKED_TASKS_PREAMBLE = 'During its last reply the assistant also saved these as separate task suggestion cards. Each forks off independent work the user can start on its own; none is a step of the current task. Do not suggest them or reword them as the next action.';
const MAX_FORKED_TASKS = 10;
/**
 * Builds the single user message sent to the suggestion model. Titles of the cards the Turn's task
 * suggestion calls saved or found already saved follow the transcript, so the next message
 * continues the current task instead of repeating forked work.
 */
export function buildRecentConversationPrompt(messages, finalAssistant, instruction, forkedTasks = []) {
    const turns = groupTurns([...messages, finalAssistant]).slice(-RECENT_TURNS);
    const titles = forkedTasks
        // A title is data: it cannot end the block it is listed in.
        .map((title) => squeeze(title)
        .replace(/\s+/g, ' ')
        .replace(/<\/(task-suggestions)/giu, '<\\/$1'))
        .filter(Boolean)
        .slice(0, MAX_FORKED_TASKS);
    const forked = titles.length
        ? `\n\n<task-suggestions>\n${FORKED_TASKS_PREAMBLE}\n${titles.map((title) => `- ${title}`).join('\n')}\n</task-suggestions>`
        : '';
    return `${PREAMBLE}\n\n<conversation>\n${renderWithinBudget(turns)}\n</conversation>${forked}\n\n${instruction}`;
}
/** The latest genuine user text, cleaned the same way the transcript is. */
export function latestUserText(messages) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message?.role !== 'user')
            continue;
        const text = userWords(message.content);
        if (text)
            return text;
    }
    return '';
}
/**
 * A turn starts at a user message that follows an answered assistant reply.
 * User messages arriving while tools are still running (steering) stay in the
 * current turn. An advisor review is not the user speaking: the work it
 * continues stays in its turn. Unknown roles and non-text parts are skipped,
 * never fatal.
 */
function groupTurns(messages) {
    const turns = [];
    for (const raw of messages.filter((message) => !isAdvisorReview(message))) {
        const message = raw;
        if (message?.role === 'user') {
            const text = userWords(message.content);
            const current = turns.at(-1);
            if (!current || current.answered)
                turns.push({ users: [], reply: '', answered: false });
            if (text)
                turns.at(-1).users.push(text);
        }
        else if (message?.role === 'assistant') {
            let current = turns.at(-1);
            if (!current) {
                current = { users: [], reply: '', answered: false };
                turns.push(current);
            }
            const content = Array.isArray(message.content) ? message.content : [];
            const text = stripMiniAppSuggestionTags(readText(content)).trim();
            if (text)
                current.reply = text;
            current.answered = !content.some((part) => part?.type === 'toolCall');
        }
    }
    return turns.filter((turn) => turn.users.length || turn.reply);
}
function renderWithinBudget(turns) {
    const blocks = turns.map((turn) => ({
        users: turn.users.map((text) => headTail(text, MESSAGE_CHARS, USER_HEAD_SHARE)),
        reply: headTail(turn.reply, MESSAGE_CHARS, REPLY_HEAD_SHARE),
    }));
    const render = () => blocks
        .map((block) => [
        '<turn>',
        ...block.users.map((text) => `<user>${text}</user>`),
        `<assistant>${block.reply}</assistant>`,
        '</turn>',
    ].join('\n'))
        .join('\n\n');
    let rendered = render();
    // Drop whole oldest turns first, then the earliest user messages of the one
    // remaining turn (long steering bursts), keeping at least its latest message.
    while (rendered.length > TRANSCRIPT_CHARS) {
        if (blocks.length > 1)
            blocks.shift();
        else if (blocks[0] && blocks[0].users.length > 1)
            blocks[0].users.shift();
        else
            break;
        rendered = render();
    }
    return rendered;
}
/**
 * What the user said in a user-role message; empty for Bunny's hidden host
 * messages (delta block, wake line, recall pointers) and for advisor reviews.
 * The request this reads is already projected for the model, where those have
 * lost their custom type and are plain user text, so they are told apart by
 * how they begin.
 */
function userWords(content) {
    const raw = readText(content);
    const head = raw.trimStart();
    if (head.startsWith(WAKE_LINE_PREFIX) || head.startsWith(RECALL_POINTERS_HEADING))
        return '';
    if (isAdvisorReviewUserContent(content))
        return '';
    return cleanUserText(raw);
}
/** A proactive advisor review: a mid-work one or the follow-up of one before delivery. */
function isAdvisorReview(raw) {
    const message = raw;
    return message?.role === 'user' && isAdvisorReviewUserContent(message.content);
}
function readText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .map((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
        ? part.text
        : '')
        .join('');
}
function squeeze(text) {
    return text
        .replace(/\r/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
function headTail(value, limit, headShare) {
    const text = squeeze(value);
    if (text.length <= limit)
        return text;
    const head = Math.floor(limit * headShare);
    const tail = limit - head;
    return `${text.slice(0, head)}\n…[省略 ${text.length - limit} 字]…\n${text.slice(text.length - tail)}`;
}
/**
 * Removes runtime-injected reminders and the machine part of a questionnaire
 * answer (its readable Q/A follows the block), and reduces a selection-context
 * block to the user's own comments so the budget is spent on what they said.
 */
function cleanUserText(value) {
    let text = value
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
        .replace(/<questionnaire-response>[\s\S]*?<\/questionnaire-response>/g, '');
    const block = text.match(/<user-provided-context>[\s\S]*?<\/user-provided-context>/);
    if (block) {
        const comments = [
            ...block[0].matchAll(/User comment \(requested change\):\s*\n([\s\S]*?)\n\s*\n/g),
        ]
            .map((match) => match[1]?.trim())
            .filter(Boolean);
        text = text.replace(block[0], comments.length
            ? `[对引用内容的批注] ${comments.map((comment, index) => `(${index + 1}) ${comment}`).join(' ')}`
            : '');
    }
    return squeeze(text);
}
//# sourceMappingURL=recent-context.js.map