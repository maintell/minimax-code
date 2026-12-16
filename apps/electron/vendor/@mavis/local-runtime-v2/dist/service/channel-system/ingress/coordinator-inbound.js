/**
 * Coordinator (Bunny) IM admission. A Connection bound to Bunny routes into
 * Bunny's single main conversation. On platforms whose binding carries a
 * creator proof (see {@link coordinatorRequiresCreatorProof}) its inbound
 * surface is deliberately narrower than an ordinary Agent's:
 *   - only the Bot owner's direct (p2p) messages are admitted; group traffic
 *     never reaches the main conversation (a mention gets a short notice,
 *     anything else is dropped silently);
 * Telegram proves its creator through the binding's own one-time claim code
 * (`telegram-store.ts`), so it runs the same gate.
 * On every platform:
 *   - `/new` / `/clear` never create a replacement conversation;
 *   - admitted text carries a one-line origin header so Bunny can tell the
 *     message came from an IM channel rather than the desktop composer.
 */
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { isP2pChat } from '../access-control/access.js';
import { channelPrefersZh } from './channel-inbound-helpers.js';
/** Internal reason surfaced on a rejected coordinator inbound. */
const COORDINATOR_ACCESS_DENIED_REASON = 'coordinator-owner-p2p-only';
export function isCoordinatorAgentName(agentName) {
    return isBunnyAgentName(agentName);
}
/**
 * Platforms whose Bunny binding stores a proof of the Bot creator: Feishu keeps
 * the app-registration `open_id`, WeChat the scanning account's
 * `ilink_user_id`, Telegram the owner recorded when the binding's one-time
 * claim code was presented. Only these run the creator + p2p gate below.
 *
 * A BotFather token says nothing about who owns the bot, so Telegram's proof is
 * only as strong as the claim code: nobody can present it except someone who
 * already has the desktop that bound the bot.
 */
const COORDINATOR_CREATOR_PROOF_PLATFORMS = new Set([
    'feishu',
    'telegram',
    'wechat',
    'qq',
]);
/**
 * Whether `platform` issues its own creator identity, as opposed to Telegram's
 * self-issued claim code. Both boundaries that were drawn against an unproven
 * Telegram stay where they were: its claim code proves who bound the bot, which
 * is enough to admit a chat, but not enough to authorize IM Computer Use or to
 * hand over a closed task's deliverables.
 */
export function coordinatorHasPlatformCreatorIdentity(platform) {
    return platform !== 'telegram' && coordinatorRequiresCreatorProof(platform);
}
/** Whether a coordinator route on `platform` must pass the Bot-creator gate. */
export function coordinatorRequiresCreatorProof(platform) {
    return COORDINATOR_CREATOR_PROOF_PLATFORMS.has(platform);
}
/**
 * Inbound gate for a coordinator route: the owner + p2p gate below on every
 * creator-proof platform.
 */
export async function gateCoordinatorInbound(ctx, lane, checkCreator) {
    if (!coordinatorRequiresCreatorProof(ctx.platform))
        return undefined;
    return denyCoordinatorInbound({
        ctx,
        lane,
        checkCreator: checkCreator ? (context) => checkCreator(context, 'inbound') : undefined,
    });
}
/**
 * Owner + p2p gate for a coordinator route. Returns the terminal inbound
 * result when the message must not enter the main conversation, undefined
 * when it may proceed. Missing registration proof fails closed.
 */
async function denyCoordinatorInbound(input) {
    const { ctx, lane, checkCreator } = input;
    const isZh = channelPrefersZh(ctx.platform);
    if (!isP2pChat(ctx.chatType)) {
        return {
            handled: true,
            lane,
            accessDeniedReason: COORDINATOR_ACCESS_DENIED_REASON,
            // Replying to every group message would spam the group; answer only
            // when the Bot was explicitly mentioned.
            ...(ctx.hasMention
                ? {
                    reply: isZh
                        ? 'Bunny 暂不支持群聊，请私聊我。'
                        : 'Bunny does not support group chats yet. Please message me directly.',
                }
                : {}),
        };
    }
    // Registration proof only. Historical first-DM owner rows are never consulted.
    try {
        if ((await checkCreator?.(ctx)) === true)
            return undefined;
    }
    catch {
        // Identity storage/provider failures cannot authorize access.
    }
    return {
        handled: true,
        lane,
        accessDeniedReason: COORDINATOR_ACCESS_DENIED_REASON,
        reply: unverifiedCreatorReply(ctx.platform),
    };
}
/** What an unproven sender is told, per platform. */
function unverifiedCreatorReply(platform) {
    const zh = channelPrefersZh(platform);
    if (platform === 'wechat') {
        return zh
            ? '请用绑定 Bunny 时扫码的微信私聊我。如果是你本人，请在桌面的 Bunny 设置 → 远程中重新扫码连接微信。'
            : 'Please message me directly from the WeChat account used to scan the QR code when binding Bunny. If that is you, re-scan to connect WeChat in Bunny Settings -> Remote on Desktop.';
    }
    if (platform === 'telegram') {
        return zh
            ? 'Bunny 只接受已确认身份的主人私聊。请在桌面端查看确认码并私聊发送给我；如果找不到确认码，请在桌面的 Bunny 设置 → 远程中重新连接 Telegram。'
            : 'Bunny only accepts its verified owner in a direct message. Send the confirmation code shown on Desktop to this bot; if you cannot find it, reconnect Telegram in Bunny Settings -> Remote on Desktop.';
    }
    if (platform === 'qq') {
        return zh
            ? '请用桌面上配对的 QQ 账号私聊 Bunny。'
            : 'Please message Bunny using the QQ account paired on Desktop.';
    }
    return zh
        ? 'Bunny 仅接受已验证的 Bot 创建者私聊。旧绑定或身份缺失时，请在桌面重新完成 Bot 创建授权。'
        : 'Bunny only accepts its verified Bot creator. Legacy or unverified bindings require Bot creation authorization on Desktop.';
}
/** `/new` and `/clear` reply for a coordinator route: no new conversation. */
export function coordinatorNewCommandReply(platform) {
    return channelPrefersZh(platform)
        ? 'Bunny 只有一个主对话，无需新建；继续发消息即可。'
        : 'Bunny has a single main conversation, so there is nothing to start; just keep messaging.';
}
const PLATFORM_LABEL_ZH = {
    feishu: '飞书',
    telegram: 'Telegram',
    qq: 'QQ',
    wechat: '微信',
};
const PLATFORM_LABEL_EN = {
    feishu: 'Feishu',
    telegram: 'Telegram',
    qq: 'QQ',
    wechat: 'WeChat',
};
/**
 * One-line origin header prepended to an admitted coordinator message. It is
 * built only after {@link denyCoordinatorInbound} admitted the message, and
 * that gate admits only the verified Bot creator's direct messages, so the
 * sender is the owner. The platform sender id stays out of the conversation
 * text; the Turn's channelContext still carries it.
 */
function coordinatorOriginHeader(ctx) {
    if (channelPrefersZh(ctx.platform)) {
        const chat = isP2pChat(ctx.chatType) ? '私聊' : '群聊';
        return `[来自${PLATFORM_LABEL_ZH[ctx.platform]} · ${chat} · 发送者：本人]`;
    }
    const chat = isP2pChat(ctx.chatType) ? 'direct message' : 'group chat';
    return `[From ${PLATFORM_LABEL_EN[ctx.platform]} · ${chat} · sender: owner]`;
}
export function withCoordinatorOrigin(ctx, text) {
    return `${coordinatorOriginHeader(ctx)}\n${text}`;
}
//# sourceMappingURL=coordinator-inbound.js.map