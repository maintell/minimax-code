import { isLaunchpadResponse, } from './miniapp-launchpad.js';
/** Dispatches domain commands through the IDL-generated client; no IPC or raw JSON protocol. */
export async function requestMiniAppLaunchpad(client, command, accountId) {
    const response = await dispatch();
    if (!isLaunchpadResponse(response))
        return { ok: false, code: 'failed' };
    if (!response.ok)
        return response;
    const valid = command.action === 'list'
        ? Boolean(response.state)
        : command.action === 'creation-ideas'
            ? Boolean(response.ideas)
            : command.action === 'suggestion-expose'
                ? Boolean(response.suggestion)
                : [
                    'creation-stop',
                    'creation-remove',
                    'suggestion-cancel',
                    'suggestion-dismiss',
                ].includes(command.action) || Boolean(response.creation);
    return valid ? response : { ok: false, code: 'failed' };
    async function dispatch() {
        switch (command.action) {
            case 'suggestion-expose': {
                const result = await client.reviewMiniAppSuggestion({
                    expectedAccountId: accountId,
                    requestId: command.requestId,
                    sessionId: command.sessionId,
                    sourceMessageId: command.sourceMessageId,
                    ...(command.prepareOnly ? { prepareOnly: true } : {}),
                });
                return result.ok && typeof result.admitted === 'boolean'
                    ? { ok: true, suggestion: { requestId: command.requestId, admitted: result.admitted } }
                    : result.ok
                        ? { ok: false, code: 'failed' }
                        : result;
            }
            case 'suggestion-cancel':
                return client.cancelMiniAppSuggestion({
                    expectedAccountId: accountId,
                    requestId: command.requestId,
                });
            case 'suggestion-dismiss':
                return client.dismissMiniAppSuggestion({
                    expectedAccountId: accountId,
                    requestId: command.requestId,
                });
            case 'creation-ideas':
                return client.suggestMiniAppCreationIdeas({
                    expectedAccountId: accountId,
                    language: command.language,
                });
            case 'creation-start':
                return client.startMiniAppCreation({
                    expectedAccountId: accountId,
                    requestId: command.requestId,
                    requirements: command.requirements,
                    recommendationId: command.recommendationId,
                    sourceSessionId: command.sourceSessionId,
                    sourceSummary: command.sourceSummary,
                    workspaceDir: command.workspaceDir,
                });
            case 'creation-stop':
                return client.stopMiniAppCreation({
                    expectedAccountId: accountId,
                    creationId: command.creationId,
                });
            case 'creation-remove':
                return client.removeMiniAppCreation({
                    expectedAccountId: accountId,
                    creationId: command.creationId,
                });
            case 'creation-maintenance':
                return client.maintainMiniAppCreation({
                    expectedAccountId: accountId,
                    pluginId: command.pluginId,
                    recover: command.recover,
                });
            case 'creation-get':
                return client.getMiniAppCreation({
                    expectedAccountId: accountId,
                    creationId: command.creationId,
                    sessionId: command.sessionId,
                });
            case 'list':
                return client.listMiniAppLaunchpad({ expectedAccountId: accountId });
        }
    }
}
//# sourceMappingURL=miniapp-launchpad-client.js.map