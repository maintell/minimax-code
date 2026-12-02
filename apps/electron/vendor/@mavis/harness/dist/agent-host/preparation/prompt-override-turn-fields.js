/**
 * The development System Prompt override's per-Turn facts, carried on the
 * built AgentConfig from Turn preparation to the Turn's tool catalog and
 * reminder owners. Written and read only here, so a renamed field cannot leave
 * a switch silently off.
 */
/** The AgentConfig key the Turn assembly context keeps (see `AGENT_CONFIG_ALLOWLIST`). */
export const PROMPT_OVERRIDE_REMINDERS_OFF_KEY = 'promptOverrideRemindersOff';
/** The AgentConfig fields for an applied override; none without one. */
export function promptOverrideTurnFields(override) {
    if (!override)
        return {};
    return {
        promptOverrideRemindersOff: [...override.remindersOff],
        ...(override.memoryOff ? { promptOverrideMemoryOff: true } : {}),
        ...(override.extensionPromptsOff ? { promptOverrideExtensionPromptsOff: true } : {}),
    };
}
/** Reads the fields back from a built AgentConfig. */
export function readPromptOverrideTurnFacts(agentConfig) {
    const off = agentConfig.promptOverrideRemindersOff;
    return {
        remindersOff: new Set(Array.isArray(off) ? off.filter((id) => typeof id === 'string') : []),
        memoryOff: agentConfig.promptOverrideMemoryOff === true,
        extensionPromptsOff: agentConfig.promptOverrideExtensionPromptsOff === true,
    };
}
//# sourceMappingURL=prompt-override-turn-fields.js.map