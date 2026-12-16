/**
 * The stream projection's writer (event-driven spec 6.4): the frames the Agent's runtime events and
 * its Turn ends project to. A capability owner may wrap it for the Sessions it selects, after the
 * Session system is built; the choice is made at each frame. Every other Session's frames, and
 * every other writer of the Session stream (committed messages, compaction, safety reconcile,
 * query collapse, child executions), go to the stream directly.
 */
export function createSessionStreamProjection(stream) {
    const direct = { write: (input) => stream.write(input) };
    const wrapped = [];
    return {
        writer: {
            write: (input, context) => (wrapped.find((entry) => selected(entry.selects, input.sessionId))?.writer ?? direct).write(input, context),
        },
        /** Wraps the writer for the Sessions `selects` answers true for. */
        wrap(selects, wrapper) {
            wrapped.push({ selects, writer: wrapper(direct) });
        },
    };
}
/** A choice that fails selects nothing: the frame goes to the stream as it would unwrapped. */
function selected(selects, sessionId) {
    try {
        return selects(sessionId);
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=projection-writer.js.map