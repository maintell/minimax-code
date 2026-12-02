/**
 * Launch flags (TUI `--system-prompt*`) win over the override file for the
 * prompt text, a raw file prompt included; the file's layer switches apply
 * either way.
 */
export function mergePromptOverrides(launch, file) {
    if (!file)
        return launch;
    const customPrompt = launch?.customPrompt?.trim() ? launch.customPrompt : undefined;
    const launchAppend = launch?.appendSystemPrompt?.trim() ? launch.appendSystemPrompt : undefined;
    if (file.rawSystemPrompt && !customPrompt && !launchAppend) {
        return { rawSystemPrompt: file.rawSystemPrompt, layers: file.layers };
    }
    const appendSystemPrompt = launchAppend ?? file.appendSystemPrompt;
    return {
        ...(customPrompt ? { customPrompt } : {}),
        ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
        layers: file.layers,
    };
}
//# sourceMappingURL=prompt-override.js.map