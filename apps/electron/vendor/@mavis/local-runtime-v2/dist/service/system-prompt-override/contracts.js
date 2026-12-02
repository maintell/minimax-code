/**
 * Development-only System Prompt override: one profile-global file in the data
 * directory that main-Agent Turns of local Desktop Sessions read again every
 * Turn. Production and Inside builds never apply it (`beta.promptOverride`).
 */
/**
 * `modules` keeps the default prompt, leaves out the layers switched off and
 * adds the body after the identity layer. `raw` sends the body as the whole
 * system prompt.
 */
export const SYSTEM_PROMPT_OVERRIDE_MODES = ['modules', 'raw'];
/** Every layer kept. Being exhaustive, its keys are the layer names. */
export const ALL_LAYERS_ON = Object.freeze({
    runtimeRules: true,
    instructions: true,
    environment: true,
    memory: true,
    skills: true,
    extensionPrompts: true,
});
export const SYSTEM_PROMPT_LAYER_NAMES = Object.keys(ALL_LAYERS_ON);
/**
 * Reminder sources an override may leave out of new Turns. Ids of the system
 * reminder registry are its provider names without the `Provider` suffix; the
 * rest name the product producer. Projections of the user's own input
 * (attachments, `/skill`, selections) have no switch.
 */
export const SYSTEM_PROMPT_REMINDER_SOURCES = [
    { id: 'agentContext', group: 'context', tag: '<agent-context>' },
    { id: 'peersUpdate', group: 'context', tag: '<peers_update>' },
    { id: 'activePlanReminder', group: 'context', tag: '<active-plan-reminder>' },
    { id: 'personaMissing', group: 'context', tag: '<persona_missing>' },
    { id: 'branchNotification', group: 'context', tag: '<branch-finish-alert>' },
    { id: 'bootstrap', group: 'context', tag: '<bootstrap_check>' },
    { id: 'worktreeReminder', group: 'context', tag: '<worktree-reminder>' },
    { id: 'identityUpdate', group: 'context', tag: '<identity_update>' },
    { id: 'configUpdate', group: 'context', tag: '<config_update>' },
    { id: 'inboundMeta', group: 'context', tag: '# Inbound Message Context' },
    { id: 'evolutionReminder', group: 'context' },
    { id: 'skillEvolutionChannels', group: 'context', tag: '<skill-evolution-channels>' },
    { id: 'browserTurnReminder', group: 'context' },
    { id: 'taskSuggestionChanges', group: 'context' },
    { id: 'mcodeToolsMasterReminder', group: 'context', tag: '<mcode-tools-master-reminder>' },
    { id: 'memorySkillReminder', group: 'memory', tag: '<memory-skill-reminder>' },
    { id: 'proactiveMemory', group: 'memory', tag: '<proactive-memory>' },
    { id: 'memoryTopics', group: 'memory', tag: '<available_memory_topics>' },
    { id: 'cliSunsetMemoryNotice', group: 'memory', tag: '<cli-sunset-memory-notice>' },
    { id: 'teamMemory', group: 'memory', tag: '<team_memory>' },
    { id: 'userMemoryUpdate', group: 'memory', tag: '<user_memory_update>' },
    { id: 'agentMemoryUpdate', group: 'memory', tag: '<agent_memory_update>' },
    { id: 'memorySummaryUpdate', group: 'memory', tag: '<memory_summary_update>' },
    { id: 'dailyMemoryUpdate', group: 'memory', tag: '<daily_memory_update>' },
    { id: 'mediaOutputReminder', group: 'output', tag: '<media-output-reminder>' },
    { id: 'asyncAudit', group: 'output', tag: '<async-audit>' },
    { id: 'secretEnvReminder', group: 'output', tag: '<secret-env>' },
    { id: 'deferred-tool-catalog', group: 'catalog', tag: '<deferred-tool-catalog>' },
    { id: 'plugin-agents', group: 'catalog', tag: '<plugin-agents>' },
    { id: 'pendingSessionReminders', group: 'notification' },
    { id: 'taskCompletionReminder', group: 'notification', tag: '<task-completion-reminder>' },
];
export class SystemPromptOverrideError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'SystemPromptOverrideError';
    }
}
//# sourceMappingURL=contracts.js.map