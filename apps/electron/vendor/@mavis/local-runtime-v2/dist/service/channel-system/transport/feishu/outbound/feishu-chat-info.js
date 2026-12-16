/**
 * Feishu group display name, used only to decorate the `listIMBots` listing.
 *
 * Kept out of the sender so the sender stays inside the file budget. The read
 * may need an extra app permission, so every failure is a plain `undefined`
 * and the call is bounded: it must never hold up a listing.
 */
/** Bounded so a slow or unauthorized read cannot stall a bot listing. */
const CHAT_INFO_TIMEOUT_MS = 3000;
/**
 * `GET /im/v1/chats/{chat_id}` → the chat's display name, or `undefined` when
 * the platform refuses, times out, or answers without a usable name.
 */
export async function fetchFeishuChatName(fetcher, apiBase, getToken, chatId) {
    if (!chatId)
        return undefined;
    try {
        const response = await fetcher(`${apiBase}/im/v1/chats/${encodeURIComponent(chatId)}`, {
            headers: { Authorization: `Bearer ${await getToken()}` },
            signal: AbortSignal.timeout(CHAT_INFO_TIMEOUT_MS),
        });
        const body = (await response.json());
        if (!response.ok || body?.code !== 0)
            return undefined;
        const name = body.data?.name;
        return typeof name === 'string' && name.trim() ? name.trim() : undefined;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=feishu-chat-info.js.map