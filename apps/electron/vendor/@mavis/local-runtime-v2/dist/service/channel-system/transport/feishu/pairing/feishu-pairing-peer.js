/**
 * Temporary Feishu long connection used only while a desktop AKSK pairing is
 * pending. It listens for `im.message.receive_v1`, hands every event to the
 * pairing service as a plain message, and never dispatches anything into an
 * Agent queue.
 *
 * The confirmation reply is sent over REST, not over this socket, so it still
 * works after the temporary connection has been torn down.
 */
import { settleInBackground } from '../../../../../infra/async/settle.js';
import { feishuOpenApiOrigin, resolveFeishuOpenApiOrigin, } from '../feishu-adapter-utils.js';
import { requestFeishuTenantAccessToken } from './feishu-credentials.js';
/**
 * Default peer over `@larksuiteoapi/node-sdk`. The SDK is an optional runtime
 * dependency loaded by specifier so bundlers cannot see it.
 */
export function createFeishuPairingPeer(input) {
    let handler;
    let client;
    const send = input.fetchImpl ?? ((url, init) => fetch(url, init));
    const origin = resolveFeishuOpenApiOrigin({ brand: input.brand });
    return {
        onMessage(next) {
            handler = next;
        },
        async start() {
            const sdk = (await import('@larksuiteoapi/node-sdk'));
            const dispatcher = new sdk.EventDispatcher({});
            dispatcher.register({
                'im.message.receive_v1': async (data) => {
                    const message = readFeishuPairingMessage(data);
                    if (message)
                        handler?.(message);
                },
            });
            const started = new sdk.WSClient({
                appId: input.appId,
                appSecret: input.appSecret,
                ...(input.brand ? { domain: feishuOpenApiOrigin(input.brand) } : {}),
            });
            client = started;
            await started.start({ eventDispatcher: dispatcher });
        },
        stop() {
            handler = undefined;
            const closing = client;
            client = undefined;
            if (closing?.close)
                settleInBackground(closeQuietly(closing));
        },
        async sendText(chatId, text) {
            const token = await requestFeishuTenantAccessToken({
                appId: input.appId,
                appSecret: input.appSecret,
                ...(input.brand ? { brand: input.brand } : {}),
                fetchImpl: input.fetchImpl,
            });
            const response = await send(`${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json; charset=utf-8',
                },
                body: JSON.stringify({
                    receive_id: chatId,
                    msg_type: 'text',
                    content: JSON.stringify({ text }),
                }),
            });
            if (!response.ok)
                throw new Error('Feishu rejected the pairing confirmation message');
        },
    };
}
/** Teardown is best-effort: a failing close must not surface to the caller. */
async function closeQuietly(client) {
    try {
        await client.close?.();
    }
    catch {
        // The temporary connection is already being torn down.
    }
}
/**
 * Reduce one raw `im.message.receive_v1` payload to the fields pairing needs.
 * Returns undefined for anything that is not a message event.
 *
 * @internal Exported only for focused tests.
 */
export function readFeishuPairingMessage(data) {
    const event = readEventRecord(data);
    if (!event)
        return undefined;
    const message = isRecord(event.message) ? event.message : undefined;
    if (!message)
        return undefined;
    return {
        chatType: readString(message.chat_type),
        messageType: readString(message.message_type),
        text: readTextContent(message.content) ?? '',
        senderOpenId: readSenderOpenId(event),
        chatId: readString(message.chat_id),
    };
}
/** The event record, whether the SDK wrapped it in `payload` / `event` or not. */
function readEventRecord(data) {
    const payload = isRecord(data) && isRecord(data.payload) ? data.payload : data;
    if (!isRecord(payload))
        return undefined;
    return isRecord(payload.event) ? payload.event : payload;
}
function readSenderOpenId(event) {
    const sender = isRecord(event.sender) ? event.sender : undefined;
    const senderId = sender && isRecord(sender.sender_id) ? sender.sender_id : undefined;
    return senderId ? readString(senderId.open_id) : undefined;
}
/** A text message carries its body as a JSON string (`{"text":"…"}`). */
function readTextContent(content) {
    if (typeof content !== 'string')
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(content);
    }
    catch {
        return undefined;
    }
    if (!isRecord(parsed))
        return undefined;
    return typeof parsed.text === 'string' ? parsed.text : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
//# sourceMappingURL=feishu-pairing-peer.js.map