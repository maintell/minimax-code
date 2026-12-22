import { hasExternalRequestMediaRefs, resolveMaxImagesPerRequest, } from '@mavis/agent-core/pi-turn-runner';
import { isRuntimeToolInputValid } from '@mavis/agent-core/tools';
import { isComputerUseDefaultEligible } from '../assembly-context.js';
import { computerUseGrantRoute, reconcileSteeredComputerUseGrant, } from '../preparation/computer-use-grant-policy.js';
import { resolveTurnWakeLabel } from '../preparation/turn-wake-reasons.js';
import { resolveTurnAskUserReminders, } from '../preparation/config/ask-user-reminder.js';
import { LocalTurnPermissionGate } from '../runner/policy/local-turn-permission-gate.js';
import { LocalTurnInputPreparer } from './local-turn-input-preparation.js';
import { readTrustedBuiltinAgentProfileIdentity } from './local-turn-tool-catalog-source.js';
import { isTrustedCoordinator } from './local-turn-tool-authority.js';
import { detectReferencedOfficialHostCapabilityPlugins, matcherAliasesFor, } from './local-turn-plugin-capabilities.js';
import { hasTrackedStaticWindow } from '../execution/model-hooks/static-first-user-message.js';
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
        const mergedReminders = await resolveMergedTurnReminders(prepared, input.execution, this.askUserPolicy, this.logger);
        const { eventWriter, pluginHookCoordinator } = input;
        const execution = withoutPreparedExecutionHistory(input.execution);
        const browserAssets = [...(prepared.browserAssets ?? [])];
        const context = {
            ...createToolContext(execution, eventWriter, browserAssets, prepared.channelContext),
            ...(await this.computerUseAttendance(execution)),
        };
        const nextSteeringMessageIndex = execution.request.immediateSendBatch?.members.length ??
            execution.canonicalUserInput.messages.length;
        // One per-Turn readiness guard for native bash. The guard is fresh
        // per Turn so resolved state and in-flight batches do not leak between
        // turns on a shared gate instance; on non-Windows hosts the injected
        // resolver is absent and the guard is a no-op for the existing Bash
        // permission path.
        const shellReadinessGuard = this.permission.createShellReadinessGuard({
            hasShell: Boolean(execution.preparation.agentShell),
            sessionId: execution.lease.sessionId,
        });
        return buildPreparedExecutionOutput({
            execution,
            prepared,
            mergedReminders,
            receiverIsCoordinator,
            browserAssets,
            context,
            initialSteeringMessageIndex: nextSteeringMessageIndex,
            shellReadinessGuard,
            inputPreparer: this.inputPreparer,
            permission: this.permission,
            pluginHookCoordinator,
        });
    }
}
/**
 * Both a prompted Turn and a steer tell the input preparer who coordinates.
 * The key stays absent for an ordinary Agent, which reads as `=== true` there.
 * Extracted so `prepare` keeps its branching inside the complexity budget.
 */
