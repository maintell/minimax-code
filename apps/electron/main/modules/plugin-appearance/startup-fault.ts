import { getConfig } from "@mavis/config";
import { resolveProductBuildIdentity } from "@mavis/shared/product-build-identity";
import logger from "../../utils/logger";
const defaultDeps = {
    readFault: () => getConfig().pluginAppearanceStartupFault,
    isProductionBuild: () => resolveProductBuildIdentity({
        buildEnv: process.env.NEXT_PUBLIC_BUILD_ENV,
        internalBuild: process.env.__MAVIS_BUILD_INTERNAL === 'true',
        insideBuild: process.env.__MAVIS_BUILD_INSIDE === 'true',
    }).isProd,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => logger.info(message),
};
export let PLUGIN_APPEARANCE_RUNTIME_START_FAULT_MESSAGE = 'injected local runtime start failure (pluginAppearanceStartupFault)';
let fault;
let delayGate = null;
let accountInitGate = null;
/** The configured fault, read once; always none in production builds. */
function currentFault(deps) {
    if (fault === undefined) {
        try {
            fault = deps.isProductionBuild() ? null : (deps.readFault() ?? null);
        }
        catch {
            fault = null;
        }
        if (fault) {
            deps.log(`[PluginBoot] test-fault enabled runtimeReadyDelayMs=${fault.runtimeReadyDelayMs ?? 0} failRuntimeStart=${fault.failRuntimeStart === true} failAccountInit=${fault.failAccountInit === true} accountInitDelayMs=${fault.accountInitDelayMs ?? 0} reducedMotion=${fault.reducedMotion === true} skipBootOverlay=${fault.skipBootOverlay === true}`);
            if (fault.failSystemFonts ||
                fault.systemFontsDelayMs ||
                fault.systemFontsList ||
                fault.systemFontsGenerate ||
                fault.systemFontsExtra) {
                deps.log(`[SystemFonts] test-fault enabled fail=${fault.failSystemFonts === true} delayMs=${fault.systemFontsDelayMs ?? 0} list=${fault.systemFontsList?.length ?? 0} generate=${fault.systemFontsGenerate ?? 0} extra=${fault.systemFontsExtra?.length ?? 0}`);
            }
        }
    }
    return fault;
}
/**
 * Whether the main window's account initialization must fail (verify G6). The auth status check
 * then rejects, and the renderer shows its existing account initialization failure.
 */
export function pluginAppearanceAccountInitFault(deps = defaultDeps) {
    if (currentFault(deps)?.failAccountInit !== true)
        return false;
    deps.log('[PluginBoot] test-fault account-init-failed');
    return true;
}
/**
 * Keeps the first account initialization of this launch unfinished for the configured time
 * (verify G6): the auth status check waits, so the renderer keeps its default startup screen.
 * Later checks (retry, sign-in) are not delayed again.
 */
export function pluginAppearanceAccountInitDelay(deps = defaultDeps) {
    const delayMs = currentFault(deps)?.accountInitDelayMs ?? 0;
    if (delayMs <= 0)
        return Promise.resolve();
    if (accountInitGate)
        return Promise.resolve();
    deps.log(`[PluginBoot] test-fault account-init-held delayMs=${delayMs}`);
    accountInitGate = deps.sleep(delayMs).then(() => {
        deps.log(`[PluginBoot] test-fault account-init-released delayMs=${delayMs}`);
    });
    return accountInitGate;
}
/**
 * Whether the app runs as if the system asked for reduced motion (verify G11). Main reads it for
 * the page slots' bridge; `applyPluginAppearanceStartupSwitches` makes the renderers'
 * `prefers-reduced-motion` match too, so every reduced-motion consumer sees the same value.
 */
export function pluginAppearanceForcedReducedMotion(deps = defaultDeps) {
    return currentFault(deps)?.reducedMotion === true;
}
/** Whether this launch shows no plugin boot screen (control picture of verify G14). */
export function pluginAppearanceBootOverlaySkipped(deps = defaultDeps) {
    if (currentFault(deps)?.skipBootOverlay !== true)
        return false;
    deps.log('[PluginBoot] test-fault boot-overlay-skipped');
    return true;
}
/** Names of the `systemFontsGenerate` test switch: "Fixture Font 0001", "Fixture Font 0002", … */
export function generatedFixtureFontNames(count) {
    if (!Number.isInteger(count) || count <= 0)
        return [];
    const width = Math.max(4, String(count).length);
    return Array.from({ length: count }, (_, index) => `Fixture Font ${String(index + 1).padStart(width, '0')}`);
}
/** The system font test switches (verify G15); null when none is configured. */
export function pluginAppearanceSystemFontFault(deps = defaultDeps) {
    const value = currentFault(deps);
    if (!value)
        return null;
    const generated = generatedFixtureFontNames(value.systemFontsGenerate ?? 0);
    const replace = value.systemFontsList || generated.length > 0
        ? [...(value.systemFontsList ?? []), ...generated]
        : undefined;
    const result = {
        ...(value.failSystemFonts ? { fail: true } : {}),
        ...(value.systemFontsDelayMs ? { delayMs: value.systemFontsDelayMs } : {}),
        ...(replace ? { replace } : {}),
        ...(value.systemFontsExtra?.length ? { extra: value.systemFontsExtra } : {}),
    };
    return Object.keys(result).length > 0 ? result : null;
}
/**
 * Chromium switches of the test faults; must run before the app is ready. Returns the switches
 * appended.
 */
export function applyPluginAppearanceStartupSwitches(appendSwitch, deps = defaultDeps) {
    if (!pluginAppearanceForcedReducedMotion(deps))
        return [];
    appendSwitch('force-prefers-reduced-motion');
    return ['force-prefers-reduced-motion'];
}
export function pluginAppearanceStartupGate(deps = defaultDeps) {
    const fault = currentFault(deps);
    if (!fault)
        return Promise.resolve({ ok: true });
    if (fault.failRuntimeStart) {
        deps.log('[PluginBoot] test-fault runtime-start-failed');
        return Promise.resolve({ ok: false, message: PLUGIN_APPEARANCE_RUNTIME_START_FAULT_MESSAGE });
    }
    const delayMs = fault.runtimeReadyDelayMs ?? 0;
    if (delayMs <= 0)
        return Promise.resolve({ ok: true });
    delayGate ?? (delayGate = deps.sleep(delayMs).then(() => {
        deps.log(`[PluginBoot] test-fault runtime-launch-released delayMs=${delayMs}`);
    }));
    return delayGate.then(() => ({ ok: true }));
}
export function resetPluginAppearanceStartupGateForTests() {
    fault = undefined;
    delayGate = null;
    accountInitGate = null;
}
