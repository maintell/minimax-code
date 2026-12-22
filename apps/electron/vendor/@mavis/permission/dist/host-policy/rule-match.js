/**
 * Pure matching logic for local permission rules: given the persisted rules
 * and a tool call, pick the winning rule (deny > ask > allow).
 */
import path from 'node:path';
const FS_UMBRELLA_TOOL_NAME = 'fs';
const FS_PERMISSION_TOOLS = new Set(['edit', 'write', 'read', 'glob', 'grep', 'list']);
export function selectMatchingRule(rules, toolName, input, platform = process.platform) {
    const matches = rules.filter((rule) => ruleMatches(rule, toolName, input, platform));
    return (matches.find((rule) => rule.ruleBehavior === 'deny') ??
        matches.find((rule) => rule.ruleBehavior === 'ask') ??
        matches.find((rule) => rule.ruleBehavior === 'allow'));
}
function ruleMatches(rule, toolName, input, platform) {
    if (!permissionToolMatches(rule.ruleValue.toolName, toolName))
        return false;
    const matcher = rule.ruleValue.matcher;
    if (matcher)
        return structuredMatcherMatches(matcher, toolName, input, platform);
    const rawContent = rule.ruleValue.ruleContent;
    if (!rawContent)
        return true;
    const content = normalizeRulePatternForInput(input, rawContent);
    const target = permissionInputTarget(toolName, input);
    if (!target)
        return false;
    if (target === content)
        return true;
    if (matchesPathGlob(target, content, platform))
        return true;
    if (isPathLikeWildcard(content))
        return false;
    if (content.endsWith(':*'))
        return matchesCommandPrefix(target, content.slice(0, -2));
    if (content.endsWith('*'))
        return matchesPlainWildcard(target, content.slice(0, -1), toolName);
    return target === content;
}
function structuredMatcherMatches(matcher, toolName, input, platform) {
    if (matcher.kind === 'tool')
        return true;
    const target = permissionInputTarget(toolName, input);
    if (!target)
        return false;
    const pattern = normalizeRulePatternForInput(input, matcher.pattern);
    if (matcher.kind === 'path') {
        if (!matchesPathAction(matcher.actions, toolName))
            return false;
        return target === pattern || matchesPathGlob(target, pattern, platform);
    }
    if (target === pattern)
        return true;
    if (pattern.endsWith(':*')) {
        return matchesCommandPrefix(target, pattern.slice(0, -2));
    }
    if (pattern.endsWith('*')) {
        return matchesPlainWildcard(target, pattern.slice(0, -1), toolName);
    }
    return false;
}
function matchesPathAction(actions, toolName) {
    if (!actions)
        return true;
    const action = permissionInputAction(toolName);
    return action !== undefined && actions.includes(action);
}
function permissionInputAction(toolName) {
    if (toolName === 'read' || toolName === 'glob' || toolName === 'grep' || toolName === 'list') {
        return 'read';
    }
    if (toolName === 'write' || toolName === 'edit' || toolName === 'apply_patch')
        return 'write';
    if (toolName === 'web_fetch' || toolName === 'web_search')
        return 'network';
    return undefined;
}
function permissionToolMatches(ruleToolName, toolName) {
    return (ruleToolName === toolName ||
        (ruleToolName === FS_UMBRELLA_TOOL_NAME && FS_PERMISSION_TOOLS.has(toolName)));
}
function permissionInputTarget(toolName, input) {
    const direct = input.command ?? input.path ?? input.filePath ?? input.file_path ?? input.pattern;
    if (typeof direct === 'string')
        return direct;
    if (typeof input.url === 'string')
        return extractUrlTarget(input.url);
    if (toolName === 'bash' && typeof input.cmd === 'string')
        return input.cmd;
    return safeJsonStringify(input);
}
/** Extract host (preserving non-default port, stripping FQDN trailing dot) for domain rules. */
function extractUrlTarget(url) {
    try {
        const parsed = new URL(url);
        return normalizeHostAuthority(parsed.host);
    }
    catch {
        return url;
    }
}
function normalizeRulePatternForInput(input, pattern) {
    if (!hasParseableUrlInput(input))
        return pattern;
    return normalizeHostAuthority(pattern.trim());
}
function hasParseableUrlInput(input) {
    const direct = input.command ?? input.path ?? input.filePath ?? input.file_path ?? input.pattern;
    if (typeof direct === 'string' || typeof input.url !== 'string')
        return false;
    try {
        return Boolean(new URL(input.url));
    }
    catch {
        return false;
    }
}
function normalizeHostAuthority(authority) {
    const withPort = /^(.*?)(:\d+)$/u.exec(authority);
    if (withPort?.[1] && withPort[2]) {
        return `${withPort[1].replace(/\.$/u, '').toLowerCase()}${withPort[2]}`;
    }
    return authority.replace(/\.$/u, '').toLowerCase();
}
function safeJsonStringify(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return undefined;
    }
}
function isPathLikeWildcard(pattern) {
    return pattern.includes('*') && (pattern.includes('/') || pattern.includes('\\'));
}
function matchesPathGlob(target, pattern, platform) {
    const globPattern = normalizeGlobPattern(pattern);
    if (globPattern.endsWith('/**/*')) {
        return isPathAtOrBelow(target, globPattern.slice(0, -5), platform);
    }
    if (globPattern.endsWith('/**')) {
        return isPathAtOrBelow(target, globPattern.slice(0, -3), platform);
    }
    if (globPattern.endsWith('/*') && !globPattern.endsWith('/**/*')) {
        const base = resolvePathForCompare(globPattern.slice(0, -2), platform);
        const resolvedTarget = resolvePathForCompare(target, platform);
        if (!resolvedTarget.startsWith(`${base}/`))
            return false;
        return !resolvedTarget.slice(base.length + 1).includes('/');
    }
    return false;
}
function matchesCommandPrefix(target, prefix) {
    if (!prefix)
        return false;
    const trimmed = target.trim();
    if (hasShellCommandSeparator(trimmed))
        return false;
    if (trimmed === prefix)
        return true;
    const next = trimmed[prefix.length];
    return trimmed.startsWith(prefix) && typeof next === 'string' && /\s/.test(next);
}
function matchesPlainWildcard(target, prefix, toolName) {
    const trimmed = toolName === 'bash' ? target.trim() : target;
    if (toolName === 'bash' && hasShellCommandSeparator(trimmed))
        return false;
    return trimmed.startsWith(prefix);
}
function hasShellCommandSeparator(value) {
    return /&&|\|\||[;&|<>`\n\r]|\$\(|\$\{?ifs(?:\b|[:}])/i.test(value);
}
function normalizeGlobPattern(value) {
    return value.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
}
function isPathAtOrBelow(target, base, platform) {
    const resolvedTarget = resolvePathForCompare(target, platform);
    const resolvedBase = resolvePathForCompare(base, platform);
    return resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}/`);
}
function resolvePathForCompare(value, platform) {
    const pathImpl = platform === 'win32' ? path.win32 : path.posix;
    const resolved = pathImpl.resolve(value.replaceAll('\\', pathImpl.sep));
    const normalized = resolved.split(pathImpl.sep).join('/');
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
}
//# sourceMappingURL=rule-match.js.map