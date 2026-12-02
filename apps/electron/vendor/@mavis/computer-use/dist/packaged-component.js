import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSymlink, componentInstallRoot, CUA_VERSION, discoverComponent, resolveProfileDataDir, } from './component.js';
import { ComputerUseError } from './contracts.js';
import { privateDirectory } from './desktop-lock.js';
import { decodeReleaseDigests } from './release-token.js';
const releasePrefix = 'minimax-cu-release-v1.';
function releaseDigest(token, target) {
    try {
        const digests = decodeReleaseDigests(token, releasePrefix, /^(darwin|win32)-(arm64|x64)$/, 2048);
        if (!Object.hasOwn(digests, target))
            throw new Error('Missing release target.');
        return digests[target];
    }
    catch {
        throw new ComputerUseError('computer_component_untrusted', 'The host has no trusted packaged Computer Use release for this platform/architecture. Install a matching signed product build.');
    }
}
/** Host-owned paths and a build-injected release token only; no runtime trust-file discovery. */
export async function prepareInstalledPackagedComponent(input) {
    const platform = input.platform ?? process.platform;
    const arch = input.arch ?? process.arch;
    const target = `${platform}-${arch}`;
    if (!/^(darwin|win32)-(arm64|x64)$/.test(target)) {
        throw new ComputerUseError('computer_platform_unsupported', 'Computer Use requires macOS or Windows on arm64/x64.');
    }
    const manifestSha256 = releaseDigest(input.releaseToken, target);
    if (!path.isAbsolute(input.dataDir) || !path.isAbsolute(input.packagedRoot)) {
        throw new ComputerUseError('computer_component_invalid', 'Component and profile roots must be absolute host-owned paths.');
    }
    const dataDir = await resolveProfileDataDir(input.dataDir);
    const source = path.join(input.packagedRoot, CUA_VERSION, target);
    const verify = async (root) => {
        await discoverComponent({
            dataDir,
            platform,
            arch,
            trustedInstalledComponent: { root, manifestSha256 },
        });
    };
    // Even a cached installation must correspond to the complete, verified product resources.
    try {
        await verify(source);
    }
    catch (error) {
        if (error.code === 'ENOENT' ||
            (error instanceof ComputerUseError && error.code === 'computer_component_missing')) {
            throw new ComputerUseError('computer_component_missing', 'Packaged Computer Use resources are missing. Install a complete signed product build; development builds must prepare reviewed component resources.');
        }
        throw error;
    }
    const parent = componentInstallRoot(dataDir, platform, arch);
    await privateDirectory(parent);
    const root = path.join(parent, manifestSha256);
    const trusted = { root, manifestSha256 };
    return installVerifiedCopy(source, parent, root, async (candidate, installed) => {
        if (installed)
            await privateDirectory(candidate);
        await verify(candidate);
        return trusted;
    });
}
const renameConflicts = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']);
/**
 * Activates a verified copy of `source` at the digest-named `root` inside `parent`. An existing
 * root is reused only after verification. Otherwise the tree is copied into a private staging
 * directory, verified and renamed into place; renaming a complete nonempty directory is atomic,
 * and a concurrent winner's directory cannot be replaced on macOS or Windows, so it is verified
 * and kept, never removed. `verify` receives `installed: false` only for the staging copy.
 */
export async function installVerifiedCopy(source, parent, root, verify) {
    if (await exists(root))
        return verify(root, true);
    const staging = await mkdtemp(path.join(parent, '.install-'));
    try {
        await copyTree(source, staging);
        await verify(staging, false);
        try {
            if (await exists(root))
                return await verify(root, true);
            await rename(staging, root);
        }
        catch (error) {
            if (!renameConflicts.has(error.code ?? '') ||
                !(await exists(root)))
                throw error;
        }
        return await verify(root, true);
    }
    finally {
        // Only this invocation's staging directory is disposable; installed versions coexist.
        await rm(staging, { recursive: true, force: true });
    }
}
export async function exists(file) {
    try {
        await lstat(file);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
export async function copyTree(source, destination) {
    for (const entry of await readdir(source)) {
        const from = path.join(source, entry);
        const to = path.join(destination, entry);
        await assertNoSymlink(from);
        const info = await lstat(from);
        if (info.isDirectory()) {
            await mkdir(to, { mode: 0o700 });
            await copyTree(from, to);
        }
        else if (info.isFile()) {
            await copyFile(from, to, constants.COPYFILE_EXCL);
            await chmod(to, (info.mode & 0o111) !== 0 ? 0o700 : 0o600);
        }
        else {
            throw new ComputerUseError('computer_component_invalid', 'Unexpected component file type during installation.');
        }
    }
}
//# sourceMappingURL=packaged-component.js.map