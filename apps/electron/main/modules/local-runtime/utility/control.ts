import { MINIAPP_CREATION_OBSERVATION_KEYS, parseMiniAppCreationObservation } from "@mavis/shared/miniapp-launchpad";
import { isCollectionPolicy } from "@mavis/shared/collection-policy";
import { parseWorkspaceIndexingObservation } from "../../observability/workspace-indexing";
import { isOutboxOwnerUserId } from "../../observability/owner";
import { ELECTRON_BROWSER_PUBLIC_ACTIONS } from "../../browser/electron-browser-route-policy";
/** IPC channel used to deliver a transport MessagePort to a renderer. */
export let RUNTIME_TRANSPORT_PORT_CHANNEL = 'runtime:transport-port';
/** IPC channels used to release the renderer's runtime startup gate. */
export let RUNTIME_READY_CHANNEL = 'runtime:ready';
export let RUNTIME_FAILED_CHANNEL = 'runtime:failed';
/**
 * IPC channel broadcast to renderers when the utility process is lost.
 * Mirrored as `IPC_CHANNELS.RUNTIME_TRANSPORT_LOST` in config/constants.ts
 * and the preload's inlined channel table — this module is the canonical
 * value (kept import-free of Electron-main config so runtime modules can be
 * unit-tested without an `app` global).
 */
export let RUNTIME_TRANSPORT_LOST_CHANNEL = 'runtime:transport-lost';
/** `serviceName` for the forked utility process (crash filtering). */
export let LOCAL_RUNTIME_UTILITY_SERVICE_NAME = 'mavis-local-runtime';
/**
 * Bootstrap milestones reported by the child, coarsest first. Main's stall
 * watchdog treats a FIRST-SEEN stage as proof the child is still doing work,
 * so the no-progress window restarts.
 *
 * `modules-runtime-v2-done` and `modules-common-done` report the two heavy ESM
 * graphs the child loads in a single Promise.all. Their completion order is
 * nondeterministic, so they deliberately share a rank (see
 * {@link utilityBootstrapStageRank}) and main must not treat either arrival
 * order as going backwards. `modules-loaded` stays as the terminal marker of
 * that phase, keeping the ordering contract with `sqlite-ready` intact.
 *
 * Keep this list short. Every stage is one more re-arm the watchdog grants,
 * which is why total bootstrap tolerance stays bounded by
 * (distinct stages + 1) x window instead of growing with the number of pings.
 */
export let UTILITY_BOOTSTRAP_STAGES = [
    'node-entry',
    'modules-runtime-v2-done',
    'modules-common-done',
    'modules-loaded',
    'sqlite-ready',
];
/**
 * The two module substages that make up the `modules-loaded` phase, in a fixed
 * declaration order so a stall diagnostic reads the same regardless of which
 * import actually won the race.
 */
export let UTILITY_MODULE_SUBSTAGES = [
    'modules-runtime-v2-done',
    'modules-common-done',
];
/**
 * Monotonic ordering used for forward-progress checks. NOT the array index:
 * the two module substages share a rank on purpose, because they resolve out
 * of one Promise.all and either may land first. Anything that ranks stages by
 * position in {@link UTILITY_BOOTSTRAP_STAGES} would discard the later of the
 * two arrivals as out-of-order and kill a child that was still making
 * progress.
 */
const UTILITY_BOOTSTRAP_STAGE_RANKS = {
    'node-entry': 0,
    'modules-runtime-v2-done': 1,
    'modules-common-done': 1,
    'modules-loaded': 2,
    'sqlite-ready': 3,
};
export function utilityBootstrapStageRank(stage) {
    return UTILITY_BOOTSTRAP_STAGE_RANKS[stage];
}
/**
 * Bound for {@link RuntimeInitFailedMessage.detail}. Shared with the
 * utility-side diagnostic formatter so the sender can never produce a value
 * the validator rejects (a rejected init-failed message would downgrade the
 * failure into a slower bootstrap-timeout recovery).
 */
