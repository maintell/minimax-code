import { accountHoldOf, resolveAccountOnHold, } from '../../service/account-hold/index.js';
import { hostAccountHoldReporter } from './host-environment.js';
/** 从宿主选项装配封控入口；没有封控服务时被动得知入口为空。 */
export function hostAccountHoldFields(options) {
    return {
        accountHold: options.accountHold,
        accountHoldBashShimDir: options.accountHoldBashShimDir,
        accountHoldReporter: hostAccountHoldReporter(options.accountHold),
    };
}
/** 权限模式写入器在落盘前读一次封控状态。 */
export function hostPermissionAccountOnHold(host) {
    return resolveAccountOnHold({
        accountHold: host.accountHold,
        authContextGetter: host.authContextGetter,
    });
}
/**
 * v1 内容安全兼容层读取的封控与策略入口：只读内存里已经叠加好的封控标记，不为打点查状态接口；
 * 只有桌面端下发 `getAccountHoldPolicy`，TUI 和 mcode exec 恒为照常送审。
 */
export function v1ContentSafetyAccountHoldOptions(api, options) {
    return {
        isAccountHoldActive: () => accountHoldOf(api.authContextGetter?.()) !== undefined,
        ...(options.getAccountHoldPolicy ? { getAccountHoldPolicy: options.getAccountHoldPolicy } : {}),
        ...(api.metricsClient ? { metrics: api.metricsClient } : {}),
    };
}
//# sourceMappingURL=host-account-hold.js.map