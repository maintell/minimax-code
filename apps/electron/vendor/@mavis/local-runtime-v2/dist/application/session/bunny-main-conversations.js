/** Sessions whose Agent is remembered; each Session's Agent is fixed when it is created. */
const MAX_REMEMBERED_SESSIONS = 4096;
/**
 * A coordinator's main conversation is its Agent's current Root, the Session its tasks report
 * back to (event-driven spec 2.1, 5.2, 6.1); another Session of the Agent is not. Judged
 * synchronously, from memory, so no frame and no input waits on it: each Session's Agent is read
 * once and remembered, and each coordinator's Root is read once and read again whenever it may have
 * changed: a Root replacement publishes `agent.updated`, and a Root a read creates (the first
 * Bunny entry) publishes `session.created` of a root Session. Until the Root is known, and when
 * anything here fails, no Session of that Agent is a main conversation: its inputs and frames go
 * their own way, as before there was an inbox.
 */
export function createMainConversations(input) {
    const agents = new Map();
    const roots = new Map();
    /** A read of an Agent's Root started before its latest update is not kept. */
    const generations = new Map();
    const loads = new Map();
    const agentOf = (sessionId) => {
        const known = agents.get(sessionId);
        if (known !== undefined)
            return known;
        const agent = input.ownership.agentOf?.(sessionId);
        if (!agent)
            return undefined;
        agents.set(sessionId, agent);
        const oldest = agents.keys().next();
        if (agents.size > MAX_REMEMBERED_SESSIONS && !oldest.done)
            agents.delete(oldest.value);
        return agent;
    };
    /** Starts a read of the Agent's Root unless one runs; the read is kept until it settles. */
    const startLoad = (agentName) => {
        if (loads.has(agentName))
            return;
        const generation = generations.get(agentName) ?? 0;
        const read = (async () => {
            try {
                const root = await input.currentRoot(agentName);
                if ((generations.get(agentName) ?? 0) !== generation)
                    return;
                if (root)
                    roots.set(agentName, root);
                else
                    roots.delete(agentName);
            }
            catch {
                // Unknown for now: the next judgement reads it again.
            }
            finally {
                // A read an update overtook leaves the newer read in place.
                if ((generations.get(agentName) ?? 0) === generation)
                    loads.delete(agentName);
            }
        })();
        loads.set(agentName, read);
    };
    const load = (agentName) => {
        startLoad(agentName);
        return loads.get(agentName) ?? Promise.resolve();
    };
    const unsubscribe = input.events.subscribe({
        next: (event) => {
            const agentName = rootChangeOf(event);
            if (agentName === undefined)
                return;
            generations.set(agentName, (generations.get(agentName) ?? 0) + 1);
            roots.delete(agentName);
            loads.delete(agentName);
            startLoad(agentName);
        },
    });
    return {
        isMain: (sessionId) => {
            try {
                if (input.ownership.isAssignedTask(sessionId))
                    return false;
                const agentName = agentOf(sessionId);
                if (!agentName)
                    return false;
                if (input.ownership.standing({ sessionId, agentName }) !== 'coordinator')
                    return false;
                const root = roots.get(agentName);
                if (root === undefined) {
                    startLoad(agentName);
                    return false;
                }
                return root === sessionId;
            }
            catch {
                return false;
            }
        },
        load,
        close: unsubscribe,
    };
}
/** The Agent whose Root may have changed with this event: replaced, or created by a read. */
function rootChangeOf(event) {
    const payload = event.payload;
    const changes = event.type === 'agent.updated' ||
        (event.type === 'session.created' && payload.sessionType === 'root');
    return changes && typeof payload.agentName === 'string' ? payload.agentName : undefined;
}
//# sourceMappingURL=bunny-main-conversations.js.map