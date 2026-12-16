/**
 * 服务端或本地前置拦截认出的封控拒绝，统一成这个错误码。
 *
 * 生产端（capture/remote-client.ts 抛出）和消费端（revision/revision-runner.ts 比对）
 * 共用这一个来源：两边各写一份字面量时，只改一边会让封控拒绝不再按策略暂停，
 * 重试阶梯照常计数，Revision 落到 `failed_terminal`，解封后不恢复。
 */
export const WORKSPACE_ACCOUNT_ON_HOLD_CODE = 'workspace_account_on_hold';
const RECOVERABLE_SERVER_EXECUTION_ERRORS = new Set([
    'workspace_indexing_failed',
    'workspace_indexing_timeout',
    'workspace_storage_failed',
]);
export function isRecoverableServerExecutionError(code) {
    return RECOVERABLE_SERVER_EXECUTION_ERRORS.has(code);
}
export function normalizeWorkspaceRemoteErrorCode(error) {
    if (error &&
        typeof error === 'object' &&
        typeof error.code === 'string') {
        return error.code;
    }
    return error instanceof Error && error.name ? error.name : 'workspace_remote_failed';
}
//# sourceMappingURL=remote-error.js.map