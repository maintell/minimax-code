import { isRuntimeToolInputValid } from '@mavis/agent-core/tools';
import { isComputerUseDefaultEligible } from '../assembly-context.js';
import { computerUseGrantRoute } from '../preparation/computer-use-grant-policy.js';
import { resolveTurnWakeLabel } from '../preparation/turn-wake-reasons.js';
import { resolveAskUserReminder, } from '../preparation/config/ask-user-reminder.js';
import { LocalTurnPermissionGate } from '../runner/policy/local-turn-permission-gate.js';
import { LocalTurnInputPreparer } from './local-turn-input-preparation.js';
import { readTrustedBuiltinAgentProfileIdentity } from './local-turn-tool-catalog-source.js';
import { isTrustedCoordinator } from './local-turn-tool-authority.js';
import { matcherAliasesFor } from './local-turn-plugin-capabilities.js';
import { readAuthorizedTurnTools } from '../execution/ptc/catalog.js';
import { emitLocalPluginHookWarnings } from './local-turn-plugin-hooks.js';
/**
 * Native v2 execution-preparation adapter. It is deliberately constructed
 * inside AgentHost composition so production callers inject raw fact owners,
 * never arbitrary message/caller/tool-context builders.
 */
export class NativeLocalTurnExecutionPreparationSource {
    inputPreparer;
    permission;
    askUserPolicy;
    logger;
    constructor(inputPreparer, permission, 
    /** Absent for hosts without Goal/config ports; AskUser reminders are then skipped. */
    askUserPolicy, logger) {
        this.inputPreparer = inputPreparer;
        this.permission = permission;
        this.askUserPolicy = askUserPolicy;
        this.logger = logger;
    }
    /**
     * Only a Turn with Computer Use tools asks: an ordinary send from this desktop (not a
     * continuation, edited resend, cron, IM, task child, Remote Control or Goal). Unknown counts as
     * unattended, so Computer Use never waits for an answer nobody gives.
     */
    async computerUseAttendance(execution) {
        const { request } = execution;
        const policy = this.askUserPolicy;
        // A PTC Turn lists computer_* behind run_code, not in its visible catalog.
        const tools = readAuthorizedTurnTools(execution.assembly.tools);
        if (!policy || !tools.some((tool) => tool.def.name.startsWith('computer_')))
            return {};
        try {
            if (request.executionMode === 'continuation' ||
                !isComputerUseDefaultEligible(execution.session, request) ||
                request.provenance.sourceContext?.remoteControl === true)
                return {};
            return (await policy.isGoalActive(execution.lease.sessionId))
                ? {}
                : { computerUseAttended: true };
        }
        catch {
            return {};
        }
    }
    async prepare(input) {
        // The tool authority's own rule over the profile the tool context reads, so
        // the reply note and the coordinator's catalog agree on who coordinates.
        const receiverIsCoordinator = isTrustedCoordinator(readTrustedBuiltinAgentProfileIdentity(input.execution.preparation.agentConfig.agent_profile));
        const prepared = await this.inputPreparer.prepare({
            lease: input.execution.lease,
            session: input.execution.session,
            agent: input.execution.agent,
            preparation: input.execution.preparation,
            canonicalUserInput: input.execution.canonicalUserInput,
            genuineUserQueryText: input.execution.request.genuineUserQueryText,
            immediateSendBatch: input.execution.request.immediateSendBatch,
            provenance: input.execution.request.provenance,
            ...(input.execution.request.executionMode
                ? { executionMode: input.execution.request.executionMode }
                : {}),
            ...(input.execution.desktopCapabilities
                ? { desktopCapabilities: input.execution.desktopCapabilities }
                : {}),
            history: (input.execution.runnerHistory ?? input.execution.history)?.messages ?? [],
            ...coordinatorInput(receiverIsCoordinator),
        });
        const askUserReminder = await resolveAskUserReminder(input.execution, this.askUserPolicy, this.logger);
        const browserAssets = [...(prepared.browserAssets ?? [])];
        const context = {
            ...createToolContext(input.execution, input.eventWriter, browserAssets, prepared.channelContext),
            ...(await this.computerUseAttendance(input.execution)),
        };
        let nextSteeringMessageIndex = input.execution.request.immediateSendBatch?.members.length ??
            input.execution.canonicalUserInput.messages.length;
        // One per-Turn readiness guard for native bash. The guard is fresh
        // per Turn so resolved state and in-flight batches do not leak between
        // turns on a shared gate instance; on non-Windows hosts the injected
        // resolver is absent and the guard is a no-op for the existing Bash
        // permission path.
        const shellReadinessGuard = this.permission.createShellReadinessGuard({
            hasShell: Boolean(input.execution.preparation.agentShell),
            sessionId: input.execution.lease.sessionId,
        });
        return {
            promptText: prepared.promptText,
            genuineUserQueryText: prepared.genuineUserQueryText,
            initialBatchMessages: prepared.initialBatchMessages,
            initialBatchGenuineUserQueryTexts: prepared.initialBatchGenuineUserQueryTexts,
            userMessage: prepared.userMessage,
            caller: prepared.caller,
            agentKind: prepared.agentKind,
            wake: resolveTurnWakeLabel(input.execution.request),
            // AskUser blocks trail the other Turn reminders; order only matters for
            // readability because history detection matches complete blocks.
            reminderBlocks: askUserReminder
                ? [...prepared.reminderBlocks, askUserReminder]
                : prepared.reminderBlocks,
            loadBackgroundReminder: prepared.loadBackgroundReminder,
            ...(prepared.resumedTaskReminderIds
                ? { resumedTaskReminderIds: prepared.resumedTaskReminderIds }
                : {}),
            ...(prepared.systemReminderDiagnostic !== undefined
                ? { systemReminderDiagnostic: prepared.systemReminderDiagnostic }
                : {}),
            prepareSteering: async (steering) => {
                const messageIndexOffset = nextSteeringMessageIndex;
                nextSteeringMessageIndex += 1 + (steering.message.queuedMessages?.length ?? 0);
                const preparedSteering = await this.inputPreparer.prepareSteering({
                    lease: input.execution.lease,
                    preparation: input.execution.preparation,
                    message: steering.message,
                    genuineUserQueryText: steering.genuineUserQueryText,
                    provenance: steering.provenance,
                    messageIndexOffset,
                    computerUseAvailable: input.execution.assembly.tools.some((tool) => tool.def.name.startsWith('computer_')),
                    desktopCapabilities: input.execution.desktopCapabilities,
                    ...coordinatorInput(receiverIsCoordinator),
                });
                browserAssets.push(...(preparedSteering.browserAssets ?? []));
                return {
                    userMessage: preparedSteering.userMessage,
                    genuineUserQueryText: preparedSteering.genuineUserQueryText,
                };
            },
            toolResolution: {
                context,
                disableBuiltinToolFallback: true,
                permissionGuard: async (toolContext, signal) => {
                    // Readiness runs FIRST so a missing binding can never reach the
                    // permission engine. A signal cancellation must not release the
                    // block; the guard keeps the call out of `beforeToolCall` and the
                    // tool executor regardless.
                    const readinessBlock = await shellReadinessGuard(toolContext, signal ?? input.execution.lease.signal);
                    if (readinessBlock)
                        return readinessBlock;
                    return this.permission.beforeToolCall({
                        sessionId: input.execution.lease.sessionId,
                        turnId: input.execution.lease.turnId,
                        agentName: input.execution.agent.agentName,
                        model: `${input.execution.preparation.llm.model.provider}/${input.execution.preparation.llm.model.id}`,
                        cwd: input.execution.session.workspaceDir,
                        toolContext,
                        trustedExactWritePaths: context.trustedExactWritePaths,
                        ...(input.execution.pluginMcpRuleSubjects
                            ? { mcpRuleSubjects: input.execution.pluginMcpRuleSubjects }
                            : {}),
                        ...(context.workspaceRoots?.length
                            ? { trustedWorkspaceRoots: context.workspaceRoots }
                            : {}),
                        signal: signal ?? input.execution.lease.signal,
                        preToolPermission: input.execution.pluginApprovalRequests?.get(toolContext.toolCall.id),
                        sessionLineage: {
                            miniApp: input.execution.session.miniAppOrigin !== undefined,
                            parentSessionId: input.execution.session.parentSessionId,
                        },
                        sessionKind: input.execution.session.sessionKind,
                        ...(prepared.channelContext ? { channelContext: prepared.channelContext } : {}),
                        ...(input.execution.pluginHooks?.length
                            ? {
                                beforeApproval: createPluginPermissionRequestHook(input.execution, input.pluginHookCoordinator),
                            }
                            : {}),
                    });
                },
            },
        };
    }
}
/**
 * Both a prompted Turn and a steer tell the input preparer who coordinates.
 * The key stays absent for an ordinary Agent, which reads as `=== true` there.
 * Extracted so `prepare` keeps its branching inside the complexity budget.
 */
