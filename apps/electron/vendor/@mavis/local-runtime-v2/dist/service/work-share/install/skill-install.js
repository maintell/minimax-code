import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { WorkShareConflictKind, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { WorkShareError } from '../errors.js';
import { readSkillPackageIdentity } from '../pack/skill-pack.js';
import { WorkSharePackFailure } from '../pack/packer.js';
/**
 * Validates a verified staged Skill package and returns its frontmatter name, which is
 * also the install directory under `<dataDir>/skills`.
 */
export function readStagedSkillName(files) {
    try {
        return readSkillPackageIdentity(files);
    }
    catch (error) {
        if (error instanceof WorkSharePackFailure) {
            throw new WorkShareError('WORK_SHARE_PACKAGE_INVALID', error.message);
        }
        throw error;
    }
}
/**
 * Same-name analysis over every registry entry (not only winners): Builtin, Agent-private
 * and external tool Skills block the install; only `<dataDir>/skills/<name>` may be replaced.
 * A same-name global Skill in another directory (frontmatter name ≠ directory name) also
 * blocks: overwriting `<name>` would leave both copies installed.
 */
export async function analyzeSkillConflict(input) {
    const target = path.join(input.globalSkillsRoot, input.name);
    const sameName = input.entries.filter((entry) => entry.name === input.name);
    // Only the `user-global` root (`<dataDir>/skills`) holds replaceable copies.
    const blocking = sameName.find((entry) => entry.rootKind !== 'global');
    if (blocking) {
        return {
            kind: WorkShareConflictKind.BLOCKED,
            ...skillConflictLocation(blocking.rootKind),
            existingPath: blocking.skillDir,
        };
    }
    for (const entry of sameName) {
        if (!(await isSameDirectory(entry.skillDir, target))) {
            return {
                kind: WorkShareConflictKind.BLOCKED,
                ...skillConflictLocation(entry.rootKind),
                existingPath: entry.skillDir,
            };
        }
    }
    const existing = sameName[0];
    if (existing || (await pathExists(target))) {
        return {
            kind: WorkShareConflictKind.OVERWRITABLE,
            ...(existing ? skillConflictLocation(existing.rootKind) : {}),
            existingPath: target,
        };
    }
    return { kind: WorkShareConflictKind.NONE };
}
/** True when both paths resolve to the same directory (symlinked roots included). */
export async function isSameDirectory(left, right) {
    const [a, b] = await Promise.all([resolvedPath(left), resolvedPath(right)]);
    return a === b;
}
async function resolvedPath(target) {
    try {
        return await realpath(target);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return path.resolve(target);
        throw error;
    }
}
/** `WorkShareConflict.location` token for a same-name Skill's root (see work_share.thrift). */
const SKILL_CONFLICT_LOCATIONS = {
    builtin: 'builtin_skill',
    global: 'global_skill',
    agent: 'agent_skill',
    user: 'external_skill',
};
function skillConflictLocation(rootKind) {
    const location = SKILL_CONFLICT_LOCATIONS[rootKind];
    return location ? { location } : {};
}
/**
 * Moves a verified staged Skill into `<globalSkillsRoot>/<name>`. An existing directory
 * is renamed into quarantine first and restored when the swap fails or is rolled back;
 * staged file modes (0644 / 0755) are kept because the tree is renamed, not copied.
 */
export async function writeSharedSkill(input) {
    await mkdir(input.globalSkillsRoot, { recursive: true });
    const target = path.join(input.globalSkillsRoot, input.name);
    let quarantined;
    if (await pathExists(target)) {
        if (!input.overwrite) {
            throw new WorkShareError('WORK_SHARE_CONFLICT', 'A Skill with this name already exists');
        }
        await mkdir(input.quarantineRoot, { recursive: true });
        quarantined = path.join(input.quarantineRoot, `skill-${randomUUID()}`);
        await rename(target, quarantined);
    }
    try {
        await rename(input.stagedRoot, target);
    }
    catch (error) {
        if (quarantined)
            await rename(quarantined, target);
        throw error;
    }
    let settled = false;
    return {
        skillDir: target,
        rollback: async () => {
            if (settled)
                return;
            settled = true;
            await rm(target, { recursive: true, force: true });
            if (quarantined)
                await rename(quarantined, target);
        },
        finalize: async () => {
            if (settled)
                return;
            settled = true;
            if (quarantined)
                await rm(quarantined, { recursive: true, force: true });
        },
    };
}
async function pathExists(target) {
    try {
        await lstat(target);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
//# sourceMappingURL=skill-install.js.map