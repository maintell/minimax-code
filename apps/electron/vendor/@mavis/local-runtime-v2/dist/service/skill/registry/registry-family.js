import { SPACE_SKILL_NAME } from '@mavis/agent-tools/space';
import { allNamespaceUnlockSkillNames } from '@mavis/agent-tools/namespaced-tools';
import { AGENT_BUILTIN_SKILL_IDS, AGENT_CAPABILITY_OWNED_SKILL_IDS } from '@mavis/config';
import { PROTECTED_SKILL_NAMES } from '@mavis/context-manager';
import {} from '@mavis/skills';
import { isLocalBuiltinSkillEnabled } from '../assets/builtin.js';
import { emitResourceAmbiguityTelemetry } from '../telemetry.js';
import { LocalSkillResolutionError, } from '../contracts.js';
export { LocalSkillResolutionError } from '../contracts.js';
const DEFAULT_LOCAL_AGENT_NAME = 'mavis';
/**
 * Core system-prompt and tool-gate builtin Skills that no external source
 * (`project`, `workspace`, `agent`, `global`, `user`) may override or claim.
 */
export const LOCKED_BUILTIN_SKILL_NAMES = new Set([
    ...PROTECTED_SKILL_NAMES,
    ...allNamespaceUnlockSkillNames(),
    SPACE_SKILL_NAME,
    'plugin-management',
]);
const LOCKED_BUILTIN_SKILL_KEYS = new Set([...LOCKED_BUILTIN_SKILL_NAMES].map((name) => name.trim().normalize('NFKC').toLocaleLowerCase('en-US')));
/**
 * Every shipped builtin Skill name across global and primary-Agent builtin roots.
 * Untrusted `project` / `workspace` roots cannot claim or override these names
 * even in scopes where the corresponding builtin root is unmounted (such as a
 * non-primary subagent, `excludeAgentResources: true`, or region-filtered seeds).
 */
