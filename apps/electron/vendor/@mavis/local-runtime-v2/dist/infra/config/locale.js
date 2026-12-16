import { resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';
/** Electron locale first; system locale fallback for CLI/headless hosts. */
export function resolveLocalRuntimeLocale() {
    return resolveRuntimeProcessLocale();
}
//# sourceMappingURL=locale.js.map