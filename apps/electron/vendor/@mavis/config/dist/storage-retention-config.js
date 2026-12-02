const STORAGE_RETENTION_KEYS = [
    'logsDays',
    'turnDiffsDays',
    'backgroundTasksDays',
    'historyMutationReceiptsHours',
    'legacyHistoryDays',
];
export function parseStorageRetentionConfig(raw) {
    const section = raw.storageRetention;
    if (section === undefined || section === null)
        return undefined;
    // A section that is not a mapping cannot say what to keep, so every cleanup is skipped.
    const malformed = typeof section !== 'object' || Array.isArray(section);
    const parsed = {};
    for (const key of STORAGE_RETENTION_KEYS) {
        const value = malformed ? Number.NaN : Reflect.get(section, key);
        if (value === undefined)
            continue;
        parsed[key] = typeof value === 'number' ? value : Number.NaN;
    }
    return parsed;
}
//# sourceMappingURL=storage-retention-config.js.map