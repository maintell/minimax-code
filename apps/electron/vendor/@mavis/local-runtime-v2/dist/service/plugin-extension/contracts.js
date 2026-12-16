// ---------------------------------------------------------------------------------------------
// Workspace: the SDK specifiers an extension module may import. They are virtual modules: the
// host serves each from `sdk/author/` inside the realm and no package of that name exists on disk.
// The candidate, scan and artifact types live in `preview/contracts.ts`.
/** The four specifiers an extension module may import; the vm host provides them at load. */
export const EXTENSION_SDK_SPECIFIERS = [
    '@minimax/mcode-plugin-extension',
    '@minimax/mcode-plugin-extension/ui',
    '@minimax/mcode-plugin-extension/jsx-runtime',
    '@minimax/mcode-plugin-extension/jsx-dev-runtime',
];
export const EXTENSION_JSX_IMPORT_SOURCE = EXTENSION_SDK_SPECIFIERS[0];
/** Only `*.test.tsx` files may import it; the `extension test` realm serves it. */
export const EXTENSION_TESTING_SPECIFIER = '@minimax/mcode-plugin-extension/testing';
/**
 * A plain object, without the prototype check `isJsonObject` (mobile `json-value.ts`) adds: a hook
 * answer built inside the plugin's vm realm carries that realm's `Object.prototype`. It lives here,
 * next to the wire shapes, because every worker build ships this module and `json-value.ts` is
 * main-thread only.
 */
export function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=contracts.js.map