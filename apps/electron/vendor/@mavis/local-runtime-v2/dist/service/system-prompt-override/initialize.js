import { SystemPromptOverrideService } from './service.js';
/**
 * The development System Prompt override reaches only local Desktop
 * conversations: the SSH app-server, TUI and CLI owners compose nothing (the
 * TUI keeps its `--system-prompt` flags).
 */
export function initializeSystemPromptOverride(options) {
    if (options.runtimeOwnerKind !== 'electron')
        return undefined;
    return new SystemPromptOverrideService(options);
}
//# sourceMappingURL=initialize.js.map