import { createProcessLocalApplication } from '../index.js';
import { createProcessLocalMiniAppAgentApplication } from './process-local-miniapp-agent-application.js';
import { createProcessLocalMiniAppApplication } from './process-local-miniapp-application.js';
/**
 * Wires the process-local Application facade over owners the runtime has already
 * initialized, keeping that wiring out of the services composition root.
 */
export function composeProcessLocalApplication(input) {
    const application = createProcessLocalApplication({
        eventBus: input.eventBus,
        usageCommits: input.usageCommits,
        skills: {
            listSkills: (request) => input.listSkills(request),
            listRuntimeSkills: (request) => input.listRuntimeSkills(request),
            setSkillEnabled: (request, enabled) => input.setSkillEnabled(request, enabled),
        },
        plugins: input.plugins,
        miniApps: createProcessLocalMiniAppApplication(input.pluginControl, input.miniApp, input.miniAppMemory, {
            grantWaits: input.miniAppGrantWaits,
            autostart: input.miniAppAutostart,
        }),
        workspace: { ...input.compatibility.peripherals.workspace },
        plan: { isEntryEnabled: input.planEntryEnabled },
        ...(input.sessionReports ? { sessionReports: input.sessionReports } : {}),
        ...(input.bunnyFeedback ? { bunnyFeedback: input.bunnyFeedback } : {}),
        instructions: input.instructions,
        peripherals: { ...input.compatibility.peripherals, mcp: input.mcp, goals: input.goals },
        modelProvider: input.modelProvider,
        ...(input.modelAccess ? { modelAccess: input.modelAccess } : {}),
    });
    const tools = input.miniAppTools;
    return {
        ...application,
        ...(input.pluginHookSessions ? { pluginHookSessions: input.pluginHookSessions } : {}),
        ...(input.mcpAuth ? { mcpAuth: input.mcpAuth } : {}),
        ...(input.miniAppAgent
            ? {
                miniAppAgent: createProcessLocalMiniAppAgentApplication(input.miniAppAgent, input.miniAppGrantWaits),
            }
            : {}),
        ...(tools
            ? {
                miniAppTools: {
                    request: ({ signal, ...request }) => tools.requestForPlugin({
                        ...request,
                        signal: signal ?? new AbortController().signal,
                    }),
                },
            }
            : {}),
    };
}
//# sourceMappingURL=process-local-composition.js.map