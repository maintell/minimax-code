import { CURRENT_SESSION_DATA_VERSION } from '../../sessions/support/version.js';
import { isConversationMutationEligibleSession } from '../../sessions/support/conversation-mutation-eligibility.js';
import { isInvalidForkAssistantDisplayRow, isSettledCompactionDisplayRow, isSpecialDisplayMessageRow, isUserMessageId, } from '../../shared/user-message-id.js';
import { isQuestionnaireResponseInput, isRewindableQuestionnaireResponseInput, } from '../input-navigation/text.js';
/** Projects ephemeral actions from authoritative Session + Display state; actions are never persisted. */
export class ConversationActionProjectionService {
    options;
    constructor(options) {
        this.options = options;
    }
    async project(input) {
        const page = input.messages.map(withoutConversationActions);
        if (page.length === 0)
            return page;
        const context = await this.projectableSession(input.sessionId, input.mutationActive);
        if (!context)
            return page;
        // A row's actions depend only on the rows after it and, for a user row, on whether an
        // Assistant row of its own Turn came earlier. The repository reads from the start of the
        // page's Turns through the newest row, plus the earlier Assistant rows of later Turns, which
        // projects each page row exactly as the full history does.
        const messageIdOf = (message) => typeof message?.msg_id === 'string' ? message.msg_id : undefined;
        const history = await this.options.messages.listFromTurnStart(input.sessionId, messageIdOf(page[0]), messageIdOf(page.at(-1)));
        const actionsByMessageId = projectActions(history, context.session.status === 'idle', context.planActive);
        return page.map((message) => {
            const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
            const actions = messageId ? actionsByMessageId.get(messageId) : undefined;
            return actions ? { ...message, actions } : message;
        });
    }
    async projectTerminalTurn(input) {
        const context = await this.projectableSession(input.sessionId, false);
        if (!context)
            return [];
        const turnMessages = await this.options.messages.listTurn(input.sessionId, input.turnId);
        const actionsByMessageId = projectActions(turnMessages, context.session.status === 'idle', context.planActive);
        return turnMessages.flatMap((message) => {
            const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
            const actions = messageId ? actionsByMessageId.get(messageId) : undefined;
            return messageId && actions ? [{ messageId, actions }] : [];
        });
    }
    async projectableSession(sessionId, mutationActive) {
        const session = await this.options.sessions.get(sessionId);
        if (!session ||
            !isConversationMutationEligibleSession(session, CURRENT_SESSION_DATA_VERSION) ||
            mutationActive ||
            (await this.options.operations.blocksSession(sessionId))) {
            return undefined;
        }
        const planState = await this.options.availability?.readPlanState(sessionId);
        return { session, planActive: planState?.active === true };
    }
}
function projectActions(messages, latestAssistantSettled, planActive) {
    return planActive
        ? projectPlanForkAction(messages, latestAssistantSettled)
        : projectConversationActions(messages);
}
function canForkCompactionRow(messageId, index, firstValidAssistantIndex, nextBoundary) {
    return (Boolean(messageId) &&
        firstValidAssistantIndex >= 0 &&
        firstValidAssistantIndex < index &&
        (nextBoundary === 'user' || nextBoundary === undefined));
}
function projectConversationStep(result, ctx) {
    const { message, index, firstValidAssistantIndex, midTurnUserMessageIds, nextBoundary } = ctx;
    const messageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
    if (isSettledCompactionRow(message)) {
        if (canForkCompactionRow(messageId, index, firstValidAssistantIndex, nextBoundary)) {
            result.set(messageId, { fork: true });
        }
        return nextBoundary;
    }
    if (isSpecial(message))
        return nextBoundary;
    if (isCommittedUserMessage(message, messageId)) {
        const midTurn = midTurnUserMessageIds.has(messageId);
        if (shouldProjectUserRewind(message, midTurn))
            result.set(messageId, { rewind: true });
        return midTurn ? nextBoundary : 'user';
    }
    if (message.role === 'assistant') {
        if (canForkFrom(message, messageId, nextBoundary))
            result.set(messageId, { fork: true });
        return 'assistant';
    }
    return nextBoundary;
}
function projectConversationActions(messages) {
    const result = new Map();
    const midTurnUserMessageIds = findMidTurnUserMessageIds(messages);
    const firstValidAssistantIndex = messages.findIndex((message) => !isSpecial(message) && message.role === 'assistant' && !isInvalidForkAssistant(message));
    let nextBoundary;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!message)
            continue;
        nextBoundary = projectConversationStep(result, {
            message,
            index,
            firstValidAssistantIndex,
            midTurnUserMessageIds,
            nextBoundary,
        });
    }
    return result;
}
function findLatestConversationIndex(messages) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (candidate && !isSpecial(candidate) && isConversationMessage(candidate)) {
            return index;
        }
    }
    return -1;
}
function findLastTrailingSettledCompactionId(messages, afterIndex) {
    for (let index = messages.length - 1; index > afterIndex; index -= 1) {
        const candidate = messages[index];
        if (candidate &&
            isSettledCompactionRow(candidate) &&
            typeof candidate.msg_id === 'string' &&
            candidate.msg_id.length > 0) {
            return candidate.msg_id;
        }
    }
    return undefined;
}
function hasValidAssistantBefore(messages, beforeIndex) {
    for (let index = beforeIndex - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (candidate &&
            !isSpecial(candidate) &&
            candidate.role === 'assistant' &&
            !isUnsettled(candidate)) {
            return true;
        }
    }
    return false;
}
function projectTrailingCompactionOnlyPlanFork(messages, latestIndex) {
    const trailingCompactionId = findLastTrailingSettledCompactionId(messages, latestIndex);
    if (trailingCompactionId && hasValidAssistantBefore(messages, latestIndex)) {
        return new Map([[trailingCompactionId, { fork: true }]]);
    }
    return new Map();
}
function projectPlanForkAction(messages, latestAssistantSettled) {
    if (!latestAssistantSettled)
        return new Map();
    const latestIndex = findLatestConversationIndex(messages);
    const latest = latestIndex >= 0 ? messages[latestIndex] : undefined;
    if (!latest)
        return new Map();
    if (latest.role !== 'assistant') {
        return projectTrailingCompactionOnlyPlanFork(messages, latestIndex);
    }
    if (latest.source === 'streaming')
        return new Map();
    if (isInvalidForkAssistant(latest)) {
        return projectTrailingCompactionOnlyPlanFork(messages, latestIndex);
    }
    const messageId = typeof latest.msg_id === 'string' ? latest.msg_id : undefined;
    if (!messageId)
        return new Map();
    const result = new Map([[messageId, { fork: true }]]);
    const trailingCompactionId = findLastTrailingSettledCompactionId(messages, latestIndex);
    if (trailingCompactionId)
        result.set(trailingCompactionId, { fork: true });
    return result;
}
function isSettledCompactionRow(message) {
    return isSettledCompactionDisplayRow(message);
}
/**
 * Committed user rows that joined a Turn after one of its Assistant rows, e.g. a Background
 * completion notice, an async Questionnaire answer or TUI / ACP steering consumed by the running
 * Turn. Rows without a Turn identity keep the legacy boundary behavior.
 */
