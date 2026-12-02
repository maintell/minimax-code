import { isComputerUseEnabled, setComputerUseEnabled, } from './state.js';
import { resolveComputerUseSelection, createComputerUsePluginRevocationHandler, } from './session-selection.js';
import { buildComputerUseRuntimeTools, } from './tools.js';
import { readComputerUseDefault } from './default-preference.js';
/** The official Plugin whose Binding admits Computer Use in harness preflight. */
export const COMPUTER_USE_PLUGIN_ID = 'computer-use@official';
/** Bind plugin publication and explicit revocation to the same Computer Use owner. */
export function createComputerUsePluginCallbacks(client, preferences) {
    const revoke = createComputerUsePluginRevocationHandler(preferences);
    const publish = computerUsePluginCapabilitiesChanged(client);
    let revoking = 0;
    return {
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
            // Do not reopen admission while the revocation is still being persisted.
            if (!revoking)
                publish(capabilities);
        },
    };
}
/** Project the trusted official Plugin snapshot into the native control lifecycle. */
function computerUsePluginCapabilitiesChanged(client) {
    return (capabilities) => {
        const enabled = Boolean(client &&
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
    // Tools are rebuilt every turn; the foreground gate's record of refused background input lives here.
    const backgroundAttempts = new Map();
    const failureStreaks = new Map();
    return {
        turnRuntimeFacts: {
            computerUsePluginId: COMPUTER_USE_PLUGIN_ID,
            // Preflight checks the trusted enabled plugin before resolving session selection.
            ...(input.client && preferences
                ? {
                    resolveComputerUseDefault: async () => {
                        const scope = input.selectionScope?.();
                        if (!scope ||
                            !isComputerUseEnabled() ||
                            input.client?.selectionPolicy === 'explicit-interactive')
                            return 'disabled';
                        try {
                            if (!(await readComputerUseDefault(preferences, scope)))
                                return 'disabled';
                            await input.client?.ensureReady?.();
                            const current = input.selectionScope?.();
                            return current?.principalId === scope.principalId &&
                                current.deployment === scope.deployment &&
                                isComputerUseEnabled()
                                ? 'enabled'
                                : 'disabled';
                        }
                        catch {
                            return 'unavailable';
                        }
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
                // Driver admission is resolved once in preflight for explicit and default selections.
                // Re-probing here would turn a best-effort default into a fatal chat setup failure.
                const computerTools = input.client && toolInput.computerUseActive
                    ? buildComputerUseRuntimeTools(input.client, input.readSessionTitle, backgroundAttempts, failureStreaks)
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