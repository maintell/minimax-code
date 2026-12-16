import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
/**
 * The Agent's display name, or `undefined` when it cannot be resolved or is
 * identical to the internal name — the same rule `bot_name` follows.
 */
async function resolveAgentDisplayName(host, agentName) {
    if (!host.getLocalAgent)
        return undefined;
    try {
        const displayName = (await host.getLocalAgent(agentName))?.displayName?.trim();
        if (!displayName || displayName === agentName)
            return undefined;
        return displayName;
    }
    catch {
        return undefined;
    }
}
/**
 * `undefined` when this host has no IM capability at all, so the tools are not
 * registered. The port is read per call, so a subsystem bound after assembly
 * still answers instead of failing at assembly time.
 */
export function buildImNotifyAdapter(host) {
    if (!host.channelCapabilityEnabled)
        return undefined;
    try {
        host.requireChannelPort('IM notification');
    }
    catch {
        return undefined;
    }
    return {
        // Each display name is its own host lookup, so they resolve concurrently;
        // `Promise.all` keeps the order `listImBots` returned.
        listBots: async (ctx, input) => {
            // One host lookup per distinct Agent for this whole call: the scope filter
            // and the `agent_display_name` projection share this cache, so an Agent is
            // never looked up twice in one listing.
            const displayNames = new Map();
            const lookupDisplayName = (agentName) => {
                let pending = displayNames.get(agentName);
                if (!pending) {
                    pending = resolveAgentDisplayName(host, agentName);
                    displayNames.set(agentName, pending);
                }
                return pending;
            };
            const requested = typeof input?.agent === 'string' ? input.agent.trim() : '';
            // Stated explicitly on every path: an omitted `agent` must narrow to the
            // current conversation's Agent, never widen to every Agent.
            let scope;
            if (!requested) {
                scope = {
                    scope: 'current',
                    ...(ctx.agentName ? { agentName: ctx.agentName } : {}),
                    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
                };
            }
            else if (requested.toLowerCase() === 'all') {
                scope = { scope: 'all' };
            }
            else {
                scope = { scope: 'agent', agent: requested, resolveAgentDisplayName: lookupDisplayName };
            }
            const bots = await host.requireChannelPort('IM notification').listImBots(scope);
            return await Promise.all(bots.map(async (bot) => {
                const agentDisplayName = await lookupDisplayName(bot.agent);
                return {
                    ...bot,
                    ...(agentDisplayName ? { agent_display_name: agentDisplayName } : {}),
                };
            }));
        },
        send: async (ctx, input, signal) => host.requireChannelPort('IM notification').sendImNotification({
            sessionId: ctx.sessionId,
            ...(ctx.agentName ? { agentName: ctx.agentName } : {}),
            // Generic owners read the coordinator capability, never the Bunny name.
            coordinator: isCoordinatorAgent(ctx.coordination),
            content: input.content,
            files: input.files.map((file) => ({
                path: file.path,
                ...(file.name ? { name: file.name } : {}),
            })),
            ...(input.bot ? { bot: input.bot } : {}),
            ...(input.target ? { target: input.target } : {}),
            ...(signal ? { signal } : {}),
        }),
    };
}
//# sourceMappingURL=host-im-notify-adapter.js.map