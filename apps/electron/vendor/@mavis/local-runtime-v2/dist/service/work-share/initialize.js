import { WorkShareCloudClient } from './work-share-cloud.client.js';
import { DEFAULT_INSTALL_REPORT_DELAYS_MS, WorkShareService } from './work-share.service.js';
/** Assembles Work Share over the Plugin/Skill ports and the shared signed Cloud transport. */
export function initializeWorkShareService(dependencies) {
    return new WorkShareService({
        dataDir: dependencies.dataDir,
        plugin: dependencies.plugin,
        skill: dependencies.skill,
        installations: dependencies.installations,
        cloud: new WorkShareCloudClient(dependencies.plugin.cloudTransport, dependencies.fetchImpl),
        nowMs: dependencies.nowMs ?? Date.now,
        installReportDelaysMs: dependencies.installReportDelaysMs ?? DEFAULT_INSTALL_REPORT_DELAYS_MS,
        ...(dependencies.logger ? { logger: dependencies.logger } : {}),
    });
}
//# sourceMappingURL=initialize.js.map