import { abortPendingTrashRuntimeProbesSync, cancelPendingTrashRuntimeProbes, } from '../../infra/process/ensure-trash-script.js';
/** Host 的关闭状态与清理顺序；某项失败后仍 drain 其余已创建资源。 */
export class HostResourceLifecycle {
    getResources;
    closing = false;
    closePromise;
    constructor(getResources) {
        this.getResources = getResources;
    }
    get closed() {
        return this.closing;
    }
    beginShutdown() {
        if (this.closing)
            return;
        this.closing = true;
        const resources = this.getResources();
        if (resources.dataDir)
            abortPendingTrashRuntimeProbesSync(resources.dataDir);
        if (typeof resources.workspaceIndexingService.close === 'function') {
            resources.workspaceIndexingService.close();
        }
        else {
            resources.workspaceIndexingService.closeWorkspacePrewarm();
        }
        resources.backgroundTaskRuntime?.beginShutdown();
    }
    close() {
        if (!this.closePromise) {
            this.beginShutdown();
            this.closePromise = this.closeResources();
        }
        return this.closePromise;
    }
    async closeResources() {
        const resources = this.getResources();
        let firstError;
        const cleanups = [
            async () => {
                if (resources.dataDir)
                    await cancelPendingTrashRuntimeProbes(resources.dataDir);
            },
            () => resources.globalEvents.close(),
            () => resources.workspaceIndexingRemoteWorker.close(),
            async () => resources.backgroundTaskRuntime?.drain(),
            async () => resources.webFetchRouter?.flushState(),
            () => resources.errorReporter?.close(),
        ];
        for (const close of cleanups) {
            try {
                await close();
            }
            catch (error) {
                firstError ??= error;
            }
        }
        if (firstError !== undefined)
            throw firstError;
    }
}
//# sourceMappingURL=host-lifecycle.js.map