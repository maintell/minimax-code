/**
 * Migration copy (MR1) of v1 `channels/adapters/feishu/feishu-user.ts`.
 */
import { FEISHU_OPEN_API_BASE_URL } from './feishu-adapter-utils.js';
export async function getFeishuUserDisplayName(input) {
    const id = input.openId.trim();
    if (!id)
        return undefined;
    const cached = input.cache.get(id);
    if (cached)
        return cached;
    const token = await input.ensureToken();
    const apiBase = (input.apiBaseUrl ?? FEISHU_OPEN_API_BASE_URL).replace(/\/$/u, '');
    const url = new URL(`${apiBase}/contact/v3/users/${encodeURIComponent(id)}`);
    url.searchParams.set('user_id_type', 'open_id');
    const response = await input.fetcher(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await input.assertOkAndParse(response, 'getUserDisplayName'));
    const user = body.data?.user;
    const name = user?.name?.trim() || user?.nickname?.trim() || user?.en_name?.trim();
    if (!name)
        return undefined;
    input.cache.set(id, name);
    return name;
}
//# sourceMappingURL=feishu-user.js.map