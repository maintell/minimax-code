import { resolveAgentCapabilities, } from '@mavis/config';
import { resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';
export const PRIMARY_AGENT_NAME = 'mavis';
const LEGACY_PRIMARY_AGENT_NAME = 'main';
/**
 * Surface / dispatch presets for built-in Agents that ship no `agent.md`
 * frontmatter to declare them. Every switch otherwise defaults to true, and a
 * bundled `agent.md` `x-mavis` value overrides the entry here.
 *
 * `mavis` is the primary Agent: it is never dispatched through the task tool
 * and is not listed on the Agent management page, but it stays bindable in IM.
 */
const BUILTIN_SURFACE_FLAG_PRESETS = Object.freeze({
    [PRIMARY_AGENT_NAME]: Object.freeze({
        showInImBinding: true,
        showInAgentList: false,
        dispatchable: false,
    }),
});
export function builtinSurfaceFlagPreset(canonical) {
    return BUILTIN_SURFACE_FLAG_PRESETS[canonical];
}
export const BUILTIN_ROSTER_FILE = 'builtin-agents.json';
export const FEATURE_FILES = {
    delegation: 'delegation.md.hbs',
    taskManagement: 'task-management.md.hbs',
    webSearch: 'web-search.md.hbs',
    cron: 'cron.md.hbs',
    memory: 'memory.md.hbs',
};
/**
 * Local-only V2 section rendered for a PTC Turn and inserted before
 * `# Harness` via the `ptc.section` context field (prompt-exemptions.json).
 */
export const PTC_SECTION_FILE = '_v2/PTC_TOOL_CALLS.md.hbs';
export function surfacePromptFiles(surface) {
    return surface === 'task-child'
        ? {
            template: 'prompt-session-branch.md.hbs',
            fallback: 'prompt-session-branch.md',
        }
        : {
            template: 'prompt-session-root.md.hbs',
            fallback: 'prompt-session-root.md',
        };
}
export function toSurfaceRenderInput(input) {
    return {
        agentName: input.agentName,
        surface: input.surface,
        ...(input.promptProfile === undefined ? {} : { promptProfile: input.promptProfile }),
        promptMode: input.promptMode,
        promptVersion: input.promptVersion,
        appMode: input.appMode,
        locale: input.locale,
        promptChannel: input.promptChannel,
        capabilities: input.capabilities,
        memoryEnabled: input.memoryEnabled,
        cronEnabled: input.cronEnabled,
        dataDirToken: input.dataDirToken,
        ...(input.promptReadContext === undefined
            ? {}
            : { promptReadContext: input.promptReadContext }),
        ...(input.ptc === undefined ? {} : { ptc: input.ptc }),
    };
}
export function defaultLocale() {
    return resolveRuntimeProcessLocale();
}
export function canonicalBuiltinName(name) {
    const normalized = name.trim().toLowerCase();
    return normalized === LEGACY_PRIMARY_AGENT_NAME ? PRIMARY_AGENT_NAME : normalized;
}
export function legacyNamesFor(name) {
    return name === PRIMARY_AGENT_NAME ? [LEGACY_PRIMARY_AGENT_NAME] : [];
}
export function resolveCanonicalCapabilities(configured, override) {
    const base = isResolvedCapabilities(configured)
        ? configured
        : resolveAgentCapabilities(configured);
    if (!override)
        return base;
    return {
        persona: { enabled: base.persona.enabled && override.persona?.enabled !== false },
        tools: intersect(base.tools, override.tools),
        builtinTools: intersect(base.builtinTools, override.builtinTools),
        skills: intersect(base.skills, override.skills),
        features: {
            mavis: base.features.mavis && override.features?.mavis !== false,
            delegation: base.features.delegation && override.features?.delegation !== false,
            webSearch: base.features.webSearch && override.features?.webSearch !== false,
        },
    };
}
function isResolvedCapabilities(value) {
    return Boolean(value && 'persona' in value && 'features' in value);
}
function intersect(base, override) {
    if (base === undefined)
        return override === undefined ? undefined : [...override];
    if (override === undefined)
        return [...base];
    const allowed = new Set(override);
    return base.filter((value) => allowed.has(value));
}
//# sourceMappingURL=definitions.js.map