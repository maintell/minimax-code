import { collectMessageAssetItems, isHttpUrl } from '@mavis/shared/asset-markup';
export function deliveredFiles(message) {
    if (message.role !== 'assistant' || !message.msgContent)
        return [];
    const content = message.msgContent;
    const declared = collectMessageAssetItems(content, {
        includeDeclaredLinks: true,
        includeStandaloneMedia: false,
    });
    const paths = new Set(declared.map((item) => item.path));
    return collectMessageAssetItems(content, { includeDeclaredLinks: true })
        .filter((item) => paths.has(item.path) || item.role || isHttpUrl(item.path))
        .map(({ path, role }) => (role ? { path, role } : { path }));
}
function snapshotMatches(message, view) {
    if (!message.turnId)
        return false;
    if (message.timestamp === undefined)
        return true;
    const at = Number(message.timestamp);
    return ((view.turnStartedAt === undefined || at >= Number(view.turnStartedAt)) &&
        (view.turnEndedAt === undefined || at <= Number(view.turnEndedAt)));
}
async function* messagePages(client, sessionId) {
    const cursors = new Set();
    let before;
    for (;;) {
        const page = await client.getMessages({ id: sessionId, limit: 50, before });
        yield page.messages ?? [];
        if (!page.hasMore && !page.nextCursor)
            return;
        if (!page.nextCursor || cursors.has(page.nextCursor))
            throw new Error('Invalid message cursor');
        before = page.nextCursor;
        cursors.add(before);
    }
}
export async function readTurnMessages(client, sessionId, target) {
    const history = [];
    for await (const messages of messagePages(client, sessionId)) {
        if (!target)
            return messages;
        const matches = messages.filter((message) => typeof target === 'string'
            ? (message.turnId ?? Reflect.get(message, 'turn_id')) === target
            : snapshotMatches(message, target));
        history.unshift(...matches);
        // 页内按时间正序排列。命中页首时，前一页还可能有同一轮的消息。
        if (history.length && (!matches.length || matches[0] !== messages[0]))
            break;
    }
    // 快照没有轮次 ID。时间范围内有多轮时保留待恢复状态，不能猜测或提交空报告。
    if (typeof target !== 'string' && new Set(history.map((msg) => msg.turnId)).size !== 1)
        return [];
    return history;
}
//# sourceMappingURL=turn-history.js.map