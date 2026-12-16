/**
 * Reads a non-negative finite token count from runtime or provider usage payloads.
 * Thrift-generated runtime events (`IRuntimeUsage`, `ITokenUsage`) serialize i64 counts as either
 * `number` or numeric `string`; missing, blank, negative, NaN or infinite values are omitted.
 */
export function optionalNonNegativeCount(value) {
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0)
            return undefined;
        return value === 0 ? 0 : value;
    }
    if (typeof value !== 'string' || value.trim() === '')
        return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0)
        return undefined;
    return parsed === 0 ? 0 : parsed;
}
export function nonNegativeCount(value) {
    return optionalNonNegativeCount(value) ?? 0;
}
//# sourceMappingURL=model-usage.js.map