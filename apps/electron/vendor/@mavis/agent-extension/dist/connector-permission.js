import { posix, win32 } from 'node:path';
import { applyAskGate, AUTO_CLASSIFIER_TIMEOUT_MS_DEFAULT, buildLocalBypassImmuneDenyReason, buildLocalPermissionRuleContents, buildLocalPolicyDenyReason, buildPermissionToolDescription, classifyDenySource, createToolPermissionContext, detectMessagesLocale, formatAutoClassifierReason, formatDecisionReason, formatTimeoutSuffixSeconds, isOrdinaryFallbackAsk, localPermissionRuleToolName, mapClassifierRecommendation, modeToAskPolicy, PermissionEngine, registerDefaultCheckers, renderConversationContext, resolveBoundaryDenial, resolveLocalPolicyAsk, serializeToolInput, } from '@mavis/permission';
let sharedEngine;
function getSharedPermissionEngine() {
    if (!sharedEngine) {
        const engine = new PermissionEngine();
        registerDefaultCheckers(engine);
        sharedEngine = engine;
    }
    return sharedEngine;
}
function pathImplFor(pathStyle, workspaceRoot) {
    if (pathStyle === 'win32')
        return win32;
    return !posix.isAbsolute(workspaceRoot) && win32.isAbsolute(workspaceRoot) ? win32 : posix;
}
export function buildConnectorWorkspaceScopeKey(sessionId, envId, workspaceRoot, pathStyle) {
    const p = pathImplFor(pathStyle, workspaceRoot);
    const normWs = p === win32 ? p.normalize(workspaceRoot).toLowerCase() : p.normalize(workspaceRoot);
    const trimmed = normWs.length > 1 ? normWs.replace(/[/\\]+$/u, '') : normWs;
    return `${sessionId}::${envId}::${trimmed}`;
}
export function inferComputeEnvPlatform(binding) {
    const os = binding.os_platform?.trim().toLowerCase() ?? '';
    if (os.startsWith('win') || binding.path_style === 'win32')
        return 'win32';
    if (!posix.isAbsolute(binding.workspace_root) && win32.isAbsolute(binding.workspace_root)) {
        return 'win32';
    }
    if (os.includes('darwin') || os.includes('mac') || binding.workspace_root.startsWith('/Users/')) {
        return 'darwin';
    }
    return 'linux';
}
export function inferComputeEnvHomeDir(workspaceRoot, platform) {
    if (platform === 'win32') {
        const m = /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)(?:[\\/]|$)/iu.exec(workspaceRoot);
        return m?.[1] ? win32.normalize(m[1]) : undefined;
    }
    const m = /^(\/Users\/[^/]+|\/home\/[^/]+)(?:\/|$)/u.exec(workspaceRoot);
    return m?.[1];
}
export function isComputeEnvPermissionEnabled(binding) {
    if (typeof binding.permission_enabled === 'boolean') {
        return binding.permission_enabled;
    }
    return binding.compute_env_kind === 'local_connector';
}
export function normalizeComputeEnvPermissionMode(rawMode, binding) {
    if (rawMode === 'default' || rawMode === 'auto' || rawMode === 'bypassPermissions') {
        return rawMode;
    }
    if (rawMode === 'acceptEdits')
        return 'default';
    if (rawMode === 'off')
        return 'bypassPermissions';
    const fromBinding = binding.permission_mode;
    if (fromBinding === 'default' || fromBinding === 'auto' || fromBinding === 'bypassPermissions') {
        return fromBinding;
    }
    return binding.compute_env_kind === 'local_connector' ? 'auto' : 'bypassPermissions';
}
function normalizeEngineMode(mode) {
    if (mode === 'acceptEdits')
        return 'default';
    return mode === 'off' ? 'bypassPermissions' : mode;
}
export function parsePersistedConnectorRules(rows) {
    if (!rows || rows.length === 0)
        return [];
    const parsed = [];
    for (const row of rows) {
        const toolName = row.tool_name?.trim();
        if (!toolName)
            continue;
        const behavior = row.behavior === 'deny' || row.behavior === 'ask' || row.behavior === 'allow'
            ? row.behavior
            : 'allow';
        const source = row.source === 'global' ? 'global' : 'session';
        let matcher;
        if (row.matcher_json?.trim()) {
            try {
                const candidate = JSON.parse(row.matcher_json);
                if (candidate && typeof candidate === 'object' && 'kind' in candidate) {
                    matcher = candidate;
                }
            }
            catch {
                matcher = undefined;
            }
        }
        const ruleContent = row.rule_content?.trim() || undefined;
        parsed.push({
            source,
            ruleBehavior: behavior,
            ruleValue: {
                toolName,
                ...(ruleContent !== undefined ? { ruleContent } : {}),
                ...(matcher ? { matcher } : {}),
            },
        });
    }
    return parsed;
}
export function buildProposedPermissionRules(input) {
    let effectiveContents = input.ruleContents.map((r) => r.trim()).filter(Boolean);
    if (effectiveContents.length === 0) {
        effectiveContents = buildLocalPermissionRuleContents(input.toolName, input.toolInput);
    }
    const persistedContents = effectiveContents.length > 0 ? effectiveContents : ['*'];
    const normalizedToolName = localPermissionRuleToolName(input.toolName);
    const proposedRules = persistedContents.map((ruleContent, index) => {
        const matcher = input.ruleMatchers?.[index];
        return {
            source: 'session',
            behavior: 'allow',
            tool_name: normalizedToolName,
            ...(matcher ? { matcher_json: JSON.stringify(matcher) } : { rule_content: ruleContent }),
        };
    });
    const toolDescription = buildPermissionToolDescription(input.toolInput);
    return {
        displayRuleContents: effectiveContents,
        proposedRules,
        ...(toolDescription ? { toolDescription } : {}),
    };
}
function evaluateHostHardChecks(toolName, toolInput, workspaceRoot, options) {
    const immune = buildLocalBypassImmuneDenyReason(toolName, toolInput, workspaceRoot, options);
    if (immune)
        return { behavior: 'deny', reason: immune, denyKind: 'bypass-immune' };
    const policy = buildLocalPolicyDenyReason(toolName, toolInput);
    if (policy)
        return { behavior: 'deny', reason: policy, denyKind: 'policy' };
    return undefined;
}
function resolveLocaleHint(messages) {
    const inline = messages?.latestUserMessages ?? messages?.recentMessages;
    if (!inline || inline.length === 0)
        return 'unknown';
    return detectMessagesLocale([...inline]);
}
function mapCloudGatewayDecision(decision, gatewayVerdict, localeHint, timeoutMs) {
    switch (gatewayVerdict.kind) {
        case 'allow':
            return mapClassifierRecommendation(decision, 'allow', formatAutoClassifierReason('allow', gatewayVerdict.reasonLocalized, localeHint), 'core');
        case 'block':
        case 'confirm':
            return mapClassifierRecommendation(decision, 'ask', formatAutoClassifierReason(gatewayVerdict.kind, gatewayVerdict.reasonLocalized, localeHint), 'core');
        case 'timeout':
        default:
            return mapClassifierRecommendation(decision, 'ask', formatAutoClassifierReason('timeout', gatewayVerdict.reasonLocalized || formatTimeoutSuffixSeconds(timeoutMs), localeHint), 'core');
    }
}
function finalizeConnectorVerdict(rawVerdict, rawMode, toolName, toolInput) {
    const gated = applyAskGate(rawVerdict, rawMode);
    if (gated.behavior === 'allow') {
        return {
            behavior: 'allow',
            reason: gated.reason,
            ...(gated.rewrittenInput ? { rewrittenInput: gated.rewrittenInput } : {}),
        };
    }
    if (gated.behavior === 'deny') {
        return {
            behavior: 'deny',
            reason: gated.reason,
            ...(gated.denySource ? { denySource: gated.denySource } : {}),
        };
    }
    const fallbackRules = gated.ruleContents && gated.ruleContents.length > 0
        ? [...gated.ruleContents]
        : buildLocalPermissionRuleContents(toolName, toolInput);
    return {
        behavior: 'ask',
        reason: gated.reason,
        ruleContents: fallbackRules,
        ...(gated.ruleMatchers ? { ruleMatchers: gated.ruleMatchers } : {}),
        ...(gated.rewrittenInput ? { rewrittenInput: gated.rewrittenInput } : {}),
        ...(gated.hookAutoApprovalEligible ? { hookAutoApprovalEligible: true } : {}),
        permissionMode: rawMode,
    };
}
/**
 * Evaluate a tool call against a Compute Environment's permission policy using
 * the exact same PermissionEngine, checkers, rule matcher, auto-classifier
 * reducer, and bypassPermissions ask-gate as Desktop LocalPermissionFacade.
 */
