import { SessionControllerBase } from '../generated/session-controller-base.gen.js';
import { NotImplementedError } from '../errors.js';
const CRON_DELIVERY_UNAVAILABLE = 'CRON_DELIVERY_UNAVAILABLE';
export class SessionController extends SessionControllerBase {
    applications;
    cronDelivery;
    conversation;
    sessionActivity;
    remoteMessage;
    genUi;
    constructor(options = {}) {
        super();
        if (options.applications)
            this.applications = options.applications;
        if (options.cronDelivery)
            this.cronDelivery = options.cronDelivery;
        if (options.conversation)
            this.conversation = options.conversation;
        if (options.sessionActivity)
            this.sessionActivity = options.sessionActivity;
        if (options.remoteMessage)
            this.remoteMessage = options.remoteMessage;
        if (options.genUi)
            this.genUi = options.genUi;
    }
    /**
     * 上次发布记录只能由 Runtime 填写：先丢掉请求体里同名字段，再补上查到的记录。
     * 带回模型的状态只保留会话里仍存在的 widget。
     */
    async withGenUiFacts(req) {
        const { genUiPublishPrevious: _forged, ...clean } = req;
        void _forged;
        if (!this.genUi || !req.genUi)
            return clean;
        const { genUi: _original, ...rest } = clean;
        void _original;
        const genUi = await this.genUi.filterPresentStates(req.id, req.genUi);
        const withStates = (genUi ? { ...rest, genUi } : rest);
        if (!genUi?.publish)
            return withStates;
        return { ...withStates, ...(await this.genUi.admitPublish(req.id, genUi.publish)) };
    }
    async listGenUiWidgetStates(_ctx, req) {
        if (!this.genUi)
            throw new NotImplementedError('gen ui');
        return this.genUi.listGenUiWidgetStates(req);
    }
    async setGenUiWidgetState(_ctx, req) {
        if (!this.genUi)
            throw new NotImplementedError('gen ui');
        return this.genUi.setGenUiWidgetState(req);
    }
    async getSessionActivity(ctx, req) {
        if (!this.sessionActivity)
            throw new NotImplementedError('session activity');
        return this.sessionActivity.getSessionActivity(ctx, req);
    }
    createSideChat(ctx, req) {
        return this.requireApplications().session.sideChat.createSideChat(ctx, req);
    }
    createSideChatFromQueue(ctx, req) {
        return this.requireApplications().session.sideChat.createSideChatFromQueue(ctx, req);
    }
    promoteSideChat(ctx, req) {
        return this.requireApplications().session.sideChat.promoteSideChat(ctx, req);
    }
    async getRootSession(ctx, req) {
        return this.requireApplications().session.root.getRootSession(ctx, req);
    }
    async replaceRootSession(ctx, req) {
        return this.requireApplications().session.root.replaceRootSession(ctx, req);
    }
    async listSessions(ctx, req) {
        return this.requireApplications().session.query.listSessions(ctx, req);
    }
    async createSession(ctx, req) {
        return this.requireApplications().session.lifecycle.createSession(ctx, req);
    }
    async getSidebarSessionTree(ctx, req) {
        return this.requireApplications().session.query.getSidebarSessionTree(ctx, req);
    }
    async getSessionTree(ctx, req) {
        return this.requireApplications().session.query.getSessionTree(ctx, req);
    }
    async searchSessions(ctx, req) {
        return this.requireApplications().session.query.searchSessions(ctx, req);
    }
    async getSession(ctx, req) {
        return this.requireApplications().session.query.getSession(ctx, req);
    }
    async updateSession(ctx, req) {
        return this.requireApplications().session.lifecycle.updateSession(ctx, req);
    }
    async getSessionForkOptions(ctx, req) {
        return this.requireApplications().session.conversationMutation.getSessionForkOptions(ctx, req);
    }
    async forkSession(ctx, req) {
        return this.requireApplications().session.conversationMutation.forkSession(ctx, req);
    }
    async getSessionRewindPreview(ctx, req) {
        return this.requireApplications().session.conversationMutation.getSessionRewindPreview(ctx, req);
    }
    async rewindSession(ctx, req) {
        const result = await this.requireApplications().session.conversationMutation.rewindSession(ctx, req);
        await this.genUi?.cleanupAfterMutation(req.id, 'message.rewind');
        return result;
    }
    async editSessionMessage(ctx, req) {
        const result = await this.requireApplications().session.conversationMutation.editSessionMessage(ctx, req);
        await this.genUi?.cleanupAfterMutation(req.id, 'message.rewind');
        return result;
    }
    async getSessionUsage(ctx, req) {
        return this.requireApplications().session.content.getSessionUsage(ctx, req);
    }
    async getPeekContext(ctx, req) {
        return this.requireApplications().session.content.getPeekContext(ctx, req);
    }
    async getSessionDiff(ctx, req) {
        return this.requireApplications().session.diff.getSessionDiff(ctx, req);
    }
    async deleteSession(ctx, req) {
        const result = await this.requireApplications().session.lifecycle.deleteSession(ctx, req);
        await this.genUi?.cleanupAfterMutation(req.id, 'session.deleted');
        return result;
    }
    async archiveSession(ctx, req) {
        return this.requireApplications().session.lifecycle.archiveSession(ctx, req);
    }
    async compressSession(ctx, req) {
        return this.requireApplications().session.lifecycle.compressSession(ctx, req);
    }
    async getMessages(ctx, req) {
        return this.requireApplications().session.content.getMessages(ctx, req);
    }
    async listSessionSourceHistory(ctx, req) {
        return this.requireApplications().session.content.listSessionSourceHistory(ctx, req);
    }
    async getSessionSourceDetail(ctx, req) {
        return this.requireApplications().session.content.getSessionSourceDetail(ctx, req);
    }
    async getSessionToolCallResult(ctx, req) {
        return this.requireApplications().session.content.getSessionToolCallResult(ctx, req);
    }
    async listSessionInputSummaries(ctx, req) {
        return this.requireApplications().session.content.listSessionInputSummaries(ctx, req);
    }
    async abortSession(ctx, req) {
        return this.requireConversation().abortSession(ctx, req);
    }
    async cancelPromptSuggestion(ctx, req) {
        return this.requireConversation().cancelPromptSuggestion(ctx, req);
    }
    async getPromptSuggestion(ctx, req) {
        return this.requireConversation().getPromptSuggestion(ctx, req);
    }
    async sendRemoteMessage(_ctx, req) {
        if (!this.remoteMessage)
            throw new NotImplementedError('remote message delivery');
        return this.remoteMessage.deliver(req);
    }
    async steerSession(ctx, req) {
        return this.requireConversation().steerSession(ctx, req);
    }
    async listQueueMessages(ctx, req) {
        return this.requireApplications().queue.listQueueMessages(ctx, req);
    }
    async getQueueItem(ctx, req) {
        return this.requireApplications().queue.getQueueItem(ctx, req);
    }
    async enqueueMessage(ctx, req) {
        return this.requireConversation().enqueueMessage(ctx, await this.withGenUiFacts(req));
    }
    async updateQueueItem(ctx, req) {
        return this.requireApplications().queue.updateQueueItem(ctx, req);
    }
    async reorderQueue(ctx, req) {
        return this.requireApplications().queue.reorderQueue(ctx, req);
    }
    async deleteQueueItem(ctx, req) {
        return this.requireApplications().queue.deleteQueueItem(ctx, req);
    }
    async getTurnDiff(ctx, req) {
        return this.requireApplications().session.diff.getTurnDiff(ctx, req);
    }
    async requestRotation(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('requestRotation');
    }
    async requestCompaction(ctx, req) {
        return this.requireConversation().requestCompaction(ctx, req);
    }
    async revertTurnDiff(ctx, req) {
        return this.requireApplications().session.diff.revertTurnDiff(ctx, req);
    }
    async reapplyTurnDiff(ctx, req) {
        return this.requireApplications().session.diff.reapplyTurnDiff(ctx, req);
    }
    async getArtifactSpace(ctx, req) {
        return this.requireApplications().session.content.getArtifactSpace(ctx, req);
    }
    async linkArtifactSpaceSession(ctx, req) {
        return this.requireApplications().session.content.linkArtifactSpaceSession(ctx, req);
    }
    async getArtifactSpaceContext(ctx, req) {
        return this.requireApplications().session.content.getArtifactSpaceContext(ctx, req);
    }
    async writeArtifactSpaceContext(ctx, req) {
        return this.requireApplications().session.content.writeArtifactSpaceContext(ctx, req);
    }
    async saveArtifactSpace(ctx, req) {
        return this.requireApplications().session.content.saveArtifactSpace(ctx, req);
    }
    async deleteArtifactSpace(ctx, req) {
        return this.requireApplications().session.content.deleteArtifactSpace(ctx, req);
    }
    async importArtifact(ctx, req) {
        return this.requireApplications().session.content.importArtifact(ctx, req);
    }
    async listArtifacts(ctx, req) {
        return this.requireApplications().session.content.listArtifacts(ctx, req);
    }
    async listSessionFiles(ctx, req) {
        return this.requireApplications().session.content.listSessionFiles(ctx, req);
    }
    async getSessionFileSyncs(ctx, req) {
        return this.requireApplications().session.content.getSessionFileSyncs(ctx, req);
    }
    async recordSessionFileSync(ctx, req) {
        return this.requireApplications().session.content.recordSessionFileSync(ctx, req);
    }
    async querySessionFileSyncSources(ctx, req) {
        return this.requireApplications().session.content.querySessionFileSyncSources(ctx, req);
    }
    async invalidateSessionFileSyncSources(ctx, req) {
        return this.requireApplications().session.content.invalidateSessionFileSyncSources(ctx, req);
    }
    async bindSessionFileSyncOwner(ctx, req) {
        return this.requireApplications().session.content.bindSessionFileSyncOwner(ctx, req);
    }
    /**
     * 把一个 Cron 提示轮次投递到已解析的会话。本方法只承担传输衔接：校验强类型请求，
     * 并委托给组合层绑定的 {@link CronTurnDeliveryPort}。宿主未持有 Cron 执行器且
     * 端口未绑定时，返回稳定的不可用结果，严禁转入旧后备链路。
     */
    async deliverCron(ctx, req) {
        void ctx;
        if (!this.cronDelivery) {
            return {
                delivered: false,
                errorCode: CRON_DELIVERY_UNAVAILABLE,
                error: 'Cron delivery is not available on this runtime host',
            };
        }
        const cronId = requireNonEmpty(req.cronId);
        const runId = requireNonEmpty(req.runId);
        const sessionId = requireNonEmpty(req.sessionId);
        if (cronId === undefined || runId === undefined || sessionId === undefined) {
            return {
                delivered: false,
                errorCode: 'CRON_DELIVERY_INVALID_ARGUMENT',
                error: 'Cron delivery requires cronId, runId and sessionId',
            };
        }
        return this.cronDelivery.deliver({ cronId, runId, sessionId, text: req.text });
    }
    async sendMessage(ctx, req) {
        return this.requireConversation().sendMessage(ctx, await this.withGenUiFacts(req));
    }
    async resumeSession(ctx, req) {
        return this.requireConversation().resumeSession(ctx, req);
    }
    async inspectTurnContinuation(ctx, req) {
        return this.requireConversation().inspectTurnContinuation(ctx, req);
    }
    async continueTurn(ctx, req) {
        return this.requireConversation().continueTurn(ctx, req);
    }
    requireConversation() {
        if (!this.conversation)
            throw new NotImplementedError('conversation');
        return this.conversation;
    }
    requireApplications() {
        if (!this.applications)
            throw new NotImplementedError('session applications');
        return this.applications;
    }
}
export const sessionController = new SessionController();
/** 使用组合层绑定的 Cron 投递端口创建 SessionController。 */
export function createSessionController(options) {
    return new SessionController(options);
}
function requireNonEmpty(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : value;
}
//# sourceMappingURL=session.controller.js.map