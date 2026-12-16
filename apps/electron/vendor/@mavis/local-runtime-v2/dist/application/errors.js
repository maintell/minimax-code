/**
 * 本机接口上表示「账号被封控」的错误 key。
 *
 * 值的唯一来源是 `packages/agent-tools` 的 `ACCOUNT_ON_HOLD_CODE`；这里保留一个语义名，
 * 因为判断点散在 service、facade 和 controller 三层，都需要一个中立的引用点。
 * 重新登录解决不了封控，所以它一律走 400 而不是 401/502。
 *
 * 只用 `typeof` 约束成同一个字面量（两边取值不同时类型检查报错），不在运行时导入
 * `@mavis/agent-tools/desktop` 总入口：UI 单测经 questionnaire controller 导入本文件，
 * 总入口会把 agent-core、coding-agent 一起带进浏览器测试环境。
 */
export const ACCOUNT_ON_HOLD_ERROR_KEY = 'ACCOUNT_ON_HOLD';
export class AppError extends Error {
    status;
    key;
    retryable;
    constructor(status, key, message, retryable) {
        super(message);
        this.status = status;
        this.key = key;
        this.retryable = retryable;
        this.name = 'AppError';
    }
}
export class NotImplementedError extends AppError {
    constructor(method) {
        super(501, 'NOT_IMPLEMENTED', `${method} is not implemented in local-runtime-v2`);
    }
}
//# sourceMappingURL=errors.js.map