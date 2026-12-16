import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBuiltinMavisSkillFile } from '../../../infra/util/mavis-skill-asset.js';
const MODEL_ACCESS_AUTHORING_SKILL_NAME = 'model-access-extension-author';
const REFERENCES = ['package-layout.md', 'sign-in-patterns.md'];
const cachedByEnv = new Map();
/**
 * The authoring Skill is `listed: false` in the shared registry: it is only offered on turns that
 * also carry the `model_access_extension` tool, by the tool owner. Fails closed when packaging is
 * incomplete so a broken build never advertises a Skill it cannot serve.
 */
export function readModelAccessAuthoringSkill() {
    const envKey = process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim() ?? '';
    const existing = cachedByEnv.get(envKey);
    if (existing)
        return existing;
    try {
        const loaded = loadSkill();
        cachedByEnv.set(envKey, loaded);
        return loaded;
    }
    catch {
        return undefined;
    }
}
function loadSkill() {
    const file = readBuiltinMavisSkillFile(MODEL_ACCESS_AUTHORING_SKILL_NAME, {
        label: 'Model access authoring',
    });
    const references = REFERENCES.map((ref) => {
        const text = readFileSync(join(file.skillDir, 'references', ref), 'utf8');
        return `\n\n---\n\n<!-- references/${ref} -->\n\n${text.trim()}`;
    });
    return Object.freeze({
        name: MODEL_ACCESS_AUTHORING_SKILL_NAME,
        description: file.description,
        content: `${file.content.trim()}${references.join('')}\n`,
        location: file.locationUri,
    });
}
/** Lets the turn's `skill` tool load the authoring Skill; every other name passes through. */
export function serveAuthoringSkill(tool, skill) {
    return {
        ...tool,
        impl: {
            async execute(ctx, rawInput, signal, onUpdate) {
                const requested = readSkillName(rawInput);
                if (requested?.trim().toLowerCase() !== skill.name) {
                    return tool.impl.execute(ctx, rawInput, signal, onUpdate);
                }
                if (signal?.aborted)
                    throw new Error('Operation aborted');
                ctx.loadedSkills?.add(skill.name);
                return skillResult(skill);
            },
        },
    };
}
function skillResult(skill) {
    const text = `# Skill: ${skill.name}\nLocation: ${skill.location}\n\n${skill.content}`;
    return {
        tool_name: 'skill',
        text,
        content: [{ type: 'text', text }],
        details: {
            kind: 'skill',
            skill: skill.name,
            found: true,
            readable: true,
            owner: 'model-access',
            source: 'builtin',
            location: skill.location,
        },
    };
}
function readSkillName(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const name = Reflect.get(value, 'name');
    return typeof name === 'string' ? name : undefined;
}
//# sourceMappingURL=authoring-skill.js.map