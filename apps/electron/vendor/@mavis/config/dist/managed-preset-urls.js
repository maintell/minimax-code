export const PRESET_BASE_URLS = {
    'cn-test': 'https://matrix-test.xaminim.com/mavis/api/v1/llm/v1',
    'cn-dev': 'https://matrix-test.xaminim.com/mavis/api/v1/llm/v1',
    'cn-staging': 'https://matrix-pre.xaminim.com/mavis/api/v1/llm/v1',
    'en-test': 'https://matrix-overseas-test.xaminim.com/mavis/api/v1/llm/v1',
    'en-dev': 'https://matrix-overseas-test.xaminim.com/mavis/api/v1/llm/v1',
    'en-staging': 'https://matrix-overseas-pre.xaminim.com/mavis/api/v1/llm/v1',
    'cn-prod': 'https://code.minimax.cn/mavis/api/v1/llm/v1',
    'en-prod': 'https://code.minimax.io/mavis/api/v1/llm/v1',
};
export const ON_DISK_PRESET_BASE_URLS = {
    ...PRESET_BASE_URLS,
    // Desktop through 3.0.68 also treats agent.minimax.cn as a custom provider.
    // Use the oldest recognized official URL when sharing a profile or rolling back.
    'cn-prod': 'https://agent.minimaxi.com/mavis/api/v1/llm/v1',
    'en-prod': 'https://agent.minimax.io/mavis/api/v1/llm/v1',
};
export function defaultPresetBaseURLs(key) {
    const urls = new Set([ON_DISK_PRESET_BASE_URLS[key], PRESET_BASE_URLS[key]]);
    // TUI can read a previous Desktop default without rewriting the file first.
    if (key === 'cn-prod')
        urls.add('https://agent.minimax.cn/mavis/api/v1/llm/v1');
    return [...urls];
}
const MANAGED_PRESET_BASE_URLS = new Set(Object.keys(PRESET_BASE_URLS).flatMap(defaultPresetBaseURLs));
const MANAGED_PRESET_ORIGINS = new Set([...MANAGED_PRESET_BASE_URLS].map((baseURL) => new URL(baseURL).origin));
export function isManagedPresetBaseUrl(baseURL) {
    if (MANAGED_PRESET_BASE_URLS.has(baseURL))
        return true;
    try {
        const parsed = new URL(baseURL);
        return !parsed.username && !parsed.password && MANAGED_PRESET_ORIGINS.has(parsed.origin);
    }
    catch {
        return false;
    }
}
export function managedPresetDiskUpdate(key, current) {
    const target = ON_DISK_PRESET_BASE_URLS[key];
    return current !== target && isManagedPresetBaseUrl(current) ? target : undefined;
}
//# sourceMappingURL=managed-preset-urls.js.map