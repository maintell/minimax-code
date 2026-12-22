import { reducePermissionClassifierDecision } from '../permission-core.js';
import { formatDecisionReason } from '../reason-format.js';
import { selectMatchingRule } from './rule-match.js';
export function resolveBoundaryDenial(input) {
    const { params, localHardCheck, recoverableNativeDelete, rules, localeHint, platform } = input;
    if (localHardCheck?.behavior === 'deny' &&
        localHardCheck.denyKind === 'bypass-immune' &&
        !recoverableNativeDelete) {
        return { behavior: 'deny', reason: localHardCheck.reason, denySource: 'safety-immune' };
    }
    const wholeScriptRule = params.toolName === 'bash'
        ? selectMatchingRule(rules, params.toolName, params.input, platform)
        : undefined;
    if (wholeScriptRule?.ruleBehavior !== 'deny')
        return undefined;
    return {
        behavior: 'deny',
        reason: formatDecisionReason({ type: 'rule', rule: wholeScriptRule }, 'deny', localeHint),
        denySource: 'rule',
    };
}
export function resolveLocalPolicyAsk(input) {
    const { askPolicy, localHardCheck, decision, rules, params, platform } = input;
    if (askPolicy !== 'never' &&
        localHardCheck?.behavior === 'deny' &&
        localHardCheck.denyKind === 'policy' &&
        decision.behavior === 'allow' &&
        decision.reason.type !== 'rule' &&
        selectMatchingRule(rules, params.toolName, params.input, platform)?.ruleBehavior !== 'allow') {
        return { behavior: 'ask', reason: localHardCheck.reason };
    }
    return undefined;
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