export const RESERVED_WORKSPACE_BUILTIN_SKILL_NAMES = new Set([
    ...LOCKED_BUILTIN_SKILL_NAMES,
    ...AGENT_BUILTIN_SKILL_IDS,
    ...AGENT_CAPABILITY_OWNED_SKILL_IDS,
    'computer-use',
    'model-access-extension-author',
]);
const RESERVED_WORKSPACE_BUILTIN_SKILL_KEYS = new Set([...RESERVED_WORKSPACE_BUILTIN_SKILL_NAMES].map((name) => name.trim().normalize('NFKC').toLocaleLowerCase('en-US')));
/** Contract-level resolution failure without adding fields to DesktopService. */
export function filterSkillsVisibleToAgent(entries, options = {}) {
    const visibleAgentNames = new Set([
        options.agentName || DEFAULT_LOCAL_AGENT_NAME,
        ...(options.compatibleAgentNames ?? []),
    ]);
    return entries.filter((entry) => isVisibleLocalSkill(entry) && (!entry.rootScope || visibleAgentNames.has(entry.rootScope)));
}
function isEntryVisibleToAgent(entry, options) {
    const visibleAgentNames = new Set([
        options.agentName || DEFAULT_LOCAL_AGENT_NAME,
        ...(options.compatibleAgentNames ?? []),
    ]);
    return !entry.rootScope || visibleAgentNames.has(entry.rootScope);
}
export function getManagementEntries(registry, options) {
    // Keep the management projection compatible with lightweight registry
    // doubles used by callers/tests that only expose the stable read API.
    const snapshot = registry.getSnapshot?.();
    if (!snapshot)
        return registry.getAvailableSkills();
    const winners = filterSkillsVisibleToAgent(snapshot.winners, options);
    const namesToExpose = ambiguousLegacySkillNames(registry, options);
    if (namesToExpose.size === 0)
        return winners;
    const existing = new Set(winners.map((entry) => entry.locationUri));
    const legacyEntries = snapshot.entries.filter((entry) => namesToExpose.has(entry.name) &&
        entry.rootKind === 'agent' &&
        isEntryVisibleToAgent(entry, options) &&
        !existing.has(entry.locationUri));
    return [...winners, ...legacyEntries];
}
export function ambiguousLegacySkillNames(registry, options) {
    const snapshot = registry.getSnapshot?.();
    if (!snapshot)
        return new Set();
    const canonical = options.agentName || DEFAULT_LOCAL_AGENT_NAME;
    const names = new Set([canonical, ...(options.compatibleAgentNames ?? [])]);
    const byName = new Map();
    for (const entry of snapshot.entries) {
        if (entry.rootKind !== 'agent' ||
            !entry.rootScope ||
            entry.rootScope === canonical ||
            !names.has(entry.rootScope)) {
            continue;
        }
        const sources = byName.get(entry.name) ?? new Set();
        sources.add(entry.rootScope);
        byName.set(entry.name, sources);
    }
    const canonicalNames = new Set(snapshot.entries
        .filter((entry) => entry.rootKind === 'agent' && entry.rootScope === canonical)
        .map((entry) => entry.name));
    return new Set([...byName.entries()]
        .filter(([name, sources]) => sources.size > 1 && !canonicalNames.has(name))
        .map(([name]) => name));
}
export function ambiguousLegacyLocations(registry, name, options) {
    const snapshot = registry.getSnapshot?.();
    if (!snapshot)
        return [];
    const canonical = options.agentName || DEFAULT_LOCAL_AGENT_NAME;
    const names = new Set([canonical, ...(options.compatibleAgentNames ?? [])]);
    return snapshot.entries
        .filter((entry) => entry.name === name &&
        entry.rootKind === 'agent' &&
        entry.rootScope !== canonical &&
        Boolean(entry.rootScope) &&
        names.has(entry.rootScope))
        .map((entry) => entry.locationUri)
        .sort();
}
export function ambiguousSkillNameError(name, locations, telemetryHost) {
    emitResourceAmbiguityTelemetry(telemetryHost, 'skill', new Set(locations).size);
    return new LocalSkillResolutionError(409, `Skill name "${name}" is ambiguous; use location_uri`, 'AMBIGUOUS_SKILL_NAME', { name, locations });
}
export function readShippedBuiltinSkillNames(registry) {
    const snapshot = registry.getSnapshot?.();
    return new Set(snapshot?.entries.filter((entry) => entry.rootKind === 'builtin').map((entry) => entry.name) ??
        []);
}
export function isVisibleLocalSkill(entry) {
    return entry.rootKind !== 'builtin' || isLocalBuiltinSkillEnabled(entry.name);
}
export function isSkillAllowedByBetaFlags(entry, betaFlags = {}) {
    const requiresBeta = frontmatterString(entry.frontmatter.requiresBeta) ??
        frontmatterString(entry.frontmatter.requires_beta);
    return !requiresBeta || betaFlags[requiresBeta] === true;
}
function hasNormalizedSkillName(names, normalizedTarget) {
    if (names.has(normalizedTarget))
        return true;
    for (const candidate of names) {
        if (normalizeSkillSelectorName(candidate) === normalizedTarget)
            return true;
    }
    return false;
}
export function isBlockedBuiltinOverrideEntry(entry, builtinSkillNames) {
    const normalized = normalizeSkillSelectorName(entry.name);
    if (LOCKED_BUILTIN_SKILL_KEYS.has(normalized) && entry.rootKind !== 'builtin') {
        return true;
    }
    if ((entry.rootKind === 'project' || entry.rootKind === 'workspace') &&
        (RESERVED_WORKSPACE_BUILTIN_SKILL_KEYS.has(normalized) ||
            hasNormalizedSkillName(builtinSkillNames, normalized))) {
        return true;
    }
    return false;
}
export function isInjectableBuiltinSkillEntry(entry, builtinSkillNames, injectableBuiltinSkillNames) {
    if (isBlockedBuiltinOverrideEntry(entry, builtinSkillNames))
        return false;
    if (!injectableBuiltinSkillNames)
        return true;
    const normalized = normalizeSkillSelectorName(entry.name);
    return (!hasNormalizedSkillName(builtinSkillNames, normalized) ||
        (entry.rootKind !== 'builtin' && entry.rootKind !== 'agent') ||
        hasNormalizedSkillName(injectableBuiltinSkillNames, normalized));
}
export function filterInjectableRegistrySkills(entries, options = {}) {
    const betaFlags = options.betaFlags ?? {};
    const builtinSkillNames = options.builtinSkillNames ?? new Set();
    return filterSkillsVisibleToAgent(entries, options)
        .filter((entry) => !options.ambiguousSkillNames?.has(entry.name))
        .filter((entry) => entry.frontmatter.listed !== false)
        .filter((entry) => !entry.name.startsWith('mcp-') || !options.mcpServerNames?.has(entry.name.slice(4)))
        .filter((entry) => options.allowedSkillNames?.has(normalizeSkillSelectorName(entry.name)) ?? true)
        .filter((entry) => entry.rootKind === 'builtin' ||
        (options.allowedExtensionSkillNames?.has(normalizeSkillSelectorName(entry.name)) ?? true))
        .filter((entry) => isInjectableBuiltinSkillEntry(entry, builtinSkillNames, options.injectableBuiltinSkillNames))
        .filter((entry) => isSkillAllowedByBetaFlags(entry, betaFlags));
}
export function normalizeSkillSelectorName(value) {
    return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
export function toNormalizedSkillSelectorSet(values) {
    return values === undefined
        ? undefined
        : new Set(values.map(normalizeSkillSelectorName).filter(Boolean));
}
export function frontmatterString(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
//# sourceMappingURL=registry-family.js.map