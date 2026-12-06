import { stat } from 'node:fs/promises';
import { RuntimeEventStatus, RuntimeEventType, } from '@mavis/agent-core/protocol';
import { sameArtifactPath } from '@mavis/shared/asset-markup';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import { imLogger } from '@mavis/shared/local-runtime-logging/im-logger';
import { isTurnLifecycleMessageKind } from '@mavis/shared/turn-message-kind';
import { toConversationCommittedMessage } from '../../session-system/index.js';
import { coordinatorRequiresCreatorProof } from '../ingress/coordinator-inbound.js';
import { rebaseMediaPath } from '../ingress/media/media-path-resolve.js';
import { isChineseLocale, resolveLocalRuntimeLocale } from './receipt-locale.js';
import { collectChannelResponseFromMessages } from './response-collector.js';
import { incompleteReplyAddress, isBackgroundTaskWake, resolveAssignmentReplyRoute, resolveChannelRoute, resolveWakeReplyRoute, } from './routing.js';
/**
 * A Bunny Turn woken by a task report or a verdict answers the task's chat only
 * when it concluded something for the user: it recorded a conclusion, asked the
 * user, or told the user where the task stands (see {@link toldUserTaskOutcome}).
 * A Turn that only sent rework, or read a failed review, stays on the desktop.
 */
const ASSIGNMENT_REPLY_TOOLS = new Set(['assignment_summary', 'ask_user']);
/**
 * Hands a reported task its work back: that task's next report answers the chat instead. A
 * send to any other task, such as a fix task this Turn created, is not one.
 */
const SEND_BACK_TOOL = 'assignment_send';
/**
 * A conservative bound on the files one reply carries, below the chats' own limits (Feishu
 * takes files up to 30 MB). Closed-task files over it are not sent; the reply says so instead.
 */
const MAX_REPLY_FILES = 9;
const MAX_REPLY_FILE_MB = 20;
/** Bunny's way of saying the Turn has nothing for the user. */
const NOTHING_TO_SAY = new Set(['无', '无。']);
function outboundReply(source) {
    const assignment = resolveAssignmentReplyRoute(source);
    if (assignment)
        return {
            route: assignment,
            requiresConclusion: true,
            reportsTask: true,
            retriedOnFailure: reportRetriedOnFailure(source),
            ...reportedTasks(source),
            replyScope: 'turn',
        };
    const wake = resolveWakeReplyRoute(source);
    if (!wake)
        return undefined;
    // Neither a schedule run nor a background-task delivery is run again after its Turn
    // fails (both retry only the hand-off before the Turn starts), so their failure is final.
    return {
        route: wake,
        requiresConclusion: !isUserSchedule(source),
        reportsTask: false,
        retriedOnFailure: false,
        // Same predicate that decided whether this reply quotes its originating
        // message, so the quote and the scope can never disagree.
        replyScope: isBackgroundTaskWake(source) ? 'background' : 'turn',
    };
}
/** A schedule the user asked for, as opposed to Bunny's self-reminder or a background task. */
function isUserSchedule(source) {
    if (source?.source !== 'cron')
        return false;
    const cronId = source.sourceContext?.cronId;
    return typeof cronId === 'string' && !isSelfReminderId(cronId);
}
/** The report service marks a report Turn whose failed review it will deliver again. */
function reportRetriedOnFailure(source) {
    const origin = source?.sourceContext?.origin;
    if (!origin || typeof origin !== 'object')
        return false;
    const report = Reflect.get(origin, 'assignmentReport');
    return (typeof report === 'object' &&
        report !== null &&
        Reflect.get(report, 'retriedOnFailure') === true);
}
/** The sessions of the tasks a report Turn reports on; absent when its origin lists none. */
function reportedTasks(source) {
    const items = readField(readField(source?.sourceContext?.origin, 'assignmentReport'), 'items');
    if (!Array.isArray(items))
        return {};
    const ids = items
        .map((item) => readField(item, 'sessionId'))
        .filter((id) => typeof id === 'string' && id.trim() !== '');
    return ids.length ? { reportedTaskIds: new Set(ids) } : {};
}
function readField(value, key) {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}
/**
 * Best-effort terminal observer for Channel-sourced Turns.
 *
 * The Agent event pipeline only selects a durable terminal boundary. Actual
 * Channel routing and transport delivery stay behind an injected product
 * capability.
 */
