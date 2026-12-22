import { isDevelopmentBuild } from './development-build.js';
/**
 * Accepts the Apollo value (`{"default_enabled": boolean}` or JSON string).
 * Missing or invalid values resolve to an empty policy without throwing.
 */
export function parseGenUiRemotePolicy(raw) {
    let decoded = raw;
    if (typeof raw === 'string') {
        try {
            decoded = JSON.parse(raw);
        }
        catch {
            return {};
        }
    }
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded))
        return {};
    const record = decoded;
    const defaultEnabled = record.default_enabled ?? record.defaultEnabled;
    return {
        ...(typeof defaultEnabled === 'boolean' ? { defaultEnabled } : {}),
    };
}
/**
 * Effective GenUI switch for a session: an explicit local choice always wins;
 * otherwise Apollo `defaultEnabled` decides; otherwise `isDevelopmentBuild()`.
 */
export function resolveGenUiEnabled(explicit, remote) {
    if (typeof explicit === 'boolean')
        return explicit;
    if (typeof remote?.defaultEnabled === 'boolean')
        return remote.defaultEnabled;
    return isDevelopmentBuild();
}
/**
 * Fills the effective `genUi.enabled` decision into a config snapshot so both the runtime
 * tool gate and GET/PUT `/config` readers observe one consistent value.
 */
export function withEffectiveGenUi(config, remote) {
    const enabled = resolveGenUiEnabled(config.genUi?.enabled, remote);
    return {
        ...config,
        genUi: { ...config.genUi, enabled },
    };
}
export function isGenUiEnabledInConfig(config) {
    return resolveGenUiEnabled(config?.genUi?.enabled, undefined);
}
//# sourceMappingURL=gen-ui-config.js.map