/**
 * Pure mappings from engine, checker and classifier outcomes to the facade's
 * public decision shape. They hold no facade state.
 */
import path from 'node:path';
import { formatDecisionReason, reducePermissionClassifierDecision, } from '@mavis/permission';
import { createLearnedIntranetHostProbe, IntranetGuard, } from '../../web-fetch/index.js';
import { selectMatchingRule } from '../rules/rule-match.js';
/** `web_fetch` only reads; a call naming any other method cannot be cleared without a card. */
const WEB_FETCH_READ_METHODS = new Set(['GET', 'HEAD']);
/** Why `auto` needs no card for this call; the card reason stays the local-policy one. */
const PUBLIC_WEB_FETCH_ALLOW_REASON = 'Allowed: web_fetch reads a public HTTP(S) URL that resolves outside this device and its private network.';
export function readPermissionPolicyOwner(value) {
    if (value === undefined || value === 'core')
        return 'core';
    return 'engine';
}
export function bashCommandLogFields(toolName, command) {
    return toolName === 'bash' && command ? { command } : {};
}
export function normalizeEngineMode(mode) {
    if (mode === 'acceptEdits')
        return 'default';
    return mode === 'off' ? 'bypassPermissions' : mode;
}
/**
 * Builds the read-only intranet guard behind the `auto`-mode `web_fetch` check.
 * Uses `dnsCacheTtlMs: 0` so OS DNS flushes on VPN connect/disconnect take
 * effect immediately instead of reusing a 60s cached public verdict.
 */
export function createWebFetchPolicyGuard(options) {
    const isLearnedIntranetHost = createLearnedIntranetHostProbe({
        stateFilePath: () => {
            const dir = options.dataDir();
            return dir ? path.join(dir, 'web-fetch', 'intranet-hosts.json') : undefined;
        },
        ...(options.now ? { now: options.now } : {}),
    });
    return new IntranetGuard({
        isLearnedIntranetHost,
        dnsCacheTtlMs: 0,
        ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
        ...(options.now ? { now: options.now } : {}),
    });
}
/**
 * True only for a public HTTP(S) GET/HEAD that cannot reach this device or its
 * private network. Intranet literals, reserved suffixes, single-label names,
 * learned intranet hosts, private DNS answers, credentialed URLs, non-read
 * methods and resolver failures all return false so they keep asking.
 * @internal Exported only for focused tests.
 */
export async function isCardFreeWebFetch(input, guard) {
    if (!isWebFetchReadMethod(input.method))
        return false;
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!url)
        return false;
    return (await guard.classify(url)) === 'forwardable';
}
function isWebFetchReadMethod(method) {
    if (method === undefined)
        return true;
    return typeof method === 'string' && WEB_FETCH_READ_METHODS.has(method.toUpperCase());
}
/**
 * Bypass-immune local denials stop before the engine. The Bash checker then
 * evaluates individual subcommands, so a stored rejection of the complete
 * script is also honored before splitting it into those commands.
 */
export function resolveBoundaryDenial(input) {
    const { params, localHardCheck, recoverableNativeDelete, rules, localeHint } = input;
    if (localHardCheck?.behavior === 'deny' &&
        localHardCheck.denyKind === 'bypass-immune' &&
        !recoverableNativeDelete) {
        return { behavior: 'deny', reason: localHardCheck.reason, denySource: 'safety-immune' };
    }
    const wholeScriptRule = params.toolName === 'bash'
        ? selectMatchingRule(rules, params.toolName, params.input)
        : undefined;
    if (wholeScriptRule?.ruleBehavior !== 'deny')
        return undefined;
    return {
        behavior: 'deny',
        reason: formatDecisionReason({ type: 'rule', rule: wholeScriptRule }, 'deny', localeHint),
        denySource: 'rule',
    };
}
/**
 * Resolves a local-policy check (`web_fetch`, `website_deploy`, sensitive
 * credential paths) when the engine would otherwise allow the call without an
 * explicit allow rule.
 *
 * Under `auto` (`on-request-llm`), an unruled `web_fetch` read that the guard
 * proves public is allowed directly (`local_policy_public_allow`), matching
 * `web_search`. Under `default` (`on-request`), or whenever an explicit rule or
 * non-public target applies, it remains an `ask` (`local_policy`).
 */