export class ChannelFinalReplyObserver {
    options;
    constructor(options) {
        this.options = options;
    }
    async observeRuntimeEvent(input) {
        const status = terminalStatus(input.event);
        if (!status)
            return;
        try {
            await this.deliverTerminal(input.context, input.event, status);
        }
        finally {
            await this.options.turnLifecycle.end(input.context);
        }
    }
    async deliverTerminal(context, event, status) {
        const route = await this.resolveReplyChannel(context);
        if (!route)
            return this.deliverAssignmentReply(context, event, status);
        const [messages, session] = await Promise.all([
            this.options.messages.listTurn(context.sessionId, context.turnId),
            this.options.sessions.get(context.sessionId),
        ]);
        if (status !== 'failed' && !messages.some(isAssistantReply))
            return;
        const error = status === 'failed' ? terminalError(event) : undefined;
        await this.options.delivery.deliver({
            channelContext: route,
            sessionId: context.sessionId,
            messages: messages.map(toConversationCommittedMessage),
            ...(session ? { workspaceDir: session.workspaceDir } : {}),
            ...(error ? { error } : {}),
        });
    }
    /**
     * A report-back or verdict Turn of a task dispatched from an IM chat, a run of
     * a schedule Bunny created from one, or a delivery of background tasks Bunny
     * started from one, sends its result back there. Best effort: the desktop shows the Turn either way,
     * so a chat that cannot be reached (no client, no WeChat token, a send
     * error) is logged and nothing else is tried, and the Turn still ends.
     */
    async deliverAssignmentReply(context, event, status) {
        if (status === 'aborted')
            return;
        const { outbound, missing } = await this.resolveOutboundReply(context);
        if (!outbound) {
            if (missing)
                this.warnIncompleteAddress(context, missing);
            return;
        }
        // Only a final failure reaches the chat; a retried one would repeat itself there.
        if (status === 'failed' && outbound.retriedOnFailure)
            return;
        try {
            await this.sendAssignmentReply(context, event, status, outbound);
        }
        catch (error) {
            (this.options.logger ?? imLogger).warn({
                sessionId: context.sessionId,
                turnId: context.turnId,
                platform: outbound.route.platform,
                error: error instanceof Error ? error.message : String(error),
            }, 'Assignment reply could not reach its chat; it stays on the desktop');
        }
    }
    /** Sends a final Turn's reply to its chat; a completed Turn only when it has something for the user. */
    async sendAssignmentReply(context, event, status, outbound) {
        const [messages, session] = await Promise.all([
            this.options.messages.listTurn(context.sessionId, context.turnId),
            this.options.sessions.get(context.sessionId),
        ]);
        const committed = messages.map(toConversationCommittedMessage);
        if (status === 'completed' && !repliesToUser(outbound, committed))
            return;
        // The desktop hangs a closed task's deliverables under the reply that closed it; the chat
        // gets them with the same reply, never as a message of their own. Only chats whose owner is
        // proven (Feishu, WeChat) get files Bunny did not attach itself.
        const attachments = status === 'completed' &&
            coordinatorRequiresCreatorProof(outbound.route.platform)
            ? await this.closedTaskAttachments(context, outbound, committed, {
                since: turnStartedAt(messages),
                workspaceDir: session?.workspaceDir,
            })
            : undefined;
        const error = status === 'failed' ? terminalError(event) : undefined;
        await this.options.delivery.deliver({
            channelContext: outbound.route,
            sessionId: context.sessionId,
            messages: committed,
            ...(session ? { workspaceDir: session.workspaceDir } : {}),
            ...(error ? { error } : {}),
            replyScope: outbound.replyScope,
            ...(attachments ? { attachments } : {}),
        });
    }
    /**
     * The deliverables of the tasks this report Turn closed that its words did not attach
     * already: the desktop shows them under the reply, so the chat receives them too. A task the
     * Turn sent back is not closed; an unreadable send target counts as a send back to all. Over
     * the reply's file bound, none go out and the reply says so.
     */
    async closedTaskAttachments(context, outbound, messages, turn) {
        const attached = [
            ...new Set((collectChannelResponseFromMessages(messages).media ?? []).map((ref) => rebaseMediaPath(ref, turn.workspaceDir).path)),
        ];
        // The same file written another way (`file://`, the other slash) is still the same file.
        const files = (await this.closedTaskFiles(context, outbound, messages, turn.since)).filter((path) => !attached.some((ref) => sameArtifactPath(ref, path)));
        return replyAttachments(files, attached.length);
    }
    async closedTaskFiles(context, outbound, messages, since) {
        const read = this.options.closedTaskFiles;
        if (!read || !outbound.reportedTaskIds)
            return [];
        const sentBack = sentBackTasks(messages);
        if (sentBack === 'all')
            return [];
        const taskIds = [...outbound.reportedTaskIds].filter((id) => !sentBack.has(id));
        if (!taskIds.length)
            return [];
        try {
            return [...new Set(await read({ taskIds, ...(since !== undefined ? { since } : {}) }))];
        }
        catch (error) {
            (this.options.logger ?? imLogger).warn({
                sessionId: context.sessionId,
                turnId: context.turnId,
                error: error instanceof Error ? error.message : String(error),
            }, 'Closed task files could not be read; the reply goes without them');
            return [];
        }
    }
    /**
     * The reply of the first source that carries a usable address: the in-process
     * provenance, the Turn's persisted source, then the source a continuation
     * resumed. `missing` names the fields of an address that was found but cannot
     * be sent to, so the caller can say why the reply stayed on the desktop.
     */
    async resolveOutboundReply(context) {
        let missing;
        const pick = (source) => {
            const outbound = outboundReply(source);
            if (!outbound)
                missing ??= incompleteReplyAddress(source);
            return outbound;
        };
        const direct = pick(context.provenance);
        if (direct)
            return { outbound: direct };
        try {
            const persisted = pick(await this.options.messages.resolveTurnSource(context.sessionId, context.turnId));
            if (persisted)
                return { outbound: persisted };
            const continuedFromTurnId = context.provenance?.sourceContext?.continuedFromTurnId;
            if (context.provenance?.source === 'turn-continuation' &&
                typeof continuedFromTurnId === 'string') {
                const continued = pick(await this.options.messages.resolveTurnSource(context.sessionId, continuedFromTurnId));
                if (continued)
                    return { outbound: continued };
            }
        }
        catch {
            // An unreadable source is no address; the Turn stays on the desktop.
        }
        return missing ? { missing } : {};
    }
    warnIncompleteAddress(context, missing) {
        (this.options.logger ?? imLogger).warn({ sessionId: context.sessionId, turnId: context.turnId, missing: [...missing] }, 'Assignment reply address is incomplete; it stays on the desktop');
    }
    async resolveReplyChannel(context) {
        let route = resolveChannelRoute(context.provenance) ??
            (await this.resolvePersistedTurnChannel(context.sessionId, context.turnId));
        // A retry has a fresh Turn id and no new user message. Resolve only the
        // original input selected by continuation, not an unrelated earlier IM.
        const continuedFromTurnId = context.provenance?.sourceContext?.continuedFromTurnId;
        if (!route &&
            context.provenance?.source === 'turn-continuation' &&
            typeof continuedFromTurnId === 'string') {
            route = await this.resolvePersistedTurnChannel(context.sessionId, continuedFromTurnId);
        }
        return route;
    }
    /**
     * Routing from the Turn's first persisted user message. It stays readable
     * for the whole Turn, so IM ingress uses the same answer to decide whether
     * a follow-up may join the running Turn.
     */
    async resolvePersistedTurnChannel(sessionId, turnId) {
        const persisted = await this.options.messages.resolveTurnSource(sessionId, turnId);
        return resolveChannelRoute(persisted);
    }
}
function terminalStatus(event) {
    if (event.type !== RuntimeEventType.SESSION_STATUS &&
        event.type !== RuntimeEventType.TURN_TERMINAL) {
        return undefined;
    }
    if (event.payload.status === RuntimeEventStatus.COMPLETED)
        return 'completed';
    if (event.payload.status === RuntimeEventStatus.FAILED)
        return 'failed';
    return event.payload.status === RuntimeEventStatus.ABORTED ? 'aborted' : undefined;
}
function terminalError(event) {
    const error = event.payload.error?.message?.trim();
    if (error)
        return error;
    const stopReason = event.payload.stop_reason?.message?.trim();
    return stopReason || 'Turn failed';
}
/** A completed Turn's reply goes out only when it says what its kind of Turn must. */
function repliesToUser(outbound, messages) {
    if (deliversFiles(messages))
        return true;
    if (!outbound.requiresConclusion)
        return hasWordsForUser(messages);
    if (concludesForUser(messages))
        return true;
    return outbound.reportsTask && toldUserTaskOutcome(messages, outbound.reportedTaskIds);
}
/**
 * A task report or verdict Turn that told the user where the task stands without
 * recording a conclusion. Bunny tells the user about a blocked, failed or unverifiable
 * task only through send_to_user (its prompt's <results>), with no assignment_summary
 * and no ask_user; those words are the task's outcome for the chat that asked for it,
 * which otherwise heard nothing until the user wrote there again. A Turn that sent the
 * work back to a reported task stays on the desktop: that task's next report answers the
 * chat. A send to another task does not: a fix task created in this Turn, or one created
 * earlier, never reports on the reported task, which closes when this Turn ends
 * (MCT-202611-KTD5Z1PY).
 */
