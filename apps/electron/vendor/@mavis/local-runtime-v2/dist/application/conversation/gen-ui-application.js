import { AppError } from '../errors.js';
import { GenUiWidgetStoreError } from '../../service/gen-ui/index.js';
const GEN_UI_TOOL_NAME = 'show_widget';
/**
 * 从显示消息里找出 `show_widget` 调用（`tool_calls[].tool_name / tool_call_id`）。
 * 不依赖消息的具体嵌套层级，逐层查找带这两个字段的对象。
 */
export function collectShowWidgetCallIds(messages) {
    const ids = new Set();
    const pending = [...messages];
    while (pending.length > 0) {
        const value = pending.pop();
        if (!value || typeof value !== 'object')
            continue;
        if (Array.isArray(value)) {
            pending.push(...value);
            continue;
        }
        const record = value;
        if (record.tool_name === GEN_UI_TOOL_NAME && typeof record.tool_call_id === 'string') {
            ids.add(record.tool_call_id);
        }
        pending.push(...Object.values(record));
    }
    return ids;
}
/** 新版 GenUI 的交互状态读写（DesktopService ListGenUiWidgetStates / SetGenUiWidgetState）。 */
export class GenUiApplication {
    store;
    presentWidgetIds;
    constructor(store, presentWidgetIds) {
        this.store = store;
        this.presentWidgetIds = presentWidgetIds;
    }
    get widgetStore() {
        return this.store;
    }
    /**
     * 带回模型的状态只保留当前会话里仍存在的 widget：回退、编辑删掉的卡片，以及 fork 点之后的卡片，
     * 它们的状态还留在存储里，但不再发给模型。相对已发送快照的去重延后到轮次实际执行时进行，
     * 避免排队期间 A→B→A 切回旧值时在准入阶段被提前误删。查询失败时照常发送，不挡住用户消息。
     */
    async filterPresentStates(sessionId, genUi) {
        const states = genUi?.states;
        if (!genUi || !states?.length || !this.presentWidgetIds)
            return genUi;
        let present;
        try {
            present = await this.presentWidgetIds(sessionId);
        }
        catch {
            return genUi;
        }
        const kept = states.filter((state) => present.has(state.widgetId));
        if (kept.length === states.length)
            return genUi;
        const { states: _dropped, ...rest } = genUi;
        void _dropped;
        if (kept.length > 0)
            return { ...rest, states: kept };
        return rest.publish ? rest : undefined;
    }
    async cleanupAfterMutation(sessionId, action) {
        try {
            if (action === 'session.deleted') {
                await this.store.deleteSession(sessionId);
            }
            else if (this.presentWidgetIds) {
                const present = await this.presentWidgetIds(sessionId);
                await this.store.pruneWidgets(sessionId, present, { resetSentStates: true });
            }
        }
        catch {
            // 会话变更已提交，附属卡片清理失败不能让调用方重试原操作。
        }
    }
    async listGenUiWidgetStates(req) {
        const sessionId = requireId(req.id);
        const states = await this.store.listStates(sessionId);
        return {
            states: states.map((state) => ({
                widgetId: state.widgetId,
                ...(state.modelContentJson !== undefined
                    ? { modelContentJson: state.modelContentJson }
                    : {}),
                ...(state.privateContentJson !== undefined
                    ? { privateContentJson: state.privateContentJson }
                    : {}),
                updatedAt: state.updatedAt,
            })),
        };
    }
    /**
     * 发送 / 入队带了“发布为网站”：仅查询这个 widget 的上次发布记录并返回给 Runtime 填进
     * 发布说明；真正的发布意图绑定在轮次实际启动时按 `turnId` 写入，避免排队入队覆盖在途部署。
     */
    async admitPublish(sessionId, publish) {
        if (!publish?.widgetId)
            return {};
        let previous = null;
        try {
            previous = await this.store.getPublishRecord(sessionId, publish.widgetId);
        }
        catch {
            // 读写失败按“没有发布记录”处理，不挡住发送。
        }
        if (!previous)
            return {};
        return {
            genUiPublishPrevious: {
                nodeId: previous.nodeId,
                url: previous.url,
                publishedAt: previous.publishedAt,
                ...(previous.contentSha256 && publish.contentSha256
                    ? { sameContent: previous.contentSha256 === publish.contentSha256 }
                    : {}),
            },
        };
    }
    async setGenUiWidgetState(req) {
        const sessionId = requireId(req.id);
        try {
            const updatedAt = await this.store.setState(sessionId, req.widgetId, {
                ...(req.modelContentJson !== undefined ? { modelContentJson: req.modelContentJson } : {}),
                ...(req.privateContentJson !== undefined
                    ? { privateContentJson: req.privateContentJson }
                    : {}),
            });
            return { updatedAt };
        }
        catch (error) {
            if (error instanceof GenUiWidgetStoreError) {
                throw new AppError(error.code === 'too_large' ? 413 : 400, `gen_ui_${error.code}`, error.message);
            }
            throw error;
        }
    }
}
function requireId(value) {
    const id = value?.trim();
    if (!id)
        throw new AppError(400, 'gen_ui_invalid_session', 'Session id is required.');
    return id;
}
//# sourceMappingURL=gen-ui-application.js.map