function findMidTurnUserMessageIds(messages) {
    const turnsWithAssistant = new Set();
    const result = new Set();
    for (const message of messages) {
        if (isSpecial(message))
            continue;
        const turnId = displayTurnId(message);
        if (!turnId)
            continue;
        if (message.role === 'assistant') {
            turnsWithAssistant.add(turnId);
            continue;
        }
        if (isCommittedUserMessage(message, message.msg_id) && turnsWithAssistant.has(turnId)) {
            result.add(message.msg_id);
        }
    }
    return result;
}
function displayTurnId(message) {
    const turnId = message.turnId ?? message.meta?.turnId;
    return typeof turnId === 'string' && turnId.length > 0 ? turnId : undefined;
}
function isCommittedUserMessage(message, messageId) {
    return message.role === 'user' && messageId !== undefined && isUserMessageId(messageId);
}
function canForkFrom(message, messageId, nextBoundary) {
    if (!messageId || isInvalidForkAssistant(message))
        return false;
    return nextBoundary === 'user' || nextBoundary === undefined;
}
function isSpecial(message) {
    return isSpecialDisplayMessageRow(message);
}
function isConversationMessage(message) {
    return message.role === 'assistant' || isCommittedUserMessage(message, message.msg_id);
}
function isUnsettled(message) {
    return message.source === 'streaming' || isInvalidForkAssistantDisplayRow(message);
}
function shouldProjectRewind(message) {
    return (!isUnsettled(message) &&
        (!isQuestionnaireResponseInput(message) || isRewindableQuestionnaireResponseInput(message)));
}
/**
 * Display sources the runtime writes on its own behalf: Background completion notices, Cron runs,
 * Goal continuations, peer-Agent sends and internal prompts. Any other row that joins a running
 * Turn, such as TUI / ACP / API steering stored as `source: 'api'`, is the user's own input.
 */
const MACHINE_INSERTION_SOURCES = new Set([
    'background-task',
    'cron',
    'thread-goal',
    'communication',
    'system',
    'team-engine',
]);
/** A machine insertion into a running Turn gets no actions; the user's own input keeps Rewind. */
function shouldProjectUserRewind(message, midTurn) {
    if (midTurn && isMachineInsertion(message))
        return false;
    return shouldProjectRewind(message);
}
function isMachineInsertion(message) {
    return typeof message.source === 'string' && MACHINE_INSERTION_SOURCES.has(message.source);
}
function isInvalidForkAssistant(message) {
    return isInvalidForkAssistantDisplayRow(message);
}
/** Actions are projected per read and never persisted; an unprojected read returns none. */
export function withoutConversationActions(message) {
    const copy = { ...message };
    delete copy.actions;
    return copy;
}
//# sourceMappingURL=conversation-action-projection.js.map