export async function evaluateComputeEnvToolPermission(input, binding) {
    if (!isComputeEnvPermissionEnabled(binding)) {
        return {
            behavior: 'allow',
            reason: 'Compute environment does not gate tool permissions',
        };
    }
    const rawMode = normalizeComputeEnvPermissionMode(input.permissionMode, binding);
    const mode = normalizeEngineMode(rawMode);
    const askPolicy = modeToAskPolicy(mode);
    const platform = inferComputeEnvPlatform(binding);
    const homeDir = inferComputeEnvHomeDir(binding.workspace_root, platform);
    const rules = [...(input.rules ?? [])];
    const localeHint = resolveLocaleHint(input.conversationMessages);
    const plainInput = input.toolInput;
    const localHardCheck = evaluateHostHardChecks(input.toolName, input.toolInput, binding.workspace_root, { ...(homeDir ? { homeDir } : {}), platform });
    const boundaryDenial = resolveBoundaryDenial({
        params: { toolName: input.toolName, input: plainInput },
        localHardCheck,
        rules,
        localeHint,
        platform,
    });
    if (boundaryDenial) {
        return finalizeConnectorVerdict(boundaryDenial, rawMode, input.toolName, input.toolInput);
    }
    const pathImpl = platform === 'win32' ? win32 : posix;
    const effectiveHomeDir = homeDir ?? '';
    const effectiveDataDir = effectiveHomeDir ? pathImpl.join(effectiveHomeDir, '.minimax') : '';
    const isReadOnlyTool = input.toolName === 'read' ||
        input.toolName === 'glob' ||
        input.toolName === 'grep' ||
        input.toolName === 'list';
    const sandboxAllowPaths = isReadOnlyTool && effectiveDataDir
        ? [
            pathImpl.join(effectiveDataDir, 'skills'),
            pathImpl.join(effectiveDataDir, '.builtin-skills'),
            pathImpl.join(effectiveDataDir, 'ptc'),
            ...(input.agentName
                ? [pathImpl.join(effectiveDataDir, 'agents', input.agentName, 'skills')]
                : []),
        ]
        : [];
    const ctx = createToolPermissionContext({
        mode,
        nativeDelete: true,
        rules,
        workingDirectory: binding.workspace_root,
        allowedWorkingPaths: [...(input.trustedWorkspaceRoots ?? [])],
        sandboxAllowPaths,
        trustedExactWritePaths: [...(input.trustedExactWritePaths ?? [])],
        sessionOwnedReadablePaths: [...(input.sessionOwnedReadablePaths ?? [])],
        dataDir: effectiveDataDir,
        homeDir: effectiveHomeDir,
        agentName: input.agentName,
        sessionId: input.sessionId,
        platform,
        shellFamily: input.shellFamily ?? 'posix',
    });
    const engine = getSharedPermissionEngine();
    const decision = engine.checkPermission(input.toolName, plainInput, ctx, {
        policyOwner: 'core',
        ...(input.trustedMcpRuleSubject ? { mcpRuleSubject: input.trustedMcpRuleSubject } : {}),
    });
    const policyAsk = resolveLocalPolicyAsk({
        askPolicy,
        localHardCheck,
        decision,
        rules,
        params: { toolName: input.toolName, input: plainInput },
        platform,
    });
    if (policyAsk) {
        return finalizeConnectorVerdict(policyAsk, rawMode, input.toolName, input.toolInput);
    }
    if (decision.behavior === 'allow') {
        return finalizeConnectorVerdict({
            behavior: 'allow',
            reason: formatDecisionReason(decision.reason, 'allow', localeHint),
            ...(decision.rewrittenInput ? { rewrittenInput: decision.rewrittenInput } : {}),
        }, rawMode, input.toolName, input.toolInput);
    }
    if (decision.behavior === 'deny') {
        return finalizeConnectorVerdict({
            behavior: 'deny',
            reason: formatDecisionReason(decision.reason, 'deny', localeHint),
            denySource: classifyDenySource(decision.reason),
        }, rawMode, input.toolName, input.toolInput);
    }
    const baseAsk = {
        behavior: 'ask',
        reason: formatDecisionReason(decision.reason, 'ask', localeHint),
        ruleContents: decision.ruleContents,
        ruleMatchers: decision.ruleMatchers,
        rewrittenInput: decision.rewrittenInput,
        ...(isOrdinaryFallbackAsk(decision.reason) ? { hookAutoApprovalEligible: true } : {}),
    };
    if (askPolicy === 'never') {
        return finalizeConnectorVerdict(baseAsk, rawMode, input.toolName, input.toolInput);
    }
    if (askPolicy === 'deny') {
        return finalizeConnectorVerdict({
            behavior: 'deny',
            reason: `Denied by dontAsk permission mode: ${baseAsk.reason}`,
            denySource: 'rule',
        }, rawMode, input.toolName, input.toolInput);
    }
    if (askPolicy === 'on-request' || decision.skipAutoClassifier || !input.classifyViaCloud) {
        return finalizeConnectorVerdict(baseAsk, rawMode, input.toolName, input.toolInput);
    }
    const timeoutMs = input.classifyTimeoutMs ?? AUTO_CLASSIFIER_TIMEOUT_MS_DEFAULT;
    const conversationContext = input.conversationMessages
        ? renderConversationContext(input.conversationMessages)
        : '';
    let gatewayVerdict;
    try {
        gatewayVerdict = await input.classifyViaCloud({
            toolName: input.toolName,
            input: serializeToolInput(input.toolName, plainInput),
            platform,
            ...(homeDir ? { homeDir } : {}),
            workspaceRoot: binding.workspace_root,
            mode: 'auto',
            conversationContext,
            agentId: input.agentName,
            sessionId: input.sessionId,
        });
    }
    catch {
        const errVerdict = mapClassifierRecommendation(decision, 'ask', formatAutoClassifierReason('timeout', formatTimeoutSuffixSeconds(timeoutMs), localeHint), 'core');
        return finalizeConnectorVerdict(errVerdict, rawMode, input.toolName, input.toolInput);
    }
    const classified = mapCloudGatewayDecision(decision, gatewayVerdict, localeHint, timeoutMs);
    return finalizeConnectorVerdict(classified, rawMode, input.toolName, input.toolInput);
}
//# sourceMappingURL=connector-permission.js.map