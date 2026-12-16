import { getConfig, updateLocalCompactionModel } from '@mavis/config';
import { createCompactionDefaultModelService, } from '../../service/model-system/index.js';
import { createCompactionDefaultModelCohortStore } from '../../service/session-system/index.js';
/**
 * Binds the Apollo-controlled first write of a dedicated compaction model to this runtime: the
 * SQLite cohort store, the live `config.yaml` reader and the same write the settings row uses.
 */
export function composeCompactionDefaultModel(input) {
    const service = createCompactionDefaultModelService({
        ...(input.runtimeOwnerKind === undefined ? {} : { runtimeOwnerKind: input.runtimeOwnerKind }),
        ...(input.appVersion === undefined ? {} : { appVersion: input.appVersion }),
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
        ...(input.logger ? { logger: input.logger } : {}),
        ...(input.metrics ? { metrics: input.metrics } : {}),
        cohortStore: createCompactionDefaultModelCohortStore(input.db),
        readCurrentCompactionModel: () => getConfig().compaction.model,
        writeCompactionModel: async (choice) => {
            await updateLocalCompactionModel(choice);
        },
    });
    return {
        service,
        onUserConfigured: () => service.notifyUserConfigured(),
        runUserWrite: (operation) => service.runUserWrite(operation),
    };
}
//# sourceMappingURL=compaction-default-model-composition.js.map