function toldUserTaskOutcome(messages, reportedTaskIds) {
    const sentBack = messages.some((message) => message.toolCalls?.some((call) => call.tool_name === SEND_BACK_TOOL && sendsBackTo(call.tool_call_args, reportedTaskIds)));
    if (sentBack || !messages.some(isSendToUserDelivery))
        return false;
    return hasWordsForUser(messages);
}
/**
 * Whether an `assignment_send` went to a reported task. Without the reported tasks (a verdict
 * wake) or a readable target, it counts as a send back, the rule before targets were read.
 */
function sendsBackTo(args, reportedTaskIds) {
    if (!reportedTaskIds)
        return true;
    const target = sendTarget(args);
    return target === undefined || reportedTaskIds.has(target);
}
/** The tasks this Turn sent work back to; `all` when a send names no readable task. */
function sentBackTasks(messages) {
    const targets = new Set();
    for (const message of messages)
        for (const call of message.toolCalls ?? []) {
            if (call.tool_name !== SEND_BACK_TOOL)
                continue;
            const target = sendTarget(call.tool_call_args);
            if (target === undefined)
                return 'all';
            targets.add(target);
        }
    return targets;
}
/** When the Turn's first recorded message was written. */
function turnStartedAt(messages) {
    const times = messages
        .map((message) => message.created_at ?? message.timestamp)
        .filter((time) => typeof time === 'number' && Number.isFinite(time));
    return times.length ? Math.min(...times) : undefined;
}
/**
 * The closed tasks' files the reply carries: the ones that still exist, when they and the
 * files the reply attached itself fit the reply's bound; otherwise none, and a note saying so.
 */
