import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBuiltinMavisSkillFile } from '../../../infra/util/mavis-skill-asset.js';
export const COMPUTER_USE_SKILL_NAME = 'computer-use';
const cachedByKey = new Map();
/** Reads the package-owned Computer Use Skill with the matching host platform reference appended. */
export function readComputerUseBuiltinSkillAsset(platform = process.platform) {
    const envKey = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim() ?? '';
    const cacheKey = `${platform}\0${envKey}`;
    const existing = cachedByKey.get(cacheKey);
    if (existing)
        return existing;
    const loaded = loadComputerUseBuiltinSkillAsset(platform);
    cachedByKey.set(cacheKey, loaded);
    return loaded;
}
function loadComputerUseBuiltinSkillAsset(platform) {
    const file = readBuiltinMavisSkillFile(COMPUTER_USE_SKILL_NAME, { label: 'Computer Use' });
    const referenceFile = platformReferenceFile(platform);
    const referenceBlock = referenceFile ? appendPlatformReference(file.skillDir, referenceFile) : '';
    return Object.freeze({
        name: COMPUTER_USE_SKILL_NAME,
        description: file.description,
        content: `${file.content.trimEnd()}${referenceBlock}\n`,
        location: file.locationUri,
        sourceKind: 'builtin',
    });
}
function platformReferenceFile(platform) {
    if (platform === 'darwin')
        return 'macos.md';
    if (platform === 'win32')
        return 'windows.md';
    return undefined;
}
function appendPlatformReference(skillDir, file) {
    const text = readFileSync(join(skillDir, 'references', file), 'utf8').trim();
    if (!text)
        throw new Error(`Computer Use built-in Skill reference "${file}" is empty.`);
    return `\n\n---\n\n<!-- references/${file} -->\n\n${text}`;
}
//# sourceMappingURL=skill-asset.js.map