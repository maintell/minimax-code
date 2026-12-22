import { withEffectiveGenUi } from '@mavis/config';
/**
 * Fills the effective `genUi.enabled` opt-in into a host's config read boundary:
 * its getter and its updater's answer. Both the `/config` endpoints and turn tool /
 * skill registration read these two, so the UI switch and runtime gate stay aligned.
 */
export function withEffectiveGenUiConfig(boundary) {
    const effective = (config) => withEffectiveGenUi(config, boundary.getGenUiPolicy?.());
    return {
        configGetter: () => effective(boundary.configGetter()),
        configUpdater: async (body) => {
            const result = await boundary.configUpdater(body);
            return { ...result, config: effective(result.config) };
        },
    };
}
//# sourceMappingURL=effective-gen-ui.js.map