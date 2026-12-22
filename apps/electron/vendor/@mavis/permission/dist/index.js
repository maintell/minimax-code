/**
 * Permission subsystem — public surface.
 *
 * The public surface is:
 *
 *   - `PermissionEngine` + deterministic checkers in `tools/*` — checker
 *     dispatch and the explicit legacy rollback path used by
 *     `LocalPermissionFacade`.
 *   - `permission-core.ts` — the default production policy reducer plus the
 *     structured CommandIntent / ExecutionPlan contract.
 *   - HARD/SOFT dangerous-pattern registries in `classifier/dangerous-patterns.ts`
 *     consumed internally by the tool checkers.
 *   - `cloud-classify-client.ts` — utility for hosts to know whether to call
 *     the cloud gateway (`shouldUseCloudClassify`) and to resolve the API URL.
 *   - `reason-format.ts` — localized DecisionReason formatter shared by
 *     decision callers (facade, future cloud-runtime).
 *   - `cloud-gateway.ts` / `http-cloud-gateway-client.ts` /
 *     `conversation-renderer.ts` / `ask-policy.ts` — the cloud-gateway decision
 *     path the facade routes `auto` mode through.
 *
 * Hosts must call `configurePermissionHost(...)` once at startup to wire the
 * concrete ports declared in `host-ports.ts`. Cross-cutting helpers (logger,
 * region/build-env, datetime) flow through `configurePermissionHost`.
 */
// ── Deterministic safety registries (verbatim regex source of truth) ──
export { HARD_BLOCKED_REGISTRY, SOFT_RISK_REGISTRY, SUBCOMMAND_DANGEROUS_PATTERNS, ALL_DANGEROUS_COMMAND_PATTERNS, DESTRUCTIVE_STANDALONE_COMMANDS, CROSS_PLATFORM_CODE_EXEC, DANGEROUS_BASH_PATTERNS, PIPE_TO_SHELL_PATTERN, LOCAL_SCRIPT_INTERPRETERS_RE, hardBlockedCategoryIsFinalDeny, matchHardBlockedBash, matchHardBlockedFsRead, matchSecretReadForm, allPipeToShellAreInlineLiteralC, isDangerousBashPermission, } from './classifier/dangerous-patterns.js';
export { PermissionEngine } from './engine.js';
export { registerDefaultCheckers } from './tools/index.js';
export { EXTENSION_DEV_ROOT_SEGMENTS, EXTENSION_DEV_SESSION_SEGMENT, } from './tools/extension-dev-directory.js';
export { unwrapCommandWrappers, unwrapBashCommandWrappers, readBashInlineScript, } from './tools/bash-wrapper-unwrap.js';
export { isRmCommand, parseRmTargets, splitCommand } from './tools/bash-permission.js';
export { stripDataHeredocBodies } from './tools/bash-safety-scan.js';
export { splitShellSourceSegments } from './tools/bash-split.js';
export { parseScriptPlainCommands, parseShellLcPlainCommands, parseShellLcSingleCommandPrefix, } from './tools/bash-ast.js';
export { parseWindowsNativeDelete, } from './tools/windows-native-delete.js';
export { readWindowsTrashExecution, withWindowsTrashExecution, } from './windows-trash-execution.js';
export { canonicalMavisTrashProgramName, isMavisTrashProgramName, isRuntimeMavisTrashProgramName, windowsTrashLauncherPath, windowsTrashRuntimeFileNames, windowsTrashRuntimeId, } from './windows-trash-launcher.js';
export { snapshotPermissionEffectiveInput, snapshotPermissionInput } from './effective-input.js';
export { createPermissionExecutionPlan, validatePermissionExecutionPlan, } from './execution-plan.js';
export { isKnownSafeCommand } from './tools/safe-command.js';
export { isKnownSafePowerShellCommand } from './tools/safe-command.js';
export { findGitSubcommand } from './tools/safe-command.js';
export { shellTokenize } from './tools/shell-tokenize.js';
export { isSameResolvedPath, reachesRootInOtherCase } from './tools/path-identity.js';
export { READ_ONLY_TOOLS, TEMPLATE_SUFFIXES } from './tools/fs-permission.js';
export { WRITE_TOOLS } from './tools/fs-input.js';
export { resolveWriteTargetLocation } from './tools/fs-input.js';
export { createToolPermissionContext } from './context.js';
export { resolvePermissionPath } from './path-resolver.js';
export { extractApplyPatchIntents, extractBashPathIntents } from './tools/path-capability.js';
export { readBashCommand, gitBashCommandName } from './tools/bash-command.js';
export { findHeredocBodies } from './tools/bash-split.js';
export { isShellCommentStart, findShellCommentLineEnd, readBashExpansion, } from './tools/bash-expansion.js';
export { commandHasExecutedHeredocBody, commandHasShellScriptHeredocBody, } from './tools/bash-safety-scan.js';
export { reducePermissionClassifierDecision, reducePermissionDecision, reducePermissionEvaluation, permissionModeToProfile, } from './permission-core.js';
// ── MCP rule identity `(plugin, server, tool)` ──
export { MCP_ALLOW_NOT_INHERITED, MCP_PLUGIN_RULE_PREFIX, mcpPluginRuleKey, } from './mcp-rule-subject.js';
export { adaptLegacyPermissionResult, evaluateLegacyPermission, } from './legacy-permission-adapter.js';
export { shouldUseCloudClassify } from './classifier/cloud-classify-client.js';
// ── Default cloud-gateway classifier budget. `HttpCloudGatewayClient` uses
//    this as its per-call timeout default.
export const AUTO_CLASSIFIER_TIMEOUT_MS_DEFAULT = 60_000;
// ── Host-port surface (consumed by hosts to wire concrete deps) ──
export { configurePermissionHost, resetPermissionHostForTesting, getPermissionManagedAuthToken, getPermissionManagedBackendRoutingHeaders, getPermissionAccountHoldReporter, getPermissionPrompt, } from './host-utils.js';
// ── Localized reason formatter (shared wire output) ──
export { formatDecisionReason, formatAutoClassifierReason, formatBlockedToolReason, localeOrDefault, } from './reason-format.js';
// ── User-locale detection (used by hosts to pick zh/en templates) ──
export { detectTextLocale, detectMessagesLocale } from './locale-detect.js';
export { modeToAskPolicy } from './ask-policy.js';
export { renderConversationContext } from './conversation-renderer.js';
export { HttpCloudGatewayClient } from './http-cloud-gateway-client.js';
export { InMemoryCloudGatewayClient } from './in-memory-cloud-gateway-client.js';
export { createDeferredPluginHookPermissionCapability } from './plugin-hook-permission-port.js';
// ── Shared host policy helpers (consumed identically by desktop & cloud hosts) ──
export { selectMatchingRule } from './host-policy/rule-match.js';
export { localPermissionRuleToolName, buildLocalPermissionRuleContents, buildPermissionToolDescription, } from './host-policy/host-rules.js';
export { sensitivePathScanSurface } from './host-policy/sensitive-command-surface.js';
export { buildLocalBypassImmuneDenyReason, buildLocalPolicyDenyReason, readHostPermissionCommand, } from './host-policy/hard-safety.js';
export { applyAskGate } from './host-policy/ask-gate.js';
export { resolveBoundaryDenial, resolveLocalPolicyAsk, isOrdinaryFallbackAsk, classifyDenySource, mapClassifierRecommendation, serializeToolInput, formatTimeoutSuffixSeconds, } from './host-policy/verdict-mapping.js';
//# sourceMappingURL=index.js.map