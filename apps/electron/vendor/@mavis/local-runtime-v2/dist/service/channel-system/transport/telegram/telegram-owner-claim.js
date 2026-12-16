/**
 * First-DM ownership claim for a Telegram binding.
 *
 * While a binding still owes a claim code, the bot belongs to nobody: every
 * inbound update is either the one message that presents the code, or it is
 * dropped. Nothing reaches the Agent, so a stranger who messages a freshly
 * bound bot first can never become its owner.
 *
 * Both inbound entries (long polling and the webhook route) call this before
 * they dispatch, so the gate cannot be bypassed by choosing an entry point.
 */
import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { readFirstString } from '../../record-read.js';
import { readTelegramOwnerClaimCandidate } from './telegram-claim-code.js';
/** `handled: true` means the update must not be dispatched any further. */
export async function interceptTelegramOwnerClaim(deps, update) {
    const record = await deps.store.get(deps.agentName);
    if (!record?.pendingOwnerClaimCode)
        return { handled: false };
    const attempt = readClaimAttempt(update);
    if (!attempt.ok)
        return rejectClaim(deps, attempt.reason);
    // Without an owner store the claim could not be completed, so the code stays
    // unconsumed rather than being burnt on a claim nobody can honour.
    if (!deps.ownerStore)
        return rejectClaim(deps, 'owner_store_unavailable');
    const claimed = await deps.store.claimOwnerWithCode({
        agentName: deps.agentName,
        code: attempt.code,
        userId: attempt.senderId,
        ...(record.botId ? { botId: record.botId } : {}),
    });
    if (!claimed.ok)
        return rejectClaim(deps, claimed.reason);
    await deps.ownerStore.setOwner(deps.clientName, attempt.senderId, {
        ...(readFirstString(attempt.from, ['username', 'first_name'])
            ? { ownerName: readFirstString(attempt.from, ['username', 'first_name']) }
            : {}),
        source: 'telegram_claim',
    });
    logger.info({
        scope: 'channel.owner',
        op: 'telegram_owner_claimed',
        agentName: deps.agentName,
        clientName: deps.clientName,
    }, 'Telegram binding owner claimed with the one-time code');
    await confirmClaim(deps, record.botToken, attempt);
    return { handled: true };
}
/** Silent drop: never the presented code, never the bot token. */
function rejectClaim(deps, reason) {
    logger.warn({
        scope: 'channel.owner',
        op: 'telegram_claim_rejected',
        reason,
        agentName: deps.agentName,
        clientName: deps.clientName,
    }, 'Telegram inbound dropped: binding owner is not claimed yet');
    return { handled: true };
}
/** The message shape a code may arrive in; anything else is a drop reason. */
function readClaimSender(update) {
    if (isRecord(update.callback_query))
        return { ok: false, reason: 'callback_query' };
    const message = firstRecord(update, ['message', 'edited_message', 'channel_post']);
    if (!message)
        return { ok: false, reason: 'unsupported_update' };
    const chat = recordOrEmpty(message.chat);
    const from = recordOrEmpty(message.from);
    const senderId = stringish(from.id);
    if (readFirstString(chat, ['type']) !== 'private')
        return { ok: false, reason: 'not_private' };
    if (!senderId)
        return { ok: false, reason: 'missing_sender' };
    if (from.is_bot === true)
        return { ok: false, reason: 'sender_is_bot' };
    return { ok: true, chatId: stringish(chat.id), from, message, senderId };
}
function readClaimAttempt(update) {
    const sender = readClaimSender(update);
    if (!sender.ok)
        return sender;
    const code = readTelegramOwnerClaimCandidate(readFirstString(sender.message, ['text', 'caption']) ?? '');
    if (!code)
        return { ok: false, reason: 'no_code' };
    return {
        ok: true,
        code,
        chatId: sender.chatId,
        from: sender.from,
        senderId: sender.senderId,
    };
}
/** Best-effort confirmation; the claim is already committed either way. */
async function confirmClaim(deps, botToken, attempt) {
    if (!attempt.chatId)
        return;
    try {
        await deps.senderFactory(botToken).sendText(attempt.chatId, claimConfirmedText(attempt.from));
    }
    catch (err) {
        logger.warn({ err, scope: 'channel.owner', op: 'telegram_owner_claimed', agentName: deps.agentName }, 'Telegram owner claim confirmation could not be delivered');
    }
}
/** Chinese for a `zh*` Telegram client, English for everyone else. */
function claimConfirmedText(from) {
    const language = readFirstString(from, ['language_code'])?.toLowerCase() ?? '';
    return language.startsWith('zh')
        ? '身份已确认，现在可以直接发消息对话了。'
        : 'Identity confirmed. You can start chatting now.';
}
function firstRecord(raw, keys) {
    for (const key of keys) {
        if (isRecord(raw[key]))
            return raw[key];
    }
    return undefined;
}
function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function recordOrEmpty(value) {
    return isRecord(value) ? value : {};
}
function stringish(value) {
    if (typeof value === 'string' && value.trim())
        return value.trim();
    if (typeof value === 'number' && Number.isFinite(value))
        return String(value);
    return undefined;
}
//# sourceMappingURL=telegram-owner-claim.js.map