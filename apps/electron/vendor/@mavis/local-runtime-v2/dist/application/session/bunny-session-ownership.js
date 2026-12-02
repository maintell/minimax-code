import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
/**
 * Whether the session belongs to the Bunny agent itself.
 *
 * Generic owners (the MiniApp suggestion gate, for example) read this instead
 * of the agent name, so the Bunny name check stays inside a Bunny-owned module
 * and the shared code keeps its recorded baseline.
 */
export function isBunnyOwnedSession(session) {
    return Boolean(session?.agentName && isBunnyAgentName(session.agentName));
}
//# sourceMappingURL=bunny-session-ownership.js.map