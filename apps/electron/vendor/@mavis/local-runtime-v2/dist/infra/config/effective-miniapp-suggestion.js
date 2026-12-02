import { withEffectiveMiniAppSuggestion, } from '@mavis/config';
import { logger } from '@mavis/shared/local-runtime-logging';
/**
 * Fills the account's own MiniApp suggestion switch into a host's config read
 * boundary: its getter and its updater's answer. The runtime switch and the
 * GET/PUT `/config` answers all read these two, so every reader sees one value.
 *
 * The account owns the switch: a signed-in user's write lands in the account
 * record and never in the config file, so the next account on this machine
 * starts from the file default instead of inheriting the choice. Without a
 * signed-in account the file keeps the choice, exactly as before.
 */
export function withEffectiveMiniAppSuggestionConfig(boundary) {
    const effective = (config) => {
        try {
            return withEffectiveMiniAppSuggestion(config, boundary.accountPreference?.read());
        }
        catch (error) {
            logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, '[MiniApp] Could not read the account recommendation preference');
            return config;
        }
    };
    return {
        configGetter: () => effective(boundary.configGetter()),
        configUpdater: async (body) => {
            const choice = readAccountChoice(body);
            if (choice !== undefined) {
                const stored = boundary.accountPreference?.write(choice);
                if (stored) {
                    // The account owns the switch now: the file keeps no copy, so
                    // another account on this machine does not inherit the choice.
                    return {
                        config: withEffectiveMiniAppSuggestion(boundary.configGetter(), stored),
                    };
                }
            }
            const result = await boundary.configUpdater(body);
            return { ...result, config: effective(result.config) };
        },
    };
}
/** The account-scoped choice a config body carries, when it carries one. */
function readAccountChoice(body) {
    if (body.field !== 'miniAppSuggestion.enabled')
        return undefined;
    if (!Object.prototype.hasOwnProperty.call(body, 'set'))
        return undefined;
    return typeof body.set === 'boolean' ? body.set : undefined;
}
//# sourceMappingURL=effective-miniapp-suggestion.js.map