async function resolveMergedTurnReminders(prepared, execution, askUserPolicy, logger) {
    const baseStaticBlocks = prepared.staticReminderBlocks ?? [];
    const historyMessages = (execution.runnerHistory ?? execution.history)?.messages ?? [];
    const askUserReminders = await resolveTurnAskUserReminders(execution, askUserPolicy, logger, {
        useStaticFirstMessage: baseStaticBlocks.length > 0 ||
            hasTrackedStaticWindow(execution.lease.sessionId, historyMessages),
    });
    const staticReminderBlocks = askUserReminders.staticReminder
        ? [...baseStaticBlocks, askUserReminders.staticReminder]
        : baseStaticBlocks;
    const reminderBlocks = askUserReminders.dynamicReminder
        ? [...prepared.reminderBlocks, askUserReminders.dynamicReminder]
        : prepared.reminderBlocks;
    return {
        ...(staticReminderBlocks.length > 0 ? { staticReminderBlocks } : {}),
        reminderBlocks,
    };
}
function coordinatorInput(coordinator) {
    return coordinator ? { receiverIsCoordinator: true } : {};
}
function withoutPreparedExecutionHistory(execution) {
    if (!execution.history && !execution.runnerHistory)
        return execution;
    const copy = {
        ...execution,
        ...(execution.history
            ? {
                history: {
                    revision: execution.history.revision,
                    messages: [],
                    ...(execution.history.identityVector
                        ? { identityVector: execution.history.identityVector }
                        : {}),
                },
            }
            : {}),
    };
    Reflect.deleteProperty(copy, 'runnerHistory');
    return copy;
}
function buildPreparedExecutionOutput(options) {
    const { execution, mergedReminders, receiverIsCoordinator, browserAssets, context, shellReadinessGuard, inputPreparer, permission, pluginHookCoordinator, } = options;
    const { promptText, genuineUserQueryText, initialBatchMessages, initialBatchGenuineUserQueryTexts, userMessage, caller, agentKind, loadBackgroundReminder, resumedTaskReminderIds, systemReminderDiagnostic, channelContext, } = options.prepared;
    let nextSteeringMessageIndex = options.initialSteeringMessageIndex;
    return {
        promptText,
        genuineUserQueryText,
        initialBatchMessages,
        initialBatchGenuineUserQueryTexts,
        userMessage,
        caller,
        agentKind,
        wake: resolveTurnWakeLabel(execution.request),
        ...mergedReminders,
        loadBackgroundReminder,
        ...(resumedTaskReminderIds ? { resumedTaskReminderIds } : {}),
        ...(systemReminderDiagnostic !== undefined ? { systemReminderDiagnostic } : {}),
        prepareSteering: async (steering) => {
            if (receiverIsCoordinator) {
                applySteeredCoordinatorGrant(context, execution, steering);
            }
            const messageIndexOffset = nextSteeringMessageIndex;
            nextSteeringMessageIndex += 1 + (steering.message.queuedMessages?.length ?? 0);
            const preparedSteering = await inputPreparer.prepareSteering({
                lease: execution.lease,
                preparation: execution.preparation,
                message: steering.message,
                genuineUserQueryText: steering.genuineUserQueryText,
                provenance: steering.provenance,
                messageIndexOffset,
                computerUseAvailable: readAuthorizedTurnTools(execution.assembly.tools).some((tool) => tool.def.name.startsWith('computer_')),
                desktopCapabilities: execution.desktopCapabilities,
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
                const readinessBlock = await shellReadinessGuard(toolContext, signal ?? execution.lease.signal);
                if (readinessBlock)
                    return readinessBlock;
                return permission.beforeToolCall({
                    sessionId: execution.lease.sessionId,
                    turnId: execution.lease.turnId,
                    agentName: execution.agent.agentName,
                    model: `${execution.preparation.llm.model.provider}/${execution.preparation.llm.model.id}`,
                    cwd: execution.session.workspaceDir,
                    toolContext,
                    trustedExactWritePaths: context.trustedExactWritePaths,
                    ...(execution.pluginMcpRuleSubjects
                        ? { mcpRuleSubjects: execution.pluginMcpRuleSubjects }
                        : {}),
                    ...(context.workspaceRoots?.length
                        ? { trustedWorkspaceRoots: context.workspaceRoots }
                        : {}),
                    signal: signal ?? execution.lease.signal,
                    preToolPermission: execution.pluginApprovalRequests?.get(toolContext.toolCall.id),
                    sessionLineage: {
                        miniApp: execution.session.miniAppOrigin !== undefined,
                        parentSessionId: execution.session.parentSessionId,
                    },
                    sessionKind: execution.session.sessionKind,
                    ...(channelContext ? { channelContext } : {}),
                    ...(execution.pluginHooks?.length
                        ? {
                            beforeApproval: createPluginPermissionRequestHook(execution, pluginHookCoordinator),
                        }
                        : {}),
                });
            },
        },
    };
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
function applySteeredCoordinatorGrant(context, execution, steering) {
    const grant = context.computerUseGrant;
    if (!grant)
        return;
    const referenced = detectReferencedOfficialHostCapabilityPlugins({
        capabilities: execution.desktopCapabilities,
        capability: 'computer-use',
        userInput: steering.message,
    });
    const reconciled = reconcileSteeredComputerUseGrant({
        currentSource: grant.source,
        session: execution.session,
        steering,
        intentMentioned: referenced.length > 0,
    });
    if (reconciled.computerUseGrantSource) {
        grant.source = reconciled.computerUseGrantSource;
    }
    else {
        delete grant.source;
    }
    grant.route = reconciled.computerUseGrantRoute;
}
function computerUseGrantContext(execution, coordinator) {
    const { agent, request } = execution;
    if (!coordinator && !agent.computerUseGrantSource)
        return {};
    return {
        computerUseGrant: {
            ...(agent.computerUseGrantSource ? { source: agent.computerUseGrantSource } : {}),
            ...(coordinator ? { route: computerUseGrantRoute(request) } : {}),
        },
    };
}
function resolvedModelMediaToolContext(model) {
    return {
        maxImagesPerRequest: resolveMaxImagesPerRequest(model),
        ...(hasExternalRequestMediaRefs(model) ? { externalizesRequestMedia: true } : {}),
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
        ...resolvedModelMediaToolContext(execution.preparation.llm.model),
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
    return {
        reportReplyChannel: {
            platform,
            chatType,
            chatId,
            senderId,
            clientName,
            ...optionalReportReplyFields(platform, text),
        },
    };
}
function optionalReportReplyFields(platform, text) {
    const threadId = text('threadId');
    const sourceMessageId = platform === 'qq' ? text('sourceMessageId') : undefined;
    return {
        ...(threadId ? { threadId } : {}),
        ...(sourceMessageId ? { sourceMessageId } : {}),
    };
}
function readKey(value, key) {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}
//# sourceMappingURL=local-turn-execution-preparation.js.map