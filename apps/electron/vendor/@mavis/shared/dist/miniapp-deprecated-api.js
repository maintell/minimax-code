import { isMiniAppDeprecationId } from './miniapp-surface.js';
/**
 * Only a bound on what a stored line may carry: Main names the app from its own registry, so this
 * is deliberately not the plugin-name grammar.
 */
const MINIAPP_DEPRECATED_API_PLUGIN_ID_MAX_LENGTH = 80;
/**
 * The outbox line format Electron Main persists (`plugin_id` / `deprecation_id`). The renderer
 * reads it back and reports it as the `miniapp_deprecated_api` event. Writer and reader live
 * together so neither side can drift from the other.
 */
export function miniAppDeprecatedApiOutboxFields(use) {
    return { plugin_id: use.pluginId, deprecation_id: use.deprecationId };
}
/** Reads a line written by `miniAppDeprecatedApiOutboxFields`; anything else is `undefined`. */
export function parseMiniAppDeprecatedApiOutboxPayload(payload) {
    const pluginId = payload.plugin_id;
    const deprecationId = payload.deprecation_id;
    if (typeof pluginId !== 'string' ||
        pluginId.length === 0 ||
        pluginId.length > MINIAPP_DEPRECATED_API_PLUGIN_ID_MAX_LENGTH ||
        !isMiniAppDeprecationId(deprecationId)) {
        return undefined;
    }
    return { pluginId, deprecationId };
}
//# sourceMappingURL=miniapp-deprecated-api.js.map