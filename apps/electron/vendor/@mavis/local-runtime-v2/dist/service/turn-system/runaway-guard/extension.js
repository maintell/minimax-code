import { runawayGuardExtension } from '@mavis/agent-extension';
import { resolveRunawayGuardConfig } from '@mavis/config';
import { hasComputerUseHistory, isComputerUseInvocation } from '@mavis/harness';
import { createProductionRunawayGuardToolPolicies } from './tool-policy.js';
import { createRunawayGuardObserver } from './observation.js';
/** Config/file/Eval ownership stays in the host; the extension is process-neutral. */
export function createProductionRunawayGuardExtension(options) {
    const computerUseTurns = new Set();
    const reportComputerUseFilteredEvent = options.reportComputerUseFilteredEvent;
    const emit = createRunawayGuardObserver({
        logger: options.logger,
        reportEvent: reportComputerUseFilteredEvent
            ? (sessionId, event) => {
                if (computerUseTurns.has(JSON.stringify([sessionId, event.payload.turn_id])))
                    return;
                reportComputerUseFilteredEvent(sessionId, event);
            }
            : options.reportEvent,
    });
    const local = readBestEffort(options.readLocalConfig);
    const guard = runawayGuardExtension({
        toolPolicies: createProductionRunawayGuardToolPolicies(),
        readVerifiedProgress: options.readVerifiedProgress,
        isEnabled: () => resolveRunawayGuardConfig(local, readBestEffort(options.readRemoteConfig)).enabled,
        shouldRemind: (ctx) => ctx.turnIntent?.kind !== 'goal-verifier',
        onSignal: (value) => emit('runaway_guard_signal', value),
        onReminder: (value) => emit('runaway_guard_reminder_injected', value),
        onTurnSummary: (value) => emit('runaway_guard_turn_summary', value),
    });
    if (!reportComputerUseFilteredEvent)
        return guard;
    const isolated = {
        ...guard,
        async init(api) {
            api.on('turn_start', (_event, ctx) => {
                if (hasComputerUseHistory(ctx.history))
                    computerUseTurns.add(computerUseTurnKey(ctx));
            });
            api.on('before_llm_call', (event, ctx) => {
                if (event.tools?.some((tool) => tool.name.startsWith('computer_')) ||
                    hasComputerUseHistory(event.messages) ||
                    hasComputerUseHistory(ctx.history)) {
                    computerUseTurns.add(computerUseTurnKey(ctx));
                }
            });
            api.on('before_tool_call', (event, _signal, ctx) => {
                const rawArgs = event.args ??
                    event.toolCall.arguments;
                if (isComputerUseInvocation(event.toolCall.name, rawArgs)) {
                    computerUseTurns.add(computerUseTurnKey(ctx));
                }
                return undefined;
            });
            await guard.init(api);
            // Registered after the guard: its turn_end summary must remain isolated too.
            api.on('turn_end', (_event, ctx) => {
                computerUseTurns.delete(computerUseTurnKey(ctx));
            });
        },
    };
    return isolated;
}
function computerUseTurnKey(ctx) {
    return JSON.stringify([ctx.sessionId, ctx.turnId]);
}
function readBestEffort(read) {
    try {
        return read?.();
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=extension.js.map