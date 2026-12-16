import { lstat, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSymlink, digest, inventory, resolveProfileDataDir, safeRelative, verifyFileHashes, } from '../component.js';
import { record } from '../contracts.js';
import { privateDirectory } from '../desktop-lock.js';
import { installVerifiedCopy } from '../packaged-component.js';
import { decodeReleaseDigests } from '../release-token.js';
import { SHADOW_HOST_EXECUTABLE, ShadowHostError } from './host.js';
/**
 * The background desktop host (minimax-background-desktop.exe) is a sealed Windows component of its own (version, signature,
 * manifest and reviewed release token), independent of the Computer Use driver component.
 */
export const SHADOW_HOST_VERSION = '1.0.0';
export const SHADOW_HOST_BUNDLE_ID = 'com.minimax.shadow-desktop-host';
const releasePrefix = 'minimax-shadow-host-release-v1.';
const sha256Pattern = /^[a-f0-9]{64}$/;
// The build checks the same keys and constants (scripts/shadow-desktop-host/manifest.mjs); the
// parity test in test/shadow-desktop.test.ts fails when one side changes alone.
const manifestKeys = new Set([
    'schemaVersion',
    'version',
    'bundleId',
    'platform',
    'arch',
    'executablePath',
    'sha256',
    'files',
    'sourceSha256',
]);
/** An empty token or one without this target means the package carries no host for it. */
function releaseDigest(token, target) {
    let digests;
    try {
        digests = decodeReleaseDigests(token, releasePrefix, /^win32-(arm64|x64)$/, 1024);
    }
    catch {
        if (!token)
            missing();
        throw new ShadowHostError('shadow_host_untrusted', 'The build-embedded ShadowDesktopHost release token is invalid.');
    }
    if (!Object.hasOwn(digests, target))
        missing();
    return digests[target];
}
function missing() {
    throw new ShadowHostError('shadow_host_missing', 'This product build does not include a reviewed ShadowDesktopHost for this architecture.');
}
function invalid(message) {
    return new ShadowHostError('shadow_host_invalid', message);
}
function shadowHostInstallRoot(dataDir, target) {
    return path.join(dataDir, 'computer-use', 'shadow-desktop-host', SHADOW_HOST_VERSION, target);
}
/**
 * Builds share one version, so each sealed build gets its own directory and an update never
 * replaces a running executable. A 16-hex prefix keeps the launch path well under MAX_PATH;
 * the full manifest digest is still verified before every use.
 */
const INSTALL_DIGEST_LENGTH = 16;
/**
 * Best effort: removes other builds' directories. The executable goes first: Windows refuses to
 * delete a running image (the host or its child-session trampoline), so a directory still in use
 * is skipped untouched. Renaming would not be safe, because it succeeds while the image runs and
 * the host relaunches itself from its own path.
 */
async function pruneStaleShadowHosts(parent, keep) {
    let entries;
    try {
        entries = await readdir(parent);
    }
    catch {
        return;
    }
    for (const name of entries) {
        // .install-* may belong to a concurrent prepare; its own finally removes it.
        if (name === keep || name.startsWith('.install-'))
            continue;
        const stale = path.join(parent, name);
        try {
            await rm(path.join(stale, SHADOW_HOST_EXECUTABLE), { force: true });
            await rm(stale, { recursive: true, force: true });
        }
        catch {
            // Still running or transiently locked; a later prepare retries.
        }
    }
}
/** Verifies a sealed host tree against the release digest; returns its executable path. */
async function verifyShadowHost(root, manifestSha256, platform, arch) {
    await assertNoSymlink(root);
    const manifestPath = path.join(root, 'component.json');
    await assertNoSymlink(manifestPath);
    const info = await lstat(manifestPath);
    if (!info.isFile() || info.size > 1_048_576)
        throw invalid('Invalid host manifest file.');
    const bytes = await readFile(manifestPath);
    if (digest(bytes) !== manifestSha256)
        throw new ShadowHostError('shadow_host_untrusted', 'The ShadowDesktopHost manifest does not match the reviewed release.');
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    }
    catch {
        throw invalid('Invalid host manifest JSON.');
    }
    const m = record(parsed);
    const files = record(m?.files);
    if (!m ||
        Object.keys(m).some((key) => !manifestKeys.has(key)) ||
        m.schemaVersion !== 1 ||
        m.version !== SHADOW_HOST_VERSION ||
        m.bundleId !== SHADOW_HOST_BUNDLE_ID ||
        m.platform !== platform ||
        m.arch !== arch ||
        m.executablePath !== SHADOW_HOST_EXECUTABLE ||
        typeof m.sourceSha256 !== 'string' ||
        !sha256Pattern.test(m.sourceSha256) ||
        typeof m.sha256 !== 'string' ||
        !files ||
        files[SHADOW_HOST_EXECUTABLE] !== m.sha256 ||
        Object.entries(files).some(([file, hash]) => file === 'component.json' ||
            !safeRelative(file) ||
            typeof hash !== 'string' ||
            !sha256Pattern.test(hash)))
        throw invalid('Expected the exact ShadowDesktopHost 1.0.0 manifest for this architecture.');
    const actual = (await inventory(root, invalid))
        .filter((entry) => entry !== 'component.json')
        .sort();
    if (JSON.stringify(actual) !== JSON.stringify(Object.keys(files).sort()))
        throw invalid('ShadowDesktopHost resource set mismatch.');
    await verifyFileHashes(root, files, invalid);
    return path.join(await realpath(root), SHADOW_HOST_EXECUTABLE);
}
/**
 * Host-owned paths and a build-embedded release token only. Copies the packaged host into the
 * profile (so a product update never replaces a running executable) and returns the verified
 * executable path. Failures are ShadowHostError with a stable `shadow_*` code.
 */
export async function prepareInstalledShadowHost(input) {
    const platform = input.platform ?? process.platform;
    const arch = input.arch ?? process.arch;
    const target = `${platform}-${arch}`;
    if (!/^win32-(arm64|x64)$/.test(target))
        throw new ShadowHostError('shadow_unsupported', 'Shadow desktop requires Windows arm64/x64.');
    const manifestSha256 = releaseDigest(input.releaseToken, target);
    if (!path.isAbsolute(input.dataDir) || !path.isAbsolute(input.packagedRoot))
        throw invalid('Host and profile roots must be absolute host-owned paths.');
    const dataDir = await resolveProfileDataDir(input.dataDir);
    const source = path.join(input.packagedRoot, SHADOW_HOST_VERSION, target);
    const verify = (root) => verifyShadowHost(root, manifestSha256, platform, arch);
    // Even a cached installation must correspond to the complete, verified product resources.
    try {
        await verify(source);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            missing();
        throw error;
    }
    const parent = shadowHostInstallRoot(dataDir, target);
    await privateDirectory(parent);
    const name = manifestSha256.slice(0, INSTALL_DIGEST_LENGTH);
    const root = path.join(parent, name);
    const executable = await installVerifiedCopy(source, parent, root, verify, input.onRepaired ? { onRepaired: input.onRepaired } : undefined);
    await pruneStaleShadowHosts(parent, name);
    return executable;
}
//# sourceMappingURL=component.js.map