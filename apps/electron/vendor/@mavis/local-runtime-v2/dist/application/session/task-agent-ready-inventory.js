import { createSubagentModelRuleRuntime, } from '../../service/model-system/index.js';
import { withUserQuestionTools, } from '../../service/turn-system/index.js';
import { createDispatchModelLoginCheck } from './dispatch-model-login-check.js';
import { createTaskAgentBindingCaptureCoordinator, } from './task-agent-binding-capture.js';
/** Binds the ready-inventory Task capture after plugin and MCP owners exist. */
export function bindTaskAgentBindingCapture(input, services, diagnostics) {
    input.sessionSystem.sessions.records.bindTaskAgentBindingCapture(createTaskAgentBindingCaptureCoordinator({
        agentService: input.agentService,
        subagentModelRules: input.options.subagentModelRules ??
            createSubagentModelRuleRuntime({ config: input.product.preparation.configBuilder.config }),
        ...(input.options.telemetry
            ? { subagentTelemetry: input.options.telemetry }
            : lazyTaskTelemetryHost(input.options.compatibility?.extensionTaskHost)),
        config: input.product.preparation.configBuilder.config,
        inventory: createTaskAgentReadyInventory({
            product: input.product,
            turnCapabilities: input.turnCapabilities,
            plugin: services.plugin,
            mcp: services.mcp,
        }),
        diagnostics,
        modelLoginCheck: createDispatchModelLoginCheck(input.preparation),
        ...(input.options.runtimeOwnerKind
            ? { runtimeOwnerKind: input.options.runtimeOwnerKind }
            : {}),
        ...(input.options.capabilityProfile
            ? { capabilityProfile: input.options.capabilityProfile }
            : {}),
    }));
}
/**
 * The Task tools already report `subagent.*` counters through the host they run
 * on; subagent model rule decisions reuse that same host so production needs no
 * second reporter. Resolved per emission because the host is bound after
 * services compose, and a host that cannot be reached must stay silent.
 */
function lazyTaskTelemetryHost(resolve) {
    if (!resolve)
        return {};
    const host = () => {
        try {
            return resolve();
        }
        catch {
            return undefined;
        }
    };
    return {
        subagentTelemetry: {
            get metrics() {
                return host()?.metrics;
            },
            get emitBusEvent() {
                return host()?.emitBusEvent;
            },
        },
    };
}
/** Captures the ready Desktop capability generation used to freeze a new Task. */
function createTaskAgentReadyInventory(input) {
    return {
        capture: ({ session, profile }) => capture(input, session, profile),
    };
}
async function capture(input, session, profile) {
    // Historical Task recovery can create a frozen binding before the Task's
    // first real Turn. Use the same ready capability owners that Turn admission
    // leases, rather than sampling stale configuration.
    await Promise.all([input.plugin.ready(), input.mcp.ready()]);
    const turnId = `session-agent-capture:${session.sessionId}:${profile.exactOwnerName}`;
    const lease = await input.turnCapabilities.acquire({ sessionId: session.sessionId, turnId });
    try {
        const builtinCapabilities = input.product.capabilities
            ? await input.product.capabilities.resolve(profile.exactOwnerName)
            : undefined;
        const resolved = await input.product.toolSources.resolve({
            session,
            turnId,
            resourceAgentName: profile.resourceReadRef,
            ...(builtinCapabilities ? { builtinCapabilities } : {}),
            toolsDisabled: process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS === '1',
            // Background Task children never inherit a foreground Plugin reference.
            computerUseActive: false,
            ...(lease.capabilities ? { desktopCapabilities: lease.capabilities } : {}),
        });
        const runtimeSkills = await input.product.preparation.configBuilder.skills.listRuntimeSkills(skillReadScope(session, profile));
        return {
            // The Turn builds ask_user/request_feature_enable from the question port
            // the same way, so the captured ceiling names them.
            sources: withUserQuestionTools(resolved),
            ...(lease.capabilities ? { desktopCapabilities: lease.capabilities } : {}),
            skills: runtimeSkills.skills.map((skill) => ({
                name: skill.name,
                ...(skill.sourceType === undefined ? {} : { sourceType: skill.sourceType }),
            })),
        };
    }
    finally {
        lease.release();
    }
}
/** A frozen owner without an Agent row (Plugin Agent) must not resolve Agent resources. */
function skillReadScope(session, profile) {
    return {
        agentName: profile.resourceReadRef,
        workspaceDir: session.workspaceDir,
        ...(profile.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(profile.skipAgentResolution ? { skipAgentResolution: true } : {}),
    };
}
//# sourceMappingURL=task-agent-ready-inventory.js.map