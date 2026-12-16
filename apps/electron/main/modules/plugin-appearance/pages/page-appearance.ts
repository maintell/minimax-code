/** Public bridge appearance (spec 3.4.2–3.4.4). A single-mode plugin theme locks the mode. */
export function resolvePageAppearance(input) {
    const mode = input.lockedMode ??
        (input.state.themeMode === 'system'
            ? input.systemDark
                ? 'dark'
                : 'light'
            : input.state.themeMode);
    return {
        mode,
        themeId: input.state.themePackId,
        reducedMotion: input.reducedMotion,
        language: input.language === 'en' ? 'en' : 'zh',
    };
}
