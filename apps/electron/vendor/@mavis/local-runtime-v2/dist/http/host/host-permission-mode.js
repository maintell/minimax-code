import { AppError } from '../errors.js';
import { ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE, ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE, emitPermissionModeChangeMetric, readLocalPermissionMode, } from '../../service/permission/index.js';
/**
 * 串行写入 profile 级权限模式：每次提交都基于前一次的生效值判断模式是否真的变化，
 * 多个客户端的并发写入也按调用顺序生效；某次写入失败不阻塞排在后面的写入。
 */
export class ProcessLocalPermissionModeWriter {
    deps;
    pending = Promise.resolve();
    constructor(deps) {
        this.deps = deps;
    }
    /**
     * 把任意一段写入排到同一条队列的末尾执行，返回这段写入的结果。前一段失败不影响后一段，
     * 规则和 write() 一样。PUT /config 的模式切换借此和 write() 按到达顺序生效。
     */
    serialize(task) {
        const update = runAfter(this.pending, task);
        this.pending = waitSettled(update);
        return update;
    }
    write(mode) {
        return this.serialize(() => this.apply(mode));
    }
    async apply(mode) {
        // 封控期切到智能授权直接报错，模式不变；切到其他模式照常，也不触发复查。
        if (mode === 'auto' && (await this.deps.accountOnHold?.()) === true) {
            throw new AppError(400, ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE, ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE);
        }
        const previousMode = this.deps.configGetter().permissionMode;
        const { config } = await this.deps.configUpdater({ field: 'permissionMode', set: mode });
        if (mode === 'acceptEdits')
            await this.deps.syncAcceptEditsSeed();
        if (config.permissionMode && previousMode !== config.permissionMode) {
            emitPermissionModeChangeMetric(this.deps.metricsClient?.(), readLocalPermissionMode(previousMode), readLocalPermissionMode(config.permissionMode));
            this.deps.publishGlobalEvent({
                type: 'config.permission_mode.changed',
                payload: { permissionMode: config.permissionMode },
            });
        }
        return config.permissionMode;
    }
}
/** 排到队尾：只等上一环结束，上一环的失败不传给这一环。 */
async function runAfter(previousUpdate, task) {
    await previousUpdate;
    return await task();
}
/** 下一环只等待上一环结束；上一环的失败已经交还给它的调用方。 */
async function waitSettled(update) {
    try {
        await update;
    }
    catch {
        // 不继承上一次写入的失败。
    }
}
//# sourceMappingURL=host-permission-mode.js.map