export let MAX_RUNTIME_INIT_FAILURE_DETAIL_LENGTH = 2048;
export function isNetworkProbeOrigin(value) {
    return typeof value === 'string' && value.length <= 512 && /^https?:\/\/[^\s/?#@]+$/.test(value);
}
const BROWSER_BROKER_LIFECYCLE_TYPES = {
    turn_end: true,
    program_start: true,
    program_end: true,
};
export function isBrowserBrokerLifecycleMessage(value) {
    if (!isRecord(value) || value.type !== 'browser-lifecycle')
        return false;
    if (!hasMessageKeys(value, ['type', 'event']))
        return false;
    const event = value.event;
    if (!isRecord(event) || Array.isArray(event))
        return false;
    if (!hasMessageKeys(event, ['type', 'sessionId', 'turnId'], ['ephemeral']))
        return false;
    return (typeof event.type === 'string' &&
        BROWSER_BROKER_LIFECYCLE_TYPES[event.type] === true &&
        typeof event.sessionId === 'string' &&
        event.sessionId.length > 0 &&
        event.sessionId.length <= 512 &&
        typeof event.turnId === 'string' &&
        event.turnId.length > 0 &&
        event.turnId.length <= 512 &&
        (event.ephemeral === undefined || event.ephemeral === true));
}
export let BROWSER_BROKER_ERROR_DETAIL_MAX_LENGTH = 600;
export let DIAGNOSTICS_BROKER_METHODS = ['uploadDiagnosticBundle'];
function isRecord(value) {
    return typeof value === 'object' && value !== null;
}
const MAX_CLONE_DEPTH = 32;
const MAX_CLONE_NODES = 100000;
const MAX_CLONE_STRING_LENGTH = 16 * 1024 * 1024;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_APP_INSTANCE_ID = /^app_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.includes(key));
}
function hasMessageKeys(value, required, optional = []) {
    return (hasOnlyKeys(value, [...required, ...optional]) &&
        required.every((key) => Object.prototype.hasOwnProperty.call(value, key)));
}
export function isSafeMiniAppPluginId(value) {
    return (typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 256 &&
        value.trim() === value &&
        !/[\u0000-\u001f\u007f]/u.test(value));
}
export function isSafeBrokerRequestId(value) {
    return typeof value === 'string' && SAFE_REQUEST_ID.test(value);
}
function isSafeAppInstanceId(value) {
    return typeof value === 'string' && SAFE_APP_INSTANCE_ID.test(value);
}
/**
 * Accepts only what the utility-side diagnostic formatter can emit: a
 * non-empty single-line string without control characters, bounded by
 * {@link MAX_RUNTIME_INIT_FAILURE_DETAIL_LENGTH}.
 */
export function isSafeRuntimeInitFailureDetail(value) {
    return (typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_RUNTIME_INIT_FAILURE_DETAIL_LENGTH &&
        !/[\u0000-\u001f\u007f]/.test(value));
}
/**
 * The marker carries no free-form text on purpose, so validation reduces to
 * the pid. It stays optional (the conflict is proven by the fence, not by a
 * readable lease file), but a present pid must be a real one: main renders it
 * into an instruction naming the process the user should quit.
 */
export function isRuntimeInitOwnerConflictMarker(value) {
    if (!isRecord(value))
        return false;
    if (!hasMessageKeys(value, [], ['holderPid']))
        return false;
    return value.holderPid === undefined || isPositiveSafeInteger(value.holderPid);
}
const MAX_CLONE_VIOLATION_PATH_LENGTH = 200;
const SAFE_CLONE_PATH_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/u;
function cloneViolationPath(segments) {
    let path = '';
    for (const segment of segments) {
        if (typeof segment === 'number')
            path += `[${segment}]`;
        else if (SAFE_CLONE_PATH_KEY.test(segment))
            path += path ? `.${segment}` : segment;
        else
            path += '[key]';
    }
    if (!path)
        return '(root)';
    if (path.length <= MAX_CLONE_VIOLATION_PATH_LENGTH)
        return path;
    // Keep the start (which result field) and the end (where it broke).
    const tail = 60;
    return `${path.slice(0, MAX_CLONE_VIOLATION_PATH_LENGTH - tail - 1)}…${path.slice(-tail)}`;
}
/**
 * Broker payloads intentionally use a JSON-like subset of structured clone.
 * This excludes accessors, custom prototypes, cycles and executable values,
 * while retaining every value shape used by Browser and diagnostics results.
 * Returns the first rule the value breaks, or undefined when it is valid.
 * Depth counts from the value itself (0); a primitive inside an object at
 * depth d sits at d + 1, and anything deeper than {@link MAX_CLONE_DEPTH} fails.
 */
export function strictStructuredCloneViolation(value) {
    const ancestors = new Set();
    const path = [];
    let nodes = 0;
    const visit = (candidate, depth) => {
        nodes += 1;
        if (nodes > MAX_CLONE_NODES)
            return 'nodes';
        if (depth > MAX_CLONE_DEPTH)
            return 'depth';
        if (candidate === null || candidate === undefined)
            return undefined;
        if (typeof candidate === 'string') {
            return candidate.length <= MAX_CLONE_STRING_LENGTH ? undefined : 'string_length';
        }
        if (typeof candidate === 'boolean')
            return undefined;
        if (typeof candidate === 'number') {
            return Number.isFinite(candidate) ? undefined : 'non_finite_number';
        }
        if (typeof candidate !== 'object')
            return 'type';
        if (ancestors.has(candidate))
            return 'cycle';
        if (Array.isArray(candidate)) {
            ancestors.add(candidate);
            for (let index = 0; index < candidate.length; index += 1) {
                path.push(index);
                const rule = visit(candidate[index], depth + 1);
                if (rule)
                    return rule;
                path.pop();
            }
            ancestors.delete(candidate);
            return undefined;
        }
        const prototype = Object.getPrototypeOf(candidate);
        if (prototype !== Object.prototype && prototype !== null)
            return 'prototype';
        const descriptors = Object.getOwnPropertyDescriptors(candidate);
        ancestors.add(candidate);
        for (const [key, descriptor] of Object.entries(descriptors)) {
            path.push(key);
            if (!('value' in descriptor))
                return 'accessor';
            const rule = visit(descriptor.value, depth + 1);
            if (rule)
                return rule;
            path.pop();
        }
        ancestors.delete(candidate);
        return undefined;
    };
    try {
        const rule = visit(value, 0);
        return rule ? { rule, path: cloneViolationPath(path) } : undefined;
    }
    catch {
        // A Proxy trap or similar threw while the value was read.
        return { rule: 'type', path: cloneViolationPath(path) };
    }
}
export function isStrictStructuredCloneValue(value) {
    return strictStructuredCloneViolation(value) === undefined;
}
const STRICT_STRUCTURED_CLONE_RULE_TEXT = {
    depth: `result nesting exceeds ${MAX_CLONE_DEPTH} levels`,
    nodes: `result has more than ${MAX_CLONE_NODES} values`,
    string_length: `result has a string longer than ${MAX_CLONE_STRING_LENGTH} characters`,
    non_finite_number: 'result has a non-finite number (NaN or Infinity)',
    prototype: 'result has a non-plain object',
    cycle: 'result has a circular reference',
    accessor: 'result has an accessor property',
    type: 'result has an unsupported value type',
};
/**
 * The `detail` of an `invalid_result` Browser broker error: which broker limit
 * the result broke and where, plus how to read the page in smaller parts. It
 * is a complete `reason Next: next` message, so the Utility client shows it
 * instead of the bare fixed message. Only rule text and key/index paths.
 */
