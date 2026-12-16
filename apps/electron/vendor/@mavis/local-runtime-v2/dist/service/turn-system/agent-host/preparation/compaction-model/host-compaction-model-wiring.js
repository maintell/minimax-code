import { createCompactionModelSource } from './compaction-model-source.js';
export function createHostCompactionModelWiring(input) {
    return {
        compactionModel: createCompactionModelSource({
            resolveModel: input.resolveModel,
            readConfig: input.readConfig,
            ...(input.authContextGetter ? { authContextGetter: input.authContextGetter } : {}),
            ...(input.readApolloWrittenModel
                ? { readApolloWrittenModel: input.readApolloWrittenModel }
                : {}),
            ...(input.metricsClient ? { metricsClient: input.metricsClient } : {}),
        }),
        // The local `compaction.requestShape` first, then the remote kill switch: `isolated` restores
        // the standalone checkpoint request without touching Apollo, which is the per-user rollback
        // for the shared-prefix default.
        checkpointSharedPrefixEnabled: () => {
            if (readCompactionConfig(input.readConfig)?.requestShape === 'isolated')
                return false;
            return input.readToolResultCompactionOverride()?.checkpointSharedPrefix !== false;
        },
    };
}
/** config.yaml `compaction`; an unreadable config keeps every default. */
function readCompactionConfig(readConfig) {
    try {
        return readConfig().compaction;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=host-compaction-model-wiring.js.map