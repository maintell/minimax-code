import { isComputerUseOsSupported } from './host/os-support.js';
import { createComputerUsePluginRevocationHandler, resolveComputerUseSelection, } from './session-selection.js';
import { isComputerUseEnabled, setComputerUseEnabled, } from './state.js';
import { buildComputerUseRuntimeTools, } from './tools.js';
/** The official Plugin whose Binding admits Computer Use in harness preflight. */
export const COMPUTER_USE_PLUGIN_ID = 'computer-use@official';
/** Bind plugin publication and explicit revocation to the same Computer Use owner. */
export function createComputerUsePluginCallbacks(client, preferences, options = {}) {
    const computerUseSupported = Boolean(client) && isComputerUseOsSupported(undefined, undefined, options);
    const revoke = createComputerUsePluginRevocationHandler(preferences);
    const publish = computerUsePluginCapabilitiesChanged(client, options);
    let revoking = 0;
    return {
        computerUseSupported,
        onOfficialPluginRevoked: async (input) => {
            if (input.pluginName !== 'computer-use')
                return;
            revoking += 1;
            const wasEnabled = isComputerUseEnabled();
            setComputerUseEnabled(false);
            try {
                await revoke(input);
            }
            finally {
                revoking -= 1;
                if (wasEnabled)
                    client?.release?.();
            }
        },
        onCapabilitiesChanged: (capabilities) => {
            if (!revoking)
                publish(capabilities);
        },
    };
}
/** Project the trusted official Plugin snapshot into the native control lifecycle. */
function computerUsePluginCapabilitiesChanged(client, options = {}) {
    return (capabilities) => {
        const enabled = Boolean(client &&
            isComputerUseOsSupported(undefined, undefined, options) &&
            capabilities.plugins.some((plugin) => plugin.name === 'computer-use' &&
                plugin.source === 'official' &&
                plugin.hostCapabilities?.includes('computer-use')));
        const wasEnabled = isComputerUseEnabled();
        setComputerUseEnabled(enabled);
        if (wasEnabled && !enabled)
            client?.release?.();
    };
}
/** Composes the V2-owned Computer Use catalog without leaking it into V1 compatibility. */
export function initializeComputerUseProductCapabilities(input) {
    const preferences = input.preferences;
    const osOptions = { desktopHost: input.desktopHost };
    const backgroundAttempts = new Map();
    const failureStreaks = new Map();
    return {
        turnRuntimeFacts: {
            computerUsePluginId: COMPUTER_USE_PLUGIN_ID,
            ...(input.client && preferences
                ? {
                    resolveComputerUseDefault: async () => {
                        const scope = input.selectionScope?.();
                        return scope &&
                            isComputerUseEnabled() &&
                            isComputerUseOsSupported(undefined, undefined, osOptions) &&
                            input.client?.selectionPolicy !== 'explicit-interactive'
                            ? 'enabled'
                            : 'disabled';
                    },
                    readComputerUseSelection: async ({ sessionId }) => {
                        const scope = input.selectionScope?.();
                        if (!scope)
                            return false;
                        const selected = await resolveComputerUseSelection(preferences, { sessionId }, scope);
                        const current = input.selectionScope?.();
                        return (selected &&
                            current?.principalId === scope.principalId &&
                            current?.deployment === scope.deployment);
                    },
                    persistComputerUseSelection: async ({ sessionId }) => {
                        const scope = input.selectionScope?.();
                        if (!scope)
                            return false;
                        const selected = await resolveComputerUseSelection(preferences, { sessionId, selection: true }, scope);
                        const current = input.selectionScope?.();
                        return (selected &&
                            current?.principalId === scope.principalId &&
                            current?.deployment === scope.deployment);
                    },
                    resolveComputerUseSelection: async (selection) => {
                        const scope = input.selectionScope?.();
                        if (!scope)
                            return false;
                        const selected = await resolveComputerUseSelection(preferences, selection, scope);
                        if (selected)
                            await input.client?.ensureReady?.();
                        const current = input.selectionScope?.();
                        return (selected &&
                            current?.principalId === scope.principalId &&
                            current?.deployment === scope.deployment);
                    },
                }
                : {}),
            snapshot: () => ({
                computerUseGloballyEnabled: isComputerUseEnabled(),
                computerUseRequiresInteractiveTurn: input.client?.selectionPolicy === 'explicit-interactive',
            }),
        },
        toolSources: {
            resolve: async (toolInput) => {
                const sources = await input.baseToolSources.resolve(toolInput);
                const nativeTools = sources.nativeTools.filter((tool) => !tool.def.name.startsWith('computer_'));
                const onDemand = input.client?.selectionPolicy !== 'explicit-interactive';
                const computerTools = input.client && toolInput.computerUseActive
                    ? buildComputerUseRuntimeTools(input.client, input.readSessionTitle, backgroundAttempts, { failureStreaks, onDemand })
                    : [];
                return {
                    ...sources,
                    nativeTools: [...nativeTools, ...computerTools],
                    cuRuntimeAvailable: computerTools.length > 0,
                };
            },
        },
    };
}
/** Plugin publication owns enablement; preferences only retain per-session selection. */
export async function restoreRuntimeComputerUsePreferences(input) {
    if (!input.client) {
        setComputerUseEnabled(false);
        return {};
    }
    setComputerUseEnabled(false);
    return { computerUsePreferences: input.preferences };
}
/** Probes the isolated driver without changing the surrounding queue decision. */
export async function isComputerUseReadyForQueuedTurn(input) {
    if (!input.requested || !input.client)
        return true;
    try {
        await input.client.ensureReady?.();
        return true;
    }
    catch {
        return false;
    }
}
/** Revoke immediately, before a running turn releases the publication gate. */
export function deactivateComputerUsePlugin(client, pluginName) {
    if (pluginName !== 'computer-use')
        return;
    const wasEnabled = isComputerUseEnabled();
    setComputerUseEnabled(false);
    if (wasEnabled)
        client?.release?.();
}
//# sourceMappingURL=initialize.js.map