export function browserInvalidResultDetail(violation) {
    return `${BROWSER_ERROR_MESSAGES.invalid_result}: ${STRICT_STRUCTURED_CLONE_RULE_TEXT[violation.rule]} at ${violation.path}. Next: Read a smaller part of the page instead of repeating this call: query kind "text" or "rows" with a selector, or query kind "semantic" with more specific text.`;
}
export function isStrictStructuredCloneRecord(value) {
    return isRecord(value) && !Array.isArray(value) && isStrictStructuredCloneValue(value);
}
function isRuntimeRoutingContext(value) {
    if (value === undefined)
        return true;
    if (!isRecord(value) || Array.isArray(value))
        return false;
    if (!hasOnlyKeys(value, ['bedrockLane']))
        return false;
    return value.bedrockLane === undefined || typeof value.bedrockLane === 'string';
}
function isUtilityEvalCaptureConfig(value) {
    if (value === undefined)
        return true;
    if (!isRecord(value) || !hasOnlyKeys(value, ['endpoint', 'sessionClioEnabled']))
        return false;
    if (typeof value.endpoint !== 'string')
        return false;
    if (value.sessionClioEnabled !== undefined && typeof value.sessionClioEnabled !== 'boolean') {
        return false;
    }
    try {
        return new URL(value.endpoint).protocol === 'https:';
    }
    catch {
        return false;
    }
}
function isUtilityRunawayGuardConfig(value) {
    return (isRecord(value) &&
        !Array.isArray(value) &&
        hasOnlyKeys(value, ['enabled']) &&
        (value.enabled === undefined || typeof value.enabled === 'boolean'));
}
/**
 * Main parses fields with `parsePromptSuggestionRemotePolicy` before posting,
 * so the utility boundary only checks the envelope shape. Staying lenient keeps
 * a newer field from failing `runtime-init` and blocking the runtime start.
 */
function isUtilityPromptSuggestionPolicy(value) {
    return isRecord(value) && !Array.isArray(value);
}
/** Same lenient envelope check as the prompt-suggestion policy; Main parses fields. */
function isUtilityGenUiPolicy(value) {
    return isRecord(value) && !Array.isArray(value);
}
/** Same lenient envelope check as the prompt-suggestion policy; Main parses fields. */
function isUtilityAdvisorPolicy(value) {
    return isRecord(value) && !Array.isArray(value);
}
/** Same lenient envelope check as the prompt-suggestion policy; Main parses fields. */
function isUtilityBunnyPolicy(value) {
    return isRecord(value) && !Array.isArray(value);
}
/** Same lenient envelope check as the Bunny policy; Main parses fields. */
function isUtilityAccountHoldPolicy(value) {
    return isRecord(value) && !Array.isArray(value);
}
function isUtilityToolResultCompactionConfig(value) {
    if (value === undefined)
        return true;
    if (!isRecord(value) || !hasOnlyKeys(value, ['maxInlineBytes', 'mcpDetailsMaxInlineBytes'])) {
        return false;
    }
    return ((value.maxInlineBytes === undefined || isPositiveSafeInteger(value.maxInlineBytes)) &&
        (value.mcpDetailsMaxInlineBytes === undefined ||
            isPositiveSafeInteger(value.mcpDetailsMaxInlineBytes)));
}
/**
 * Envelope check only, like the Bunny policy: main normalizes the switches and the runtime
 * reads each one on its own. Rejecting a message for a key or value this side does not know
 * would drop every switch with it and, on `runtime-init`, block the runtime start.
 */
