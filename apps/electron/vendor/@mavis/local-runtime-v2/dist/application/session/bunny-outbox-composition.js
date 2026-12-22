import { ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import { DESKTOP_STREAM_OUTLET, initializeBunnyOutbox, mainTurnEndedKey, outboxMessageKey, } from '../../service/bunny-outbox/index.js';
import { sendToUserCalls } from '../../service/turn-system/index.js';
import { channelTurnEnd, turnOriginChannel, } from '../../service/channel-system/index.js';
import { FinalReplyOutlet } from './bunny-im-outlet.js';
const CLOSE_TOOL = 'assignment_summary';
const ASK_TOOL = 'ask_user';
const SEND_BACK_TOOL = 'assignment_send';
/** The synchronous outlet (6.3): the main conversation's Session stream writer. */
const DESKTOP_OUTLET = DESKTOP_STREAM_OUTLET;
/** Turns whose end did not arrive are dropped oldest first past this many. */
const MAX_TRACKED_TURNS = 64;
/**
 * Bunny's outbox and who writes it (event-driven spec 6). The main conversation's stream
 * projection writes through its `wrapStream`: a frame the user sees (Bunny's words, a Turn's end)
 * first writes its record, then goes on unchanged to the writer it wraps, in the same call. A
 * record that cannot be written leaves the frame as it was (6.9).
 */
export function composeBunnyOutbox(input) {
    const outbox = initializeBunnyOutbox({
        bunnyDb: input.bunnyDb,
        nowMs: input.nowMs,
        logger: input.logger,
        ...(input.fault ? { fault: input.fault } : {}),
        ...(input.telemetry ? { telemetry: input.telemetry } : {}),
    });
    const isMain = (sessionId) => input.mainConversations.isMain(sessionId);
    const replies = new FinalReplyOutlet(outbox);
    const turns = new MainTurnOutput(outbox, replies, input.output);
    let starting;
    /** The desktop outlet: a frame its writer refuses is counted, and the writer's error goes on. */
    const handToDesktop = (inner, ...[frame, context]) => {
        try {
            return inner.write(frame, context);
        }
        catch (error) {
            try {
                input.telemetry?.failure(error, { op: 'outlet', outlet: DESKTOP_OUTLET });
            }
            catch {
                // Telemetry never changes what the stream does.
            }
            throw error;
        }
    };
    return {
        outbox,
        /** The Sessions whose stream projection writes through {@link wrapStream}: main conversations. */
        isMain,
        /** Wraps the main conversation's stream projection writer: its record first, then the frame. */
        wrapStream: (inner) => ({
            write(frame, context) {
                const showsWord = turns.frame(frame, context, input.logger);
                // The first record of a store that held none starts the outlets reading.
                starting ??= outbox.start();
                const result = handToDesktop(inner, frame, context);
                // A word is handed to the desktop once its writer took the frame (8.2).
                if (showsWord && frame.turnId)
                    turns.heardWord(frame.sessionId, frame.turnId, input.logger);
                return result;
            },
        }),
        /**
         * The IM final replies of main conversations go out through the outbox (6.6): a Turn whose
         * end record was written is taken from the terminal observer and sent when the outlet reads
         * that record, by the same rules.
         */
        attachFinalReplies(finalReplies) {
            replies.attach(finalReplies);
        },
        /** Startup: the outlets read on from their cursors. */
        async start() {
            starting ??= outbox.start();
            await starting;
        },
        async close() {
            await outbox.close();
        },
    };
}
/** The main conversation's words and Turn ends, from its frames (6.1, 6.4). */
class MainTurnOutput {
    outbox;
    replies;
    output;
    turns = new Map();
    constructor(outbox, replies, output) {
        this.outbox = outbox;
        this.replies = replies;
        this.output = output;
    }
    /**
     * Records what one frame shows; a failure only logs, the frame goes on. True when the frame
     * shows a word of Bunny's for the first time, written or not.
     */
    frame(frame, context, logger) {
        if (!frame.turnId)
            return false;
        const turn = { sessionId: frame.sessionId, turnId: frame.turnId };
        try {
            const facts = this.factsOf(turn, context);
            if (frame.kind === 'turn-terminal')
                this.ended(turn, facts, frame.data, context);
            return frame.kind === 'runtime-event' && this.event(turn, facts, frame.data, context);
        }
        catch (error) {
            logger.warn({ error: errorText(error) }, 'Bunny outbox record skipped; the output goes on');
            return false;
        }
    }
    /** A runtime event: the words it shows and the tools it called. True when it shows a word. */
    event(turn, facts, data, context) {
        let showsWord = false;
        if (context.eventId)
            for (const call of sendToUserCalls.take(turn.sessionId, context.eventId))
                showsWord = this.call(turn, facts, call) || showsWord;
        for (const call of streamMessage(data)?.tool_calls ?? [])
            if (call.tool_call_status === ToolCallStatus.Finished)
                facts.tools.add(call.tool_name);
        return showsWord;
    }
    /** A word the desktop took; what hears it never changes the stream. */
    heardWord(sessionId, turnId, logger) {
        try {
            this.output?.word(sessionId, turnId);
        }
        catch (error) {
            logger.warn({ error: errorText(error) }, 'Bunny first-word wait not reported');
        }
    }
    /**
     * One `send_to_user` call the user sees: one record, its messages in order, with the message the
     * notification points at; written when the call is first shown, and never changed (6.1). True
     * when this frame shows it first.
     */
    call(turn, facts, call) {
        const shownKey = `${call.messageId}:${call.toolCallId}`;
        if (facts.shown.has(shownKey))
            return false;
        facts.shown.add(shownKey);
        this.outbox.append({
            kind: 'message',
            ...turn,
            ...originOf(facts),
            payload: {
                toolCallId: call.toolCallId,
                messageId: call.messageId,
                messages: [...call.messages],
            },
            dedupeKey: outboxMessageKey({
                ...turn,
                messageId: call.messageId,
                toolCallId: call.toolCallId,
            }),
        });
        return true;
    }
    /**
     * The Turn's end (6.1): how it ended, what woke it, and what the IM outlet reads instead of the
     * Turn's tool calls. Where the reply goes is read from the Turn's source, as before.
     */
    ended(turn, facts, data, context) {
        this.turns.delete(turnKey(turn));
        this.output?.turnEnded(turn.sessionId, turn.turnId);
        const end = recordOf(data);
        const sourceContext = facts.provenance?.sourceContext;
        // Only a runtime event's end reaches the terminal observer, and so the IM outlet.
        const reply = context.event ? channelTurnEnd(context.event) : undefined;
        const written = this.outbox.append({
            kind: 'main_turn_ended',
            ...turn,
            ...originOf(facts),
            payload: {
                status: stringOf(end['status']) ?? 'completed',
                ...(stringOf(end['error']) ? { error: stringOf(end['error']) } : {}),
                wakeReasons: [...(facts.wakeReasons ?? [])],
                ...(facts.provenance ? { source: facts.provenance.source } : {}),
                ...sourceFacts(sourceContext),
                closed: facts.tools.has(CLOSE_TOOL),
                asked: facts.tools.has(ASK_TOOL),
                sentBack: facts.tools.has(SEND_BACK_TOOL),
                retriedOnFailure: reportRetriedOnFailure(sourceContext),
                ...(reply ? { reply: { ...reply } } : {}),
            },
            dedupeKey: mainTurnEndedKey(turn),
        });
        if (written.status === 'written' && reply)
            this.replies.claim({
                ...turn,
                ...(context.provenance ? { provenance: context.provenance } : {}),
            });
    }
    factsOf(turn, context) {
        const key = turnKey(turn);
        let facts = this.turns.get(key);
        if (!facts) {
            facts = { tools: new Set(), shown: new Set() };
            this.turns.set(key, facts);
            if (this.turns.size > MAX_TRACKED_TURNS)
                this.turns.delete(this.turns.keys().next().value);
        }
        facts.wakeReasons ??= context.wakeReasons;
        facts.provenance ??= context.provenance;
        return facts;
    }
}
/**
 * The IM chat a Turn's work came from, from the source its frames carried; none for a Turn the
 * desktop started. Address fields only: the chat's transport token stays in memory (6.2).
 */
function originOf(facts) {
    const channel = turnOriginChannel(facts.provenance);
    return channel ? { originChannel: { ...channel } } : {};
}
/** The assistant message or chunk a runtime-event frame carries. */
function streamMessage(data) {
    const raw = typeof data === 'string' ? data : stringOf(recordOf(recordOf(data)['payload'])['stream_resp']);
    if (!raw)
        return undefined;
    let response;
    try {
        response = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    const value = recordOf(response);
    const message = value['agent_message'] ?? value['agent_message_chunk'];
    return isRecord(message) ? message : undefined;
}
/** The source facts the IM outlet reads: which schedule ran, which Turn this one continues. */
function sourceFacts(sourceContext) {
    const cronId = stringOf(sourceContext?.['cronId']);
    const continuedFromTurnId = stringOf(sourceContext?.['continuedFromTurnId']);
    return {
        ...(cronId ? { cronId } : {}),
        ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
    };
}
/** The report service marks a report Turn whose failed review it will deliver again. */
function reportRetriedOnFailure(sourceContext) {
    const report = recordOf(recordOf(sourceContext?.['origin'])['assignmentReport']);
    return report['retriedOnFailure'] === true;
}
function turnKey(turn) {
    return `${turn.sessionId}\0${turn.turnId}`;
}
function recordOf(value) {
    return isRecord(value) ? value : {};
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function stringOf(value) {
    return typeof value === 'string' && value ? value : undefined;
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=bunny-outbox-composition.js.map