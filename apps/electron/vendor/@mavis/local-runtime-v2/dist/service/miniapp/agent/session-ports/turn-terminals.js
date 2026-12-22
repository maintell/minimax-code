function isTerminalEvent(event) {
    return (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort');
}
/**
 * A `session.run` text steered into someone else's turn, or put back and run in a turn the queue
 * opened, has no completion promise of its own; the session's terminal events stand in for it.
 * Started before the text is handed over, so a turn cannot end unseen.
 */
export function watchTurnTerminals(ports, sessionId) {
    const endedTurns = new Set();
    const waiting = new Map();
    let disposed = false;
    let listening = true;
    const unsubscribe = ports.eventBus.subscribe({
        next(event) {
            if (!isTerminalEvent(event))
                return;
            const { payload } = event;
            if (payload.sessionId !== sessionId || !payload.turnId)
                return;
            endedTurns.add(payload.turnId);
            waiting.get(payload.turnId)?.resolve();
            waiting.delete(payload.turnId);
            stopWhenIdle();
        },
    });
    const stopWhenIdle = () => {
        if (!listening || !disposed || waiting.size > 0)
            return;
        listening = false;
        unsubscribe();
    };
    return {
        ended(turnId) {
            if (endedTurns.has(turnId))
                return Promise.resolve();
            const known = waiting.get(turnId);
            if (known)
                return known.promise;
            let resolve;
            const promise = new Promise((done) => {
                resolve = done;
            });
            waiting.set(turnId, { promise, resolve });
            return promise;
        },
        dispose() {
            disposed = true;
            stopWhenIdle();
        },
    };
}
//# sourceMappingURL=turn-terminals.js.map