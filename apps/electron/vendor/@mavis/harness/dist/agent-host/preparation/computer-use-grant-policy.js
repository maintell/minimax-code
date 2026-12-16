import { arrivedThroughChannel } from '../assembly-context.js';
/** The policy in force. Each switch documents its current value and what changing it means. */
export const COMPUTER_USE_GRANT_POLICY = Object.freeze({
    channel: Object.freeze({
        enabled: true,
        platforms: Object.freeze(['feishu', 'wechat']),
        chatTypes: Object.freeze(['p2p']),
    }),
    subAgentsInheritParentSelection: false,
});
/**
 * The grant path this Turn's own user message opens, under `policy`, or undefined.
 *
 * On the local desktop path any direct person-authored message qualifies once host preconditions
 * (trusted Plugin enabled, global switch on) hold; `intentMentioned` says whether an IM message
 * names the trusted Plugin (`detectReferencedOfficialHostCapabilityPlugins`).
 */
export function computerUseGrantSource(input, policy = COMPUTER_USE_GRANT_POLICY) {
    const { session, request } = input;
    if (!isPersonAuthoredTurn(session, request))
        return undefined;
    if (isChannelTurn(request)) {
        return input.intentMentioned && isChannelGrantMessage(request, policy.channel)
            ? 'channel'
            : undefined;
    }
    return isDesktopGrantMessage(request) ? 'desktop' : undefined;
}
/**
 * Re-evaluates an active coordinator Turn's grant when a steered message joins the Turn.
 * Never escalates an ungranted Turn; revokes an existing grant if the steered message comes from
 * Remote Control, an unverified channel, or a non-person producer.
 */
export function reconcileSteeredComputerUseGrant(input) {
    const policy = input.policy ?? COMPUTER_USE_GRANT_POLICY;
    const steeredRequest = {
        input: input.steering.message,
        genuineUserQueryText: input.steering.genuineUserQueryText,
        provenance: input.steering.provenance.source === 'composer-steer'
            ? { ...input.steering.provenance, source: 'api' }
            : input.steering.provenance,
    };
    const route = computerUseGrantRoute(steeredRequest, policy);
    if (!input.currentSource)
        return { computerUseGrantRoute: route };
    const steeredSource = computerUseGrantSource({
        session: input.session,
        request: steeredRequest,
        intentMentioned: input.intentMentioned,
    }, policy);
    return {
        ...(steeredSource ? { computerUseGrantSource: steeredSource } : {}),
        computerUseGrantRoute: route,
    };
}
export function computerUseGrantRoute(request, policy = COMPUTER_USE_GRANT_POLICY) {
    if (isChannelTurn(request)) {
        const channel = request.input.channelContext;
        return channel && isChannelGrantSurface(channel, policy.channel)
            ? 'channel'
            : 'channel_unsupported';
    }
    return request.provenance.sourceContext?.remoteControl === true ? 'remote_control' : 'desktop';
}
/** The chat itself is one the channel policy grants in: switched on, listed platform and type. */
function isChannelGrantSurface(channel, policy) {
    if (!policy.enabled || !policy.platforms.includes(channel.platform))
        return false;
    return Boolean(channel.chatType && policy.chatTypes.includes(channel.chatType));
}
/** A Turn whose input, or any message batched into it, arrived through an IM channel. */
export function isChannelTurn(request) {
    return arrivedThroughChannel(request) || request.provenance.source.startsWith('channel:');
}
/**
 * The parent Session whose selection a sub-Agent uses under `policy`, or undefined when it uses
 * none (the current policy).
 */
export function computerUseInheritanceParent(session, policy = COMPUTER_USE_GRANT_POLICY) {
    if (!policy.subAgentsInheritParentSelection || session.sessionKind !== 'task')
        return undefined;
    return session.parentSessionId?.trim() || undefined;
}
/**
 * A message a person wrote for this Turn: not a continuation (no new message), not a Cron or
 * sub-Agent Session, and no message in the Turn written by another producer (`origin`).
 */
function isPersonAuthoredTurn(session, request) {
    if (request.executionMode === 'continuation')
        return false;
    if (session.archived || session.originCronId)
        return false;
    if (session.sessionKind !== 'conversation' && session.sessionKind !== 'channel')
        return false;
    return !request.input.origin && !request.input.queuedMessages?.some((message) => message.origin);
}
/** Desktop path: typed in a local MCode client (excludes Remote Control and explicit opt-out). */
function isDesktopGrantMessage(request) {
    return (request.provenance.source === 'api' &&
        request.provenance.sourceContext?.remoteControl !== true &&
        request.input.computerUse?.enable !== false);
}
/**
 * IM path, Turn-level half: a direct message on a listed platform, every batched message from
 * the same chat and sender. Sender verification is the runtime's half.
 */
function isChannelGrantMessage(request, policy) {
    const channel = request.input.channelContext;
    if (!channel?.chatId || !channel.senderId)
        return false;
    if (!isChannelGrantSurface(channel, policy))
        return false;
    return (request.input.queuedMessages ?? []).every((message) => message.channelContext?.platform === channel.platform &&
        message.channelContext.chatId === channel.chatId &&
        message.channelContext.senderId === channel.senderId);
}
//# sourceMappingURL=computer-use-grant-policy.js.map