import { NotImplementedError } from '../errors.js';
export class SessionControllerBase {
    async getRootSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getRootSession');
    }
    async replaceRootSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('replaceRootSession');
    }
    async getArtifactSpaceContext(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getArtifactSpaceContext');
    }
    async writeArtifactSpaceContext(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('writeArtifactSpaceContext');
    }
    async listSessions(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listSessions');
    }
    async getSidebarSessionTree(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSidebarSessionTree');
    }
    async createSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('createSession');
    }
    async getSessionTree(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionTree');
    }
    async searchSessions(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('searchSessions');
    }
    async getSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSession');
    }
    async updateSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('updateSession');
    }
    async getSessionUsage(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionUsage');
    }
    async getPeekContext(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getPeekContext');
    }
    async getSessionDiff(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionDiff');
    }
    async deleteSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('deleteSession');
    }
    async archiveSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('archiveSession');
    }
    async compressSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('compressSession');
    }
    async createSideChat(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('createSideChat');
    }
    async createSideChatFromQueue(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('createSideChatFromQueue');
    }
    async promoteSideChat(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('promoteSideChat');
    }
    async getMessages(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getMessages');
    }
    async listSessionSourceHistory(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listSessionSourceHistory');
    }
    async getSessionSourceDetail(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionSourceDetail');
    }
    async getSessionToolCallResult(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionToolCallResult');
    }
    async getSessionForkOptions(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionForkOptions');
    }
    async forkSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('forkSession');
    }
    async getSessionRewindPreview(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionRewindPreview');
    }
    async rewindSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('rewindSession');
    }
    async editSessionMessage(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('editSessionMessage');
    }
    async listSessionInputSummaries(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listSessionInputSummaries');
    }
    async listGenUiWidgetStates(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listGenUiWidgetStates');
    }
    async setGenUiWidgetState(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('setGenUiWidgetState');
    }
    async inspectTurnContinuation(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('inspectTurnContinuation');
    }
    async getSessionActivity(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionActivity');
    }
    async abortSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('abortSession');
    }
    async cancelPromptSuggestion(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('cancelPromptSuggestion');
    }
    async getPromptSuggestion(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getPromptSuggestion');
    }
    async steerSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('steerSession');
    }
    async sendRemoteMessage(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('sendRemoteMessage');
    }
    async listQueueMessages(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listQueueMessages');
    }
    async getQueueItem(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getQueueItem');
    }
    async enqueueMessage(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('enqueueMessage');
    }
    async updateQueueItem(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('updateQueueItem');
    }
    async reorderQueue(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('reorderQueue');
    }
    async deleteQueueItem(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('deleteQueueItem');
    }
    async getTurnDiff(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getTurnDiff');
    }
    async requestRotation(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('requestRotation');
    }
    async requestCompaction(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('requestCompaction');
    }
    async revertTurnDiff(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('revertTurnDiff');
    }
    async reapplyTurnDiff(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('reapplyTurnDiff');
    }
    async listArtifacts(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listArtifacts');
    }
    async getArtifactSpace(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getArtifactSpace');
    }
    async linkArtifactSpaceSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('linkArtifactSpaceSession');
    }
    async saveArtifactSpace(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('saveArtifactSpace');
    }
    async deleteArtifactSpace(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('deleteArtifactSpace');
    }
    async importArtifact(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('importArtifact');
    }
    async listSessionFiles(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('listSessionFiles');
    }
    async getSessionFileSyncs(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('getSessionFileSyncs');
    }
    async recordSessionFileSync(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('recordSessionFileSync');
    }
    async querySessionFileSyncSources(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('querySessionFileSyncSources');
    }
    async invalidateSessionFileSyncSources(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('invalidateSessionFileSyncSources');
    }
    async bindSessionFileSyncOwner(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('bindSessionFileSyncOwner');
    }
    async deliverCron(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('deliverCron');
    }
    async sendMessage(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('sendMessage');
    }
    async resumeSession(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('resumeSession');
    }
    async continueTurn(ctx, req) {
        void ctx;
        void req;
        throw new NotImplementedError('continueTurn');
    }
}
//# sourceMappingURL=session-controller-base.gen.js.map