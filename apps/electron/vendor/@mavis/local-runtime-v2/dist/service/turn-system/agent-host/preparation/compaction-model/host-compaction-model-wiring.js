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
        // Local `compaction.requestShape: 'isolated'` restores the standalone checkpoint request.
        checkpointSharedPrefixEnabled: () => readCompactionConfig(input.readConfig)?.requestShape !== 'isolated',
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