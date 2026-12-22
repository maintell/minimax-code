import { parseToolResultCompactionConfig } from '@mavis/config';
export function createToolResultCompactionConfigGetter(readFileConfig, readDesktopOverride) {
    const fileConfig = parseToolResultCompactionConfig(readOptionalConfig(readFileConfig));
    const base = {
        maxInlineBytes: fileConfig.maxInlineKiB * 1_024,
        mcpDetailsMaxInlineBytes: fileConfig.mcpDetailsMaxInlineKiB * 1_024,
    };
    return () => {
        const override = readOptionalConfig(readDesktopOverride);
        return {
            maxInlineBytes: positiveSafeInteger(override?.maxInlineBytes) ?? base.maxInlineBytes,
            mcpDetailsMaxInlineBytes: positiveSafeInteger(override?.mcpDetailsMaxInlineBytes) ?? base.mcpDetailsMaxInlineBytes,
        };
    };
}
function readOptionalConfig(read) {
    try {
        return read?.();
    }
    catch {
        return undefined;
    }
}
function positiveSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
//# sourceMappingURL=tool-result-compaction-config.js.map