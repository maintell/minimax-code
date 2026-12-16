import { logger } from '../../../../../infra/logging/logger.js';
import { OFFICIAL_BROWSER_USE_PLUGIN_NAME, readBrowserUseBuiltinSkillAsset, withBrowserToolName, } from '../../../../browser-use/index.js';
import { COMPUTER_USE_SKILL_NAME, readComputerUseBuiltinSkillAsset, } from '../../../../computer-use/index.js';
const BUILTIN_OWNED_HOST_SKILLS = [
    {
        pluginName: OFFICIAL_BROWSER_USE_PLUGIN_NAME,
        capabilityId: 'browser.use',
        capabilityVersion: 1,
        skillName: 'control-in-app-browser',
        load: () => {
            const skill = readBrowserUseBuiltinSkillAsset();
            return {
                description: skill.description,
                content: withBrowserToolName(skill.content, 'mcp_browser'),
                location: skill.location,
            };
        },
    },
    {
        pluginName: 'computer-use',
        capabilityId: 'computer.use',
        capabilityVersion: 1,
        skillName: COMPUTER_USE_SKILL_NAME,
        computerUse: true,
        load: () => {
            const skill = readComputerUseBuiltinSkillAsset();
            return {
                description: skill.description,
                content: skill.content,
                location: skill.location,
            };
        },
    },
];
const loggedFailures = new Set();
function normalizeOfficialPluginName(pluginName) {
    return pluginName.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
export function isBuiltinOwnedOfficialHostBinding(pluginName, capability) {
    const normalized = normalizeOfficialPluginName(pluginName);
    return BUILTIN_OWNED_HOST_SKILLS.some((entry) => entry.pluginName === normalized &&
        entry.capabilityId === capability.id &&
        entry.capabilityVersion === capability.version);
}
export function isComputerUseHostCapability(capability) {
    return BUILTIN_OWNED_HOST_SKILLS.some((entry) => entry.computerUse === true &&
        entry.capabilityId === capability.id &&
        entry.capabilityVersion === capability.version);
}
export const defaultBuiltinHostSkillResolver = (capability, skillName, pluginName) => {
    const normalized = pluginName === undefined ? undefined : normalizeOfficialPluginName(pluginName);
    const entry = BUILTIN_OWNED_HOST_SKILLS.find((candidate) => (normalized === undefined || candidate.pluginName === normalized) &&
        candidate.capabilityId === capability.id &&
        candidate.capabilityVersion === capability.version &&
        candidate.skillName === skillName);
    if (!entry)
        return undefined;
    try {
        return entry.load();
    }
    catch (error) {
        logOnce(`${entry.capabilityId}@${String(entry.capabilityVersion)}`, error);
        return undefined;
    }
};
export function overlayOfficialMarketplaceSkills(pluginName, skills, options = {}) {
    const normalized = normalizeOfficialPluginName(pluginName);
    const entry = BUILTIN_OWNED_HOST_SKILLS.find((candidate) => candidate.pluginName === normalized);
    if (!entry || (entry.computerUse && options.computerUseSupported === false))
        return [...skills];
    const resolve = options.resolve ?? defaultBuiltinHostSkillResolver;
    const capability = { id: entry.capabilityId, version: entry.capabilityVersion };
    return skills.map((skill) => {
        const override = resolve(capability, skill.name, normalized);
        if (!override)
            return skill;
        return {
            ...skill,
            description: override.description,
            content: override.content,
        };
    });
}
function logOnce(key, error) {
    if (loggedFailures.has(key))
        return;
    loggedFailures.add(key);
    logger.warn({ err: error, capability: key }, 'plugin.builtin_host_skill_unavailable');
}
//# sourceMappingURL=builtin-host-skills.js.map