export async function resolveLocalPolicyVerdict(input) {
    const { askPolicy, localHardCheck, decision, rules, params, webFetchGuard } = input;
    const matchedRule = selectMatchingRule(rules, params.toolName, params.input);
    if (!needsLocalPolicyReview(askPolicy, localHardCheck, decision) ||
        matchedRule?.ruleBehavior === 'allow') {
        return undefined;
    }
    if (params.toolName === 'web_fetch' &&
        askPolicy === 'on-request-llm' &&
        !matchedRule &&
        (await isCardFreeWebFetch(params.input, webFetchGuard))) {
        return {
            verdict: { behavior: 'allow', reason: PUBLIC_WEB_FETCH_ALLOW_REASON },
            source: 'local_policy_public_allow',
        };
    }
    return {
        verdict: { behavior: 'ask', reason: localHardCheck.reason },
        source: 'local_policy',
    };
}
function needsLocalPolicyReview(askPolicy, localHardCheck, decision) {
    return (askPolicy !== 'never' &&
        localHardCheck?.behavior === 'deny' &&
        localHardCheck.denyKind === 'policy' &&
        decision.behavior === 'allow' &&
        decision.reason.type !== 'rule');
}
export function isOrdinaryFallbackAsk(reason) {
    if (reason.type === 'workingDirectory')
        return true;
    if (reason.type === 'safetyCheck')
        return reason.category === 'noMatchingPermissionRule';
    if (reason.type !== 'subcommandResults')
        return false;
    let sawAsk = false;
    for (const subcommand of reason.reasons.values()) {
        if (subcommand.behavior === 'deny')
            return false;
        if (subcommand.behavior !== 'ask')
            continue;
        sawAsk = true;
        if (!isOrdinaryFallbackAsk(subcommand.reason))
            return false;
    }
    return sawAsk;
}
/**
 * Map an engine `deny` {@link DecisionReason} to its LLM-facing source tag.
 * A `rule` reason is a user-configured deny rule; everything else
 * (safetyCheck / dangerousRemoval / pathValidation / …) is a built-in safety
 * boundary. For a compound bash command the reason is a `subcommandResults`
 * map — we attribute it to the first `deny` subcommand's inner reason
 * (deny sorts first, matching {@link formatSubcommandDecisionReason}).
 */
export function classifyDenySource(reason) {
    if (reason.type === 'rule')
        return 'rule';
    if (reason.type === 'subcommandResults') {
        for (const sub of reason.reasons.values()) {
            if (sub.behavior === 'deny') {
                return sub.reason.type === 'rule' ? 'rule' : 'safety';
            }
        }
        return 'safety';
    }
    return 'safety';
}
export function mapClassifierRecommendation(decision, behavior, reason, policyOwner) {
    const recommendation = { type: 'safetyCheck', description: reason };
    let reduced;
    if (policyOwner === 'core') {
        reduced = reducePermissionClassifierDecision(decision, { behavior, reason: recommendation });
    }
    else if (behavior === 'allow') {
        reduced = {
            behavior: 'allow',
            reason: recommendation,
            rewrittenInput: decision.rewrittenInput,
        };
    }
    else {
        reduced = { ...decision, reason: recommendation };
    }
    if (reduced.behavior === 'deny') {
        return {
            behavior: 'deny',
            reason: formatDecisionReason(reduced.reason, 'deny'),
            denySource: classifyDenySource(reduced.reason),
        };
    }
    if (reduced.behavior === 'allow') {
        return {
            behavior: 'allow',
            reason,
            rewrittenInput: reduced.rewrittenInput,
        };
    }
    return {
        behavior: 'ask',
        reason,
        ruleContents: reduced.ruleContents,
        ruleMatchers: reduced.ruleMatchers,
        rewrittenInput: reduced.rewrittenInput,
    };
}
export function serializeToolInput(toolName, input) {
    if (toolName === 'bash' && typeof input.command === 'string') {
        return input.command;
    }
    if (typeof input.file_path === 'string')
        return input.file_path;
    if (typeof input.filePath === 'string')
        return input.filePath;
    if (typeof input.path === 'string')
        return input.path;
    if (typeof input.pattern === 'string')
        return input.pattern;
    try {
        return JSON.stringify(input);
    }
    catch {
        return '';
    }
}
export function formatTimeoutSuffixSeconds(timeoutMs) {
    const secs = Math.round(timeoutMs / 1000);
    return ` (>${secs}s)`;
}
//# sourceMappingURL=verdict-mapping.js.map