function coordinatorInput(coordinator) {
    return coordinator ? { receiverIsCoordinator: true } : {};
}
function createPluginPermissionRequestHook(execution, coordinator) {
    return async (approval) => {
        const result = await coordinator.runEvent(execution.pluginHooks ?? [], {
            event: 'PermissionRequest',
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            cwd: execution.session.workspaceDir,
            ...execution.pluginHookRuntimeContext,
            ...pluginToolProvenance(execution.pluginMcpToolOwners, execution.pluginToolApprovalTargets, approval.toolUseId, approval.toolName),
            matcherValue: approval.toolName,
            // A hook written against `mavis` keeps matching the tools that command
            // became, exactly as it does for PreToolUse and PostToolUse.
            ...matcherAliasesFor(approval.toolName),
            payload: {
                tool_name: approval.toolName,
                tool_input: approval.toolInput,
                tool_use_id: approval.toolUseId,
                reason: approval.reason,
                permission_rule_contents: approval.ruleContents,
            },
        }, approval.signal);
        await emitLocalPluginHookWarnings({
            reporter: execution.pluginHookEventReporter,
            sessionId: execution.lease.sessionId,
            turnId: execution.lease.turnId,
            event: 'PermissionRequest',
            result,
        });
        const updatedInput = result.decision.updatedInput;
        if (!isValidPluginPermissionRewrite(execution, approval.toolUseId, approval.toolName, updatedInput)) {
            return {
                behavior: 'deny',
                reason: result.decision.stopReason ??
                    result.decision.reason ??
                    `PermissionRequest Plugin Hook returned invalid input for ${approval.toolName}.`,
                ...(result.decision.continue === false || result.decision.interrupt === true
                    ? { terminateAgent: true }
                    : {}),
            };
        }
        return toPluginPermissionDecision(result.decision, updatedInput);
    };
}
function isValidPluginPermissionRewrite(execution, toolUseId, toolName, updatedInput) {
    const approvalTarget = execution.pluginToolApprovalTargets?.get(toolUseId);
    return (updatedInput === undefined ||
        (approvalTarget
            ? isRuntimeToolInputValid([
                {
                    ...approvalTarget.tool,
                    def: {
                        ...approvalTarget.tool.def,
                        name: toolName,
                        schema: approvalTarget.inputSchema,
                    },
                },
            ], toolName, updatedInput)
            : isRuntimeToolInputValid(readAuthorizedTurnTools(execution.assembly.tools), toolName, updatedInput)));
}
function toPluginPermissionDecision(decision, updatedInput) {
    const stopped = decision.continue === false || decision.interrupt === true;
    return {
        behavior: decision.permissionDecision ?? 'abstain',
        ...(decision.permissionAutoApproval ? { autoApproval: decision.permissionAutoApproval } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(stopped
            ? {
                terminateAgent: true,
                reason: decision.stopReason ?? decision.reason ?? 'Agent stopped by Plugin Hook.',
            }
            : {}),
        ...(updatedInput ? { updatedInput } : {}),
        ...(decision.updatedPermissions?.length
            ? { updatedPermissions: decision.updatedPermissions }
            : {}),
    };
}
function pluginToolProvenance(owners, approvalTargets, toolUseId, toolName) {
    const approvalTarget = approvalTargets?.get(toolUseId);
    if (approvalTarget?.pluginName) {
        return {
            toolProvenance: { kind: 'plugin_host', pluginName: approvalTarget.pluginName },
        };
    }
    const pluginName = owners?.get(toolName);
    return pluginName ? { toolProvenance: { kind: 'plugin_mcp', pluginName } } : {};
}
/**
 * The grant source is frozen by preflight from this Turn's own user message, never from saved
 * state. The grant route is only for a trusted coordinator, the one Agent whose tools can grant;
 * every other Turn's tool context stays as it was.
 */
function computerUseGrantContext(execution, coordinator) {
    const { agent, request } = execution;
    return {
        ...(agent.computerUseGrantSource
            ? { computerUseGrantSource: agent.computerUseGrantSource }
            : {}),
        ...(coordinator ? { computerUseGrantRoute: computerUseGrantRoute(request) } : {}),
    };
}
function createToolContext(execution, eventWriter, browserAssets, channelContext) {
    const identity = readTrustedBuiltinAgentProfileIdentity(execution.preparation.agentConfig.agent_profile);
    const forceReadOnlyFilesystem = identity.trustedBuiltin && identity.canonicalViewName === 'explore';
    return {
        sessionId: execution.lease.sessionId,
        turnId: execution.lease.turnId,
        agentName: execution.agent.agentName,
        parentAgentConfig: execution.preparation.agentConfig,
        ...(execution.preparation.additionalWorkspaceRoots
            ? { workspaceRoots: [...execution.preparation.additionalWorkspaceRoots] }
            : {}),
        eventWriter,
        browserAssets,
        ...(forceReadOnlyFilesystem ? { forceReadOnlyFilesystem: true } : {}),
        // readTrustedBuiltinAgentProfileIdentity returns coordination only for a
        // trusted built-in profile, so an untrusted declaration never reaches tools.
        ...(identity.coordination ? { coordination: identity.coordination } : {}),
        ...(execution.pluginHookEventReporter ? { reporter: execution.pluginHookEventReporter } : {}),
        trustedExactWritePaths: execution.assemblyContext.plan
            ? [execution.assemblyContext.plan.canonicalPath]
            : [],
        // ask_user picks the Plan policy from the same fact the ask-user-policy
        // reminder reads (assemblyContext.plan), so the two cannot disagree.
        ...(execution.assemblyContext.plan?.active === true ? { askUserPlanActive: true } : {}),
        // Same fact the permission gate reads as `sessionLineage.miniApp`.
        ...(execution.session.miniAppOrigin !== undefined ? { askUserMiniAppSession: true } : {}),
        ...computerUseGrantContext(execution, isTrustedCoordinator(identity)),
        ...(channelContext ? { channelContext } : {}),
        ...reportReplyChannel(execution.request),
    };
}
/**
 * The chat of a task report (`assignmentReport.channel`) or verdict wake (`verdictWake.channel`).
 * Read only from a `communication` Turn, the source the assignment runtime writes them with,
 * and only as a complete address; the observer that answers the chat reads the same origin.
 */
function reportReplyChannel(request) {
    if (request?.provenance?.source !== 'communication')
        return {};
    const origin = request.provenance.sourceContext?.['origin'] ?? readKey(request.input, 'origin');
    const channel = readKey(readKey(origin, 'assignmentReport'), 'channel') ??
        readKey(readKey(origin, 'verdictWake'), 'channel');
    const text = (key) => {
        const value = readKey(channel, key);
        return typeof value === 'string' && value.trim() ? value : undefined;
    };
    const platform = text('platform');
    const chatType = text('chatType');
    const chatId = text('chatId');
    const senderId = text('senderId');
    const clientName = text('clientName');
    if (!platform || !chatType || !chatId || !senderId || !clientName)
        return {};
    const threadId = text('threadId');
    return {
        reportReplyChannel: {
            platform,
            chatType,
            chatId,
            senderId,
            clientName,
            ...(threadId ? { threadId } : {}),
        },
    };
}
function readKey(value, key) {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}
//# sourceMappingURL=local-turn-execution-preparation.js.map