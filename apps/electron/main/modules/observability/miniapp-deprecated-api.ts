import { parseMiniAppDeprecatedApiOutboxPayload, miniAppDeprecatedApiOutboxFields } from "@mavis/shared/miniapp-deprecated-api";
export let MINIAPP_DEPRECATED_API_EVENT = 'miniapp_deprecated_api.used';
/** Applied on persistence and replay: anything outside the two fields is dropped. */
export function sanitizeMiniAppDeprecatedApiPayload(payload) {
    const use = parseMiniAppDeprecatedApiOutboxPayload(payload);
    return use ? miniAppDeprecatedApiOutboxFields(use) : {};
}
function localDate() {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${now.getFullYear()}-${month}-${day}`;
}
/** Lets each app and deprecation id through once per local calendar day. */
export function createMiniAppDeprecatedApiReporter(deps) {
    const today = deps.today ?? localDate;
    let day = '';
    const seen = new Set();
    return (use) => {
        const current = today();
        if (current !== day) {
            day = current;
            seen.clear();
        }
        const key = `${use.pluginId}|${use.deprecationId}`;
        if (seen.has(key))
            return;
        seen.add(key);
        deps.enqueue(MINIAPP_DEPRECATED_API_EVENT, miniAppDeprecatedApiOutboxFields(use));
    };
}