function isUtilityBunnyContextConfig(value) {
    return value === undefined || (isRecord(value) && !Array.isArray(value));
}
function isPromptConfigKey(value) {
    return (value === undefined ||
        (Array.isArray(value) &&
            value.length === 32 &&
            value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)));
}
export function isUtilityControlMessage(value) {
    if (!isRecord(value))
        return false;
    switch (value.type) {
        case 'runtime-init':
            return (hasMessageKeys(value, ['type', 'dataDir', 'runtimeStartupToken', 'appVersion', 'hostCapabilities'], [
                'authContext',
                'promptConfigKey',
                'routingContext',
                'evalCapture',
                'contextWindowUsageEnabled',
                'locale',
                'toolResultCompactionConfig',
                'bunnyContextConfig',
                'runawayGuardConfig',
                'accountHoldPolicy',
                'promptSuggestionPolicy',
                'genUiPolicy',
                'advisorPolicy',
                'bunnyPolicy',
                'startupExecutionPolicy',
                'collectionPolicy',
                'computerUseGeneration',
                'workspaceEvalTurnCaptures',
            ]) &&
                typeof value.dataDir === 'string' &&
                value.dataDir.length > 0 &&
                typeof value.runtimeStartupToken === 'string' &&
                value.runtimeStartupToken.length > 0 &&
                typeof value.appVersion === 'string' &&
                value.appVersion.length > 0 &&
                (value.startupExecutionPolicy === undefined ||
                    value.startupExecutionPolicy === 'enabled' ||
                    value.startupExecutionPolicy === 'quarantined') &&
                isRecord(value.hostCapabilities) &&
                hasMessageKeys(value.hostCapabilities, ['browser', 'diagnostics'], ['miniAppSurface']) &&
                typeof value.hostCapabilities.browser === 'boolean' &&
                typeof value.hostCapabilities.diagnostics === 'boolean' &&
                (value.hostCapabilities.miniAppSurface === undefined ||
                    typeof value.hostCapabilities.miniAppSurface === 'boolean') &&
                isStrictStructuredCloneValue(value.authContext) &&
                isPromptConfigKey(value.promptConfigKey) &&
                isRuntimeRoutingContext(value.routingContext) &&
                isUtilityEvalCaptureConfig(value.evalCapture) &&
                isUtilityToolResultCompactionConfig(value.toolResultCompactionConfig) &&
                isUtilityBunnyContextConfig(value.bunnyContextConfig) &&
                (value.runawayGuardConfig === undefined ||
                    isUtilityRunawayGuardConfig(value.runawayGuardConfig)) &&
                (value.accountHoldPolicy === undefined ||
                    isUtilityAccountHoldPolicy(value.accountHoldPolicy)) &&
                (value.promptSuggestionPolicy === undefined ||
                    isUtilityPromptSuggestionPolicy(value.promptSuggestionPolicy)) &&
                (value.genUiPolicy === undefined || isUtilityGenUiPolicy(value.genUiPolicy)) &&
                (value.advisorPolicy === undefined || isUtilityAdvisorPolicy(value.advisorPolicy)) &&
                (value.bunnyPolicy === undefined || isUtilityBunnyPolicy(value.bunnyPolicy)) &&
                (value.collectionPolicy === undefined || isCollectionPolicy(value.collectionPolicy)) &&
                (value.contextWindowUsageEnabled === undefined ||
                    typeof value.contextWindowUsageEnabled === 'boolean') &&
                (value.locale === undefined || value.locale === 'en' || value.locale === 'zh') &&
                (value.computerUseGeneration === undefined ||
                    isPositiveSafeInteger(value.computerUseGeneration)) &&
                (value.workspaceEvalTurnCaptures === undefined ||
                    typeof value.workspaceEvalTurnCaptures === 'boolean'));
        case 'runtime-auth-context':
            return (hasMessageKeys(value, ['type', 'requestId'], ['authContext']) &&
                isSafeBrokerRequestId(value.requestId) &&
                isStrictStructuredCloneValue(value.authContext));
        case 'runtime-routing-context':
            return (hasMessageKeys(value, ['type'], ['routingContext']) &&
                isRuntimeRoutingContext(value.routingContext));
        case 'runtime-shutdown':
            return (hasMessageKeys(value, ['type'], ['app_instance_id']) &&
                (value.app_instance_id === undefined || isSafeAppInstanceId(value.app_instance_id)));
        case 'runtime-context-window-usage':
            return hasMessageKeys(value, ['type', 'enabled']) && typeof value.enabled === 'boolean';
        case 'runtime-locale':
            return (hasMessageKeys(value, ['type', 'locale']) &&
                (value.locale === 'en' || value.locale === 'zh'));
        case 'runtime-computer-use-connect':
            return (hasMessageKeys(value, ['type', 'generation']) && isPositiveSafeInteger(value.generation));
        case 'runtime-ssh-peer-connect':
            return (hasMessageKeys(value, ['type', 'requestId', 'runtimeId', 'connectionId']) &&
                isSafeBrokerRequestId(value.requestId) &&
                typeof value.runtimeId === 'string' &&
                value.runtimeId.length > 0 &&
                value.runtimeId.length <= 256 &&
                isSafeBrokerRequestId(value.connectionId));
        case 'runtime-runaway-guard-config':
            return hasMessageKeys(value, ['type', 'config']) && isUtilityRunawayGuardConfig(value.config);
        case 'runtime-account-hold-policy':
            return hasMessageKeys(value, ['type', 'policy']) && isUtilityAccountHoldPolicy(value.policy);
        case 'runtime-prompt-suggestion-policy':
            return (hasMessageKeys(value, ['type', 'policy']) && isUtilityPromptSuggestionPolicy(value.policy));
        case 'runtime-gen-ui-policy':
            return hasMessageKeys(value, ['type', 'policy']) && isUtilityGenUiPolicy(value.policy);
        case 'runtime-advisor-policy':
            return hasMessageKeys(value, ['type', 'policy']) && isUtilityAdvisorPolicy(value.policy);
        case 'runtime-bunny-policy':
            return (hasMessageKeys(value, ['type', 'requestId', 'policy']) &&
                isSafeBrokerRequestId(value.requestId) &&
                isUtilityBunnyPolicy(value.policy));
        case 'runtime-tool-result-compaction-config':
            return (hasMessageKeys(value, ['type', 'config']) &&
                isUtilityToolResultCompactionConfig(value.config));
        case 'runtime-bunny-context-config':
            return hasMessageKeys(value, ['type', 'config']) && isUtilityBunnyContextConfig(value.config);
        case 'runtime-collection-policy':
            return hasMessageKeys(value, ['type', 'policy']) && isCollectionPolicy(value.policy);
        case 'runtime-flush-logs':
            return hasMessageKeys(value, ['type', 'requestId']) && isSafeBrokerRequestId(value.requestId);
        case 'runtime-session-report-request':
            return (hasMessageKeys(value, ['type', 'requestId', 'sessionId'], ['scope']) &&
                isSafeBrokerRequestId(value.requestId) &&
                typeof value.sessionId === 'string' &&
                value.sessionId.length > 0 &&
                value.sessionId.length <= 512 &&
                (value.scope === undefined || value.scope === 'bunny'));
        case 'runtime-workspace-snapshot-request':
            return (hasMessageKeys(value, ['type', 'requestId', 'sessionId', 'outputDir']) &&
                isSafeBrokerRequestId(value.requestId) &&
                typeof value.sessionId === 'string' &&
                value.sessionId.length > 0 &&
                value.sessionId.length <= 512 &&
                typeof value.outputDir === 'string' &&
                value.outputDir.length > 0 &&
                value.outputDir.length <= 4096);
        case 'runtime-port-connect':
        case 'runtime-port-disconnect':
            return (hasMessageKeys(value, ['type', 'connectionId']) && isSafeBrokerRequestId(value.connectionId));
        default:
            return false;
    }
}
function isSkillRegistryDiagnosticEvent(value) {
    if (!isRecord(value))
        return false;
    if (!isNonNegativeSafeInteger(value.registryCacheCount))
        return false;
    switch (value.type) {
        case 'skill_registry_lru_close_begin':
            return hasMessageKeys(value, ['type', 'registryCacheCount']);
        case 'skill_registry_lru_close_end':
            return (hasMessageKeys(value, ['type', 'registryCacheCount', 'durationMs']) &&
                isNonNegativeSafeInteger(value.durationMs));
        default:
            return false;
    }
}
function isWorkspaceIndexingObservationMessage(value) {
    return (hasMessageKeys(value, ['type', 'ownerUserId', 'event']) &&
        typeof value.ownerUserId === 'string' &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(value.ownerUserId) &&
        isRecord(value.event) &&
        hasMessageKeys(value.event, ['stage', 'outcome', 'timestampMs'], ['kind', 'durationMs', 'fileCount', 'totalBytes']) &&
        parseWorkspaceIndexingObservation(value.event) !== undefined);
}
function isMiniAppCreationObservationMessage(value) {
    return (hasMessageKeys(value, ['type', 'ownerUserId', 'event']) &&
        isOutboxOwnerUserId(value.ownerUserId) &&
        isRecord(value.event) &&
        hasMessageKeys(value.event, [...MINIAPP_CREATION_OBSERVATION_KEYS]) &&
        parseMiniAppCreationObservation(value.event) !== undefined);
}
export function isUtilityStatusMessage(value) {
    if (!isRecord(value))
        return false;
    switch (value.type) {
        case 'runtime-ready':
        case 'runtime-dev-reload-ready':
        case 'runtime-drained':
            return hasMessageKeys(value, ['type']);
        case 'runtime-health':
            return (hasMessageKeys(value, ['type', 'sequence', 'heapUsedBytes', 'heapTotalBytes', 'heapSizeLimitBytes', 'rssBytes'], ['timestampMs', 'externalBytes', 'arrayBuffersBytes', 'cpuUserMicros', 'cpuSystemMicros']) &&
                isNonNegativeSafeInteger(value.sequence) &&
                (value.timestampMs === undefined || isPositiveSafeInteger(value.timestampMs)) &&
                isNonNegativeSafeInteger(value.heapUsedBytes) &&
                isNonNegativeSafeInteger(value.heapTotalBytes) &&
                isPositiveSafeInteger(value.heapSizeLimitBytes) &&
                isNonNegativeSafeInteger(value.rssBytes) &&
                (value.externalBytes === undefined || isNonNegativeSafeInteger(value.externalBytes)) &&
                (value.arrayBuffersBytes === undefined ||
                    isNonNegativeSafeInteger(value.arrayBuffersBytes)) &&
                (value.cpuUserMicros === undefined || isNonNegativeSafeInteger(value.cpuUserMicros)) &&
                (value.cpuSystemMicros === undefined || isNonNegativeSafeInteger(value.cpuSystemMicros)));
        case 'runtime-skill-registry-diagnostic':
            return (hasMessageKeys(value, ['type', 'event']) && isSkillRegistryDiagnosticEvent(value.event));
        case 'runtime-workspace-indexing-observation':
            return isWorkspaceIndexingObservationMessage(value);
        case 'runtime-miniapp-creation-observation':
            return isMiniAppCreationObservationMessage(value);
        case 'runtime-miniapp-permissions-changed':
            return (hasMessageKeys(value, ['type'], ['pluginId']) &&
                (value.pluginId === undefined || isSafeMiniAppPluginId(value.pluginId)));
        case 'runtime-power-demand':
        case 'runtime-agent-shell-discovery':
            return hasMessageKeys(value, ['type', 'active']) && typeof value.active === 'boolean';
        case 'runtime-network-fallback-unhealthy':
            return hasMessageKeys(value, ['type', 'origin']) && isNetworkProbeOrigin(value.origin);
        case 'runtime-database-migration':
            return (hasMessageKeys(value, ['type', 'event']) && isDatabaseMigrationObservation(value.event));
        case 'runtime-bootstrap-progress':
            return (hasMessageKeys(value, ['type', 'stage']) &&
                UTILITY_BOOTSTRAP_STAGES.includes(value.stage));
        case 'runtime-init-failed':
            return (hasMessageKeys(value, ['type', 'message'], ['detail', 'ownerConflict']) &&
                value.message === 'utility runtime initialization failed' &&
                (value.detail === undefined || isSafeRuntimeInitFailureDetail(value.detail)) &&
                (value.ownerConflict === undefined || isRuntimeInitOwnerConflictMarker(value.ownerConflict)));
        case 'runtime-auth-context-applied':
        case 'runtime-bunny-policy-applied':
        case 'runtime-logs-flushed':
            return hasMessageKeys(value, ['type', 'requestId']) && isSafeBrokerRequestId(value.requestId);
        case 'runtime-session-report-result':
            return (hasMessageKeys(value, ['type', 'requestId', 'report']) &&
                isSafeBrokerRequestId(value.requestId) &&
                isStrictStructuredCloneRecord(value.report));
        case 'runtime-workspace-snapshot-result':
            return (hasMessageKeys(value, ['type', 'requestId', 'snapshot']) &&
                isSafeBrokerRequestId(value.requestId) &&
                isStrictStructuredCloneRecord(value.snapshot));
        case 'runtime-session-report-error':
        case 'runtime-workspace-snapshot-error':
            return (hasMessageKeys(value, ['type', 'requestId', 'message']) &&
                isSafeBrokerRequestId(value.requestId) &&
                typeof value.message === 'string' &&
                value.message.length > 0 &&
                value.message.length <= 2048);
        case 'runtime-port-disconnected':
            return (hasMessageKeys(value, ['type', 'connectionId', 'released', 'abortedRequests']) &&
                isSafeBrokerRequestId(value.connectionId) &&
                typeof value.released === 'boolean' &&
                typeof value.abortedRequests === 'number' &&
                Number.isInteger(value.abortedRequests) &&
                value.abortedRequests >= 0);
        default:
            return false;
    }
}
function isNonNegativeSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isPositiveSafeInteger(value) {
    return isNonNegativeSafeInteger(value) && value > 0;
}
export let BROWSER_BROKER_ACTIONS = [
    ...ELECTRON_BROWSER_PUBLIC_ACTIONS,
    'wait_for',
    'get_dom',
    'paste',
    'verify_text',
    'inspect_editable_targets',
    /** One page op of a Browser program (internal, never a model action). */
    'program_op',
    'bind_handoff',
    'finish_handoff',
];
const BROWSER_ACTIONS = new Set(BROWSER_BROKER_ACTIONS);
export function isBrowserBrokerAction(value) {
    return (typeof value === 'string' && BROWSER_ACTIONS.has(value));
}
export function isBrowserBrokerRequestMessage(value) {
    if (!isRecord(value) || value.type !== 'browser-request')
        return false;
    if (!hasMessageKeys(value, ['type', 'requestId', 'context', 'action', 'input']))
        return false;
    if (!isSafeBrokerRequestId(value.requestId))
        return false;
    if (!isRecord(value.context) || Array.isArray(value.context))
        return false;
    if (!hasMessageKeys(value.context, ['sessionId', 'turnId'], ['toolCallId', 'browserAssets', 'ephemeral', 'bunnyBrowserHandoff'])) {
        return false;
    }
    if (value.context.ephemeral !== undefined && value.context.ephemeral !== true)
        return false;
    if (value.context.bunnyBrowserHandoff !== undefined &&
        value.context.bunnyBrowserHandoff !== true) {
        return false;
    }
    if (typeof value.context.sessionId !== 'string' || value.context.sessionId.length === 0) {
        return false;
    }
    if (typeof value.context.turnId !== 'string' || value.context.turnId.length === 0)
        return false;
    if (value.context.toolCallId !== undefined && typeof value.context.toolCallId !== 'string') {
        return false;
    }
    if (value.context.browserAssets !== undefined) {
        if (!Array.isArray(value.context.browserAssets) || value.context.browserAssets.length > 20) {
            return false;
        }
        for (const asset of value.context.browserAssets) {
            if (!isRecord(asset) || Array.isArray(asset))
                return false;
            if (!hasMessageKeys(asset, ['filePath', 'fileName', 'mimeType']))
                return false;
            if (typeof asset.filePath !== 'string' ||
                asset.filePath.length === 0 ||
                typeof asset.fileName !== 'string' ||
                asset.fileName.length === 0 ||
                typeof asset.mimeType !== 'string') {
                return false;
            }
        }
    }
    return (typeof value.action === 'string' &&
        isBrowserBrokerAction(value.action) &&
        isStrictStructuredCloneRecord(value.input));
}
export function isBrowserBrokerAbortMessage(value) {
    return (isRecord(value) &&
        value.type === 'browser-abort' &&
        hasMessageKeys(value, ['type', 'requestId']) &&
        isSafeBrokerRequestId(value.requestId));
}
export function isBrowserBrokerResultMessage(value) {
    return (isRecord(value) &&
        value.type === 'browser-result' &&
        hasMessageKeys(value, ['type', 'requestId', 'result']) &&
        isSafeBrokerRequestId(value.requestId) &&
        Object.prototype.hasOwnProperty.call(value, 'result') &&
        isStrictStructuredCloneValue(value.result));
}
export let BROWSER_ERROR_MESSAGES = {
    aborted: 'Operation aborted',
    ambiguous_target: 'AMBIGUOUS_TARGET: Browser target is not unique; inspect and narrow it',
    browser_action_failed: 'Browser action failed in Electron main',
    browser_operation_timeout: 'Browser action timed out',
    browser_result_too_large: 'BROWSER_RESULT_TOO_LARGE: Browser result exceeded the safe response budget',
    browser_session_poisoned: 'BROWSER_SESSION_POISONED: Browser recovery could not isolate the previous action; open a new Browser tab and inspect it before continuing',
    background_render_busy: 'Background Browser render queue is busy',
    background_render_operation_timeout: 'Background Browser action timed out',
    background_render_queue_timeout: 'Background Browser render queue wait timed out',
    browser_unavailable: 'Browser broker is unavailable',
    browser_user_takeover: 'BROWSER_USER_TAKEOVER: The user has taken over the browser. Stop browser actions for this turn. In your reply, tell the user in plain words which step you stopped at and what they can do next, then end the turn; do not call ask_user to ask whether to continue (its answer does not return control). Do not retry or reacquire control in this turn; you can continue after the user sends a new message.',
    current_tab_occupied: 'CURRENT_TAB_OCCUPIED: This tab is a Mini App; navigate cannot replace its page. For a page inside the app, click its links or use the miniapp open action with a path; for any other web page, use open_tab { url }.',
    duplicate_request: 'Duplicate Browser broker request',
    frame_coordinates_unavailable: 'FRAME_COORDINATES_UNAVAILABLE: Browser cannot safely address this frame by viewport coordinates; inspect the current page and choose a main-frame target',
    // Error triples (`CODE: reason Next: next`, Browser Core browser-errors.ts).
    invalid_element_ref: 'INVALID_ELEMENT_REF: The element ref was not issued by this Browser session. Next: Copy a ref exactly from the latest inspect or query output; inspect again if none fits.',
    invalid_request: 'Invalid Browser broker request',
    invalid_result: 'Invalid Browser broker result',
    browser_page_unavailable: 'BROWSER_PAGE_UNAVAILABLE: Open or inspect an HTTP(S) page in the current Browser tab before using run_script',
    miniapp_capacity_busy: 'MINIAPP_CAPACITY_BUSY: The device has reached its running Mini App limit. Ask which app the user wants to stop before retrying open_tab.',
    miniapp_busy: 'MINIAPP_BUSY: Another Mini App operation is in progress. Wait before retrying open_tab.',
    miniapp_unavailable: 'MINIAPP_UNAVAILABLE: Check the Mini App lifecycle status before retrying open_tab.',
    miniapp_tab_asleep: 'MINIAPP_TAB_ASLEEP: The selected Mini App tab is asleep to save memory; reopen it with open_tab { miniAppId } before using Browser on it',
    snapshot_continuation_mismatch: 'SNAPSHOT_CONTINUATION_MISMATCH: Continue with the exact nextOffset returned by Browser',
    snapshot_kind_mismatch: 'SNAPSHOT_KIND_MISMATCH: Continue the observation with its original Browser action',
    stale_element_ref: 'STALE_ELEMENT_REF: Browser target expired; inspect the current page again',
    stale_snapshot: 'STALE_SNAPSHOT: Browser observation expired; inspect the current page again',
    subagent_tab_not_retainable: "SUBAGENT_TAB_NOT_RETAINABLE: A sub-Agent's pages close when it ends and cannot be kept; report back so the main Agent opens the page for the user",
    tab_not_controlled: 'TAB_NOT_CONTROLLED: No tab is under Agent control for this action. Call list_tabs, then select_tab an existing tab or open_tab a new one before page-changing actions.',
    unverified_write_retry: 'UNVERIFIED_WRITE_RETRY: This write repeats an earlier write on the same target whose result was uncertain, and the page has not been read since; it did not run. Next: Read the page first (inspect, query or screenshot) and check whether the earlier action took effect; to repeat it on purpose, call the action again with input.confirmRetry: true.',
};
const BROWSER_ERROR_CODES = new Set(Object.keys(BROWSER_ERROR_MESSAGES));
export function isBrowserBrokerErrorMessage(value) {
    return (isRecord(value) &&
        value.type === 'browser-error' &&
        hasMessageKeys(value, ['type', 'requestId', 'code', 'message'], ['label', 'timeoutMs', 'detail']) &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.code === 'string' &&
        BROWSER_ERROR_CODES.has(value.code) &&
        value.message === BROWSER_ERROR_MESSAGES[value.code] &&
        (value.label === undefined ||
            (typeof value.label === 'string' && value.label.length > 0 && value.label.length <= 200)) &&
        (value.timeoutMs === undefined ||
            (typeof value.timeoutMs === 'number' &&
                Number.isFinite(value.timeoutMs) &&
                value.timeoutMs > 0)) &&
        (value.detail === undefined ||
            (typeof value.detail === 'string' &&
                value.detail.length > 0 &&
                value.detail.length <= BROWSER_BROKER_ERROR_DETAIL_MAX_LENGTH)));
}
export function isDiagnosticsBrokerRequestMessage(value) {
    return (isRecord(value) &&
        value.type === 'diagnostics-request' &&
        hasMessageKeys(value, ['type', 'requestId', 'method'], ['body']) &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.method === 'string' &&
        value.method.length > 0 &&
        (value.body === undefined || isStrictStructuredCloneRecord(value.body)));
}
export function isDiagnosticsBrokerResultMessage(value) {
    return (isRecord(value) &&
        value.type === 'diagnostics-result' &&
        hasMessageKeys(value, ['type', 'requestId', 'result']) &&
        isSafeBrokerRequestId(value.requestId) &&
        isStrictStructuredCloneRecord(value.result));
}
const DIAGNOSTICS_ERROR_CODES = new Set([
    'diagnostics_request_failed',
    'duplicate_request',
    'invalid_request',
    'invalid_result',
    'unsupported_method',
]);
const DIAGNOSTICS_ERROR_MESSAGES = {
    diagnostics_request_failed: 'Electron diagnostics request failed',
    duplicate_request: 'Duplicate diagnostics broker request',
    invalid_request: 'Invalid diagnostics broker request',
    invalid_result: 'Invalid diagnostics broker result',
    unsupported_method: 'Unsupported diagnostics broker method',
};
export function isDiagnosticsBrokerErrorMessage(value) {
    return (isRecord(value) &&
        value.type === 'diagnostics-error' &&
        hasMessageKeys(value, ['type', 'requestId', 'code', 'message']) &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.code === 'string' &&
        DIAGNOSTICS_ERROR_CODES.has(value.code) &&
        value.message === DIAGNOSTICS_ERROR_MESSAGES[value.code]);
}
export function isAuthRecoveryRequestMessage(value) {
    return (isRecord(value) &&
        hasMessageKeys(value, ['type', 'requestId', 'rejectedAccessToken'], ['loginEpoch']) &&
        value.type === 'auth-recovery-request' &&
        isSafeBrokerRequestId(value.requestId) &&
        typeof value.rejectedAccessToken === 'string' &&
        value.rejectedAccessToken.length > 0 &&
        value.rejectedAccessToken.length <= 16384 &&
        (value.loginEpoch === undefined ||
            (typeof value.loginEpoch === 'string' &&
                value.loginEpoch.length > 0 &&
                value.loginEpoch.length <= 256)));
}
export function isAuthRecoveryResultMessage(value) {
    return (isRecord(value) &&
        hasMessageKeys(value, ['type', 'requestId'], ['authContext']) &&
        value.type === 'auth-recovery-result' &&
        isSafeBrokerRequestId(value.requestId) &&
        isStrictStructuredCloneValue(value.authContext));
}
export function isAuthRecoveryErrorMessage(value) {
    return (isRecord(value) &&
        hasMessageKeys(value, ['type', 'requestId', 'message']) &&
        value.type === 'auth-recovery-error' &&
        isSafeBrokerRequestId(value.requestId) &&
        value.message === 'Desktop auth recovery failed');
}
export function isNetworkProbeRequestMessage(value) {
    return (isRecord(value) &&
        hasMessageKeys(value, ['type', 'requestId', 'origin']) &&
        value.type === 'network-probe-request' &&
        isSafeBrokerRequestId(value.requestId) &&
        isNetworkProbeOrigin(value.origin));
}
export function isNetworkProbeResultMessage(value) {
    return (isRecord(value) &&
        hasMessageKeys(value, ['type', 'requestId'], ['reachable']) &&
        value.type === 'network-probe-result' &&
        isSafeBrokerRequestId(value.requestId) &&
        (value.reachable === undefined || typeof value.reachable === 'boolean'));
}
function isDatabaseMigrationObservation(value) {
    if (!isRecord(value))
        return false;
    if (!hasMessageKeys(value, ['phase', 'startedAtEpochMs', 'pendingMigrationCount'], ['durationMs']))
        return false;
    if (typeof value.startedAtEpochMs !== 'number' ||
        !Number.isFinite(value.startedAtEpochMs) ||
        value.startedAtEpochMs < 0)
        return false;
    if (!isNonNegativeSafeInteger(value.pendingMigrationCount))
        return false;
    if (value.phase === 'started')
        return value.durationMs === undefined;
    return ((value.phase === 'completed' || value.phase === 'failed') &&
        typeof value.durationMs === 'number' &&
        Number.isFinite(value.durationMs) &&
        value.durationMs >= 0);
}
