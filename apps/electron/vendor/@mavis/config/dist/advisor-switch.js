import { currentBetaResolutionContext, getRuntimePresetKey, resolveBetaFeature } from './config.js';
import { resolveAdvisorEnabled, resolveAdvisorJoin, } from './advisor-config.js';
/**
 * Whether this build ships the advisor (`beta.advisor`: on in every channel by default; an
 * explicit `beta.advisor: false` turns it off).
 * A product config carries the value it resolved for its package; one without it (a bare
 * runtime config) resolves for this process, the same way `getConfig()` would.
 */
export function isAdvisorReleasedInConfig(config) {
    return (config.beta?.advisor ?? resolveBetaFeature('advisor', undefined, currentBetaResolutionContext()));
}
/**
 * The global advisor switch every advisor read obeys: off in a build without the advisor, else
 * the user's `advisor.enabled`, else the catalog default. Computed on every read, never stored.
 */
export function resolveAdvisorSwitch(config) {
    return isAdvisorReleasedInConfig(config) && resolveAdvisorEnabled(config, getRuntimePresetKey());
}
/**
 * Fills the effective switch, join mode, proactive schedule/intervals and call timeout into a
 * config snapshot, so the runtime and the config the settings page reads see one value instead of
 * each re-deriving it. `remote` is the Apollo default for fields the user never chose; without it
 * they keep the built-in default. Nothing here is written back to config.yaml.
 */
export function withEffectiveAdvisor(config, remote) {
    return {
        ...config,
        advisor: {
            ...config.advisor,
            enabled: resolveAdvisorSwitch(config),
            ...resolveAdvisorJoin(config.advisor, remote),
        },
    };
}
//# sourceMappingURL=advisor-switch.js.map