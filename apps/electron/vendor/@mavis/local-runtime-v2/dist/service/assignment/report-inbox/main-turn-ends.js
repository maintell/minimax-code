/**
 * How long a main conversation's `main_turn_ended` event waits for that Turn to settle before the
 * Worker takes it up anyway. The terminal event comes before the Turn's end is committed; taken up
 * earlier, what waits for the Session would find it still running and wait again.
 */
const TURN_SETTLE_WAIT_MS = 10_000;
/** Main-conversation Turns seen settled, remembered this many. */
const MAX_SETTLED_TURNS = 256;
/** How a main conversation's Turn ended, as its `main_turn_ended` event says. */
const TURN_END_STATUS = {
    'session.finish': 'finished',
    'session.error': 'error',
    'session.abort': 'aborted',
};
export class MainTurnEnds {
    options;
    bunnyAgentName;
    /** `main_turn_ended` keys of Turns that settled, so one written after it is due at once. */
    settledTurns = new Set();
    /** `bunnyAgentName` names the agent whose root Session is the main conversation. */
    constructor(options, bunnyAgentName) {
        this.options = options;
        this.bunnyAgentName = bunnyAgentName;
    }
    /**
     * A Turn of `sessionId` has settled. A main conversation's `main_turn_ended` event becomes due
     * now: its terminal event came while the Session still read as running. What waited for the
     * Session goes out once the Worker takes that event up (spec 3.7), never straight from here.
     */
    settled(sessionId, turnId) {
        if (!turnId)
            return;
        const key = mainTurnEndKey(sessionId, turnId);
        this.settledTurns.add(key);
        const oldest = this.settledTurns.values().next().value;
        if (this.settledTurns.size > MAX_SETTLED_TURNS && oldest !== undefined)
            this.settledTurns.delete(oldest);
        this.options.inbox.dueNow(key);
    }
    /**
     * A Turn of a Bunny Session that is not the main conversation ended or settled: what waits for
     * it to go idle is due again now, as the reports held for it were tried again on its terminal
     * event and its settlement before (spec 3.5). Its terminal event can come while it still reads as
     * running; what finds it so waits again, and its settlement frees it once more. Only Bunny's own
     * Sessions assign, so no other Session has anything waiting for it and its Turns never touch the
     * store. A main conversation's waits end only with its `main_turn_ended` event (spec 3.7).
     */
    async freeWaiting(sessionId, turnId) {
        const session = await this.options.sessions.get(sessionId);
        if (!session || session.agentName !== this.bunnyAgentName)
            return;
        if (this.assignsBesideMain(session)) {
            this.options.inbox.wakeIdle(sessionId);
            return;
        }
        if (!turnId)
            return;
        const dedupeKey = mainTurnEndKey(sessionId, turnId);
        this.options.inbox.dueNow(dedupeKey);
        if (this.options.inbox.find(dedupeKey))
            return;
        // Pre-host preparation failures settle the main conversation without emitting a lifecycle
        // GlobalEvent; append the missing idle signal under the same dedupeKey so awaitingIdle
        // reports are released by the Worker without waiting for the 5-minute backstop.
        const nowMs = this.options.nowMs();
        try {
            this.options.inbox.append({
                type: 'main_turn_ended',
                producer: 'runtime',
                targetSessionId: sessionId,
                dedupeKey,
                payload: { turnId, status: 'settled' },
                notBeforeMs: nowMs,
            });
        }
        catch (error) {
            this.options.logger.warn({ sessionId, turnId, error: error instanceof Error ? error.message : String(error) }, 'Main conversation settled Turn end was not written to the inbox');
        }
    }
    /**
     * A Turn of a main conversation ended (finished, failed or aborted): one `main_turn_ended`
     * event, its end state in the payload. The inbox takes up what waited for that Session once the
     * Turn settled ({@link settled}), at the latest after {@link TURN_SETTLE_WAIT_MS}. Another Bunny
     * Session's Turn end frees what waits for it ({@link freeWaiting}).
     */
    async ended(event) {
        const { sessionId, turnId } = event.payload;
        const session = await this.options.sessions.get(sessionId);
        if (session?.agentName !== this.bunnyAgentName)
            return;
        if (this.assignsBesideMain(session))
            return this.options.inbox.wakeIdle(sessionId);
        if (!turnId)
            return;
        const dedupeKey = mainTurnEndKey(sessionId, turnId);
        const nowMs = this.options.nowMs();
        try {
            this.options.inbox.append({
                type: 'main_turn_ended',
                producer: 'runtime',
                targetSessionId: sessionId,
                dedupeKey,
                payload: { turnId, status: TURN_END_STATUS[event.type] },
                // A Session that no longer reads as running has its end committed already.
                notBeforeMs: this.settledTurns.has(dedupeKey) || session.status !== 'started'
                    ? nowMs
                    : nowMs + TURN_SETTLE_WAIT_MS,
            });
        }
        catch (error) {
            // The next Turn end and the next start take the waiting events up.
            this.options.logger.warn({ sessionId, turnId, error: error instanceof Error ? error.message : String(error) }, 'Main conversation Turn end was not written to the inbox');
        }
    }
    /** A Bunny Session other than the main conversation: one that may assign tasks and wait. */
    assignsBesideMain(session) {
        return session.agentName === this.bunnyAgentName && session.sessionType !== 'root';
    }
}
function mainTurnEndKey(sessionId, turnId) {
    return `main_turn_ended:${sessionId}:${turnId}`;
}
//# sourceMappingURL=main-turn-ends.js.map