async function replyAttachments(files, attachedCount) {
    const sizes = await Promise.all(files.map(fileBytes));
    const present = files.filter((_, index) => sizes[index] !== undefined);
    if (!present.length)
        return undefined;
    const tooLarge = sizes.some((bytes) => (bytes ?? 0) > MAX_REPLY_FILE_MB * 1024 * 1024);
    if (!tooLarge && attachedCount + present.length <= MAX_REPLY_FILES)
        return { files: present };
    return { files: [], note: withheldFilesNote(present.length) };
}
async function fileBytes(path) {
    try {
        const stats = await stat(path);
        return stats.isFile() ? stats.size : undefined;
    }
    catch {
        return undefined;
    }
}
function withheldFilesNote(count) {
    return isChineseLocale(resolveLocalRuntimeLocale())
        ? `本次结案的 ${count} 个交付文件超出聊天附件上限（每条最多 ${MAX_REPLY_FILES} 个、单个不超过 ${MAX_REPLY_FILE_MB} MB），没有随消息发送，请在桌面端查看。`
        : `The ${count} deliverable files of the closed tasks exceed the chat attachment limit (at most ${MAX_REPLY_FILES} files, ${MAX_REPLY_FILE_MB} MB each) and were not sent; open them on the desktop.`;
}
function sendTarget(args) {
    if (!args)
        return undefined;
    try {
        const target = readField(JSON.parse(args), 'session_id');
        return typeof target === 'string' && target.trim() ? target.trim() : undefined;
    }
    catch {
        return undefined;
    }
}
/** A display row the send_to_user projection wrote from words Bunny delivered. */
function isSendToUserDelivery(message) {
    return message.raw?.msg_content_source === 'send_to_user' && Boolean(message.text?.trim());
}
/**
 * Files Bunny sent are the user's result, whatever woke the Turn. Bunny calls no
 * conclusion tool for a background notice, such as a video that finished after its
 * task closed, and a review it passes without one closes the task when the Turn ends;
 * without this the files and their words stayed on the desktop. Reads the files the
 * reply would carry, so it agrees with what the chat receives.
 */
function deliversFiles(messages) {
    return (collectChannelResponseFromMessages(messages).media?.length ?? 0) > 0;
}
/** The Turn recorded a conclusion or asked the user, and has words for them. */
function concludesForUser(messages) {
    const used = messages.some((message) => message.toolCalls?.some((call) => ASSIGNMENT_REPLY_TOOLS.has(call.tool_name)));
    if (!used)
        return false;
    return hasWordsForUser(messages);
}
/** The final reply has text, and it is not Bunny saying it has nothing to report. */
function hasWordsForUser(messages) {
    const reply = finalReplyText(messages);
    return reply !== '' && !NOTHING_TO_SAY.has(reply);
}
/** What the channel collector sends in result mode: the assistant text after the last tool call. */
function finalReplyText(messages) {
    let body = '';
    let afterTool = false;
    for (const message of messages) {
        if (message.role === 'user' || message.role === 'system')
            continue;
        if (isTurnLifecycleMessageKind(message.kind))
            continue;
        if (message.raw?.msg_content_source === 'system_error')
            continue;
        if (message.toolCalls?.length)
            afterTool = true;
        if (!message.text)
            continue;
        if (afterTool) {
            body = '';
            afterTool = false;
        }
        body += message.text;
    }
    return body.trim();
}
function isAssistantReply(message) {
    return message.role === 'assistant';
}
//# sourceMappingURL=channel-final-reply-observer.js.map