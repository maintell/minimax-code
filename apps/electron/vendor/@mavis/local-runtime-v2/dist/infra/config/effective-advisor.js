import { withEffectiveAdvisor } from '@mavis/config';
/**
 * Fills the effective global advisor switch (`advisor.enabled`), join mode (`advisor.mode`) and
 * review interval (`advisor.reviewEverySteps`) into a host's config read boundary: its getter
 * and its updater's answer. Advisor reads, every Turn's advisor binding and the GET/PUT `/config`
 * answers all read these two, so the settings page, `/advisor` and every Turn see one value.
 * The value is recomputed from the config and the live remote default on every read; nothing is
 * cached or written back, so the updater still writes only what the client sent.
 */
export function withEffectiveAdvisorConfig(boundary) {
    const effective = (config) => withEffectiveAdvisor(config, boundary.getAdvisorPolicy?.());
    return {
        configGetter: () => effective(boundary.configGetter()),
        configUpdater: async (body) => {
            const result = await boundary.configUpdater(body);
            return { ...result, config: effective(result.config) };
        },
    };
}
//# sourceMappingURL=effective-advisor.js.map