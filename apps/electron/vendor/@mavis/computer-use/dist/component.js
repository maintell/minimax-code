import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ComputerUseError, record } from './contracts.js';
export const CUA_VERSION = '0.47.9';
export const CUA_BUNDLE_ID = 'com.minimax.computer-use';
/**
 * Linux has no branded `minimax-computer-use` binary and upstream publishes no Linux
 * daemon, so the pinned `@trycua/cua-driver` SDK runs inside the host process. Its
 * version and contract are proven at connect time by the driver's own metadata, and
 * the SDK resolves its native leaf packages itself.
 */
export const EMBEDDED_LINUX_COMPONENT = Object.freeze({
    root: '',
    manifest: Object.freeze({ version: CUA_VERSION, bundleId: CUA_BUNDLE_ID }),
    executable: '',
    embedded: true,
});
// Populated only by a reviewed release change after signed platform acceptance.
// An on-disk manifest cannot declare its own provenance.
const releasedManifestDigests = {};
export function componentInstallRoot(dataDir, platform = process.platform, arch = process.arch) {
    return path.join(dataDir, 'computer-use', 'components', CUA_VERSION, `${platform}-${arch}`);
}
/**
 * The host-selected profile root may itself be a link (for example a Windows junction that
 * moves `~/.minimax` to another drive). A root that does not exist yet, or that the volume
 * cannot resolve (some virtual, RAM or network drives), stays unchanged.
 */
export async function resolveProfileDataDir(dataDir) {
    try {
        return await realpath(dataDir);
    }
    catch {
        return dataDir;
    }
}
export async function discoverComponent(input) {
    const platform = input.platform ?? process.platform;
    const arch = input.arch ?? process.arch;
    if (!['darwin', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
        throw new ComputerUseError('computer_platform_unsupported', 'Computer Use requires macOS or Windows on arm64/x64.');
    }
    const root = input.trustedInstalledComponent?.root ??
        componentInstallRoot(await resolveProfileDataDir(input.dataDir), platform, arch);
    if (!path.isAbsolute(root))
        throw invalid('Component root must be absolute.');
    await assertNoSymlink(root);
    let bytes;
    try {
        await assertNoSymlink(path.join(root, 'component.json'));
        bytes = await readFile(path.join(root, 'component.json'));
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        throw new ComputerUseError('computer_component_missing', 'Prepare the matching MiniMax Computer Use 0.47.9 component through the trusted installer.');
    }
    const expected = input.trustedInstalledComponent?.manifestSha256 ??
        releasedManifestDigests[`${platform}-${arch}`];
    if (!expected || digest(bytes) !== expected) {
        throw new ComputerUseError('computer_component_untrusted', 'No trusted matching release manifest. Use a reviewed signed release or explicit trustedInstalledComponent for local preparation.');
    }
    if (bytes.length > 1_048_576)
        throw invalid('Component manifest is too large.');
    const value = JSON.parse(bytes.toString('utf8'));
    const manifest = validateManifest(value, platform, arch);
    const listed = new Set(Object.keys(manifest.files));
    const actual = await inventory(root);
    if (actual.filter((entry) => entry !== 'component.json').some((entry) => !listed.has(entry))) {
        throw invalid('Component contains unlisted files.');
    }
    await verifyFileHashes(root, manifest.files);
    return {
        root: await realpath(root),
        manifest,
        executable: componentPath(root, manifest.executablePath),
        appBundle: manifest.appBundlePath ? componentPath(root, manifest.appBundlePath) : undefined,
    };
}
export function validateManifest(value, platform, arch) {
    const m = record(value);
    const executable = platform === 'darwin'
        ? 'MiniMax Computer Use.app/Contents/MacOS/minimax-computer-use'
        : 'minimax-computer-use.exe';
    const files = record(m?.files);
    if (!m ||
        m.schemaVersion !== 1 ||
        m.version !== CUA_VERSION ||
        m.brandRevision !== 1 ||
        m.platform !== platform ||
        m.arch !== arch ||
        m.bundleId !== CUA_BUNDLE_ID ||
        m.updateSource !== 'minimax-managed' ||
        m.executablePath !== executable ||
        (platform === 'darwin' && m.appBundlePath !== 'MiniMax Computer Use.app') ||
        !files ||
        !Object.keys(files).length ||
        typeof m.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(m.sha256) ||
        files[executable] !== m.sha256 ||
        Object.entries(files).some(([file, hash]) => !safeRelative(file) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
        throw invalid('Expected the exact MiniMax Computer Use 0.47.9 platform/architecture/brand manifest.');
    }
    return m;
}
/**
 * A `/`-separated path that stays inside its component root. The same rule as `relativePath` in
 * scripts/computer-use/manifest.mjs, which checks these manifests at build time.
 */
export function safeRelative(value) {
    return (!!value &&
        !value.includes('\\') &&
        !value.includes(':') &&
        !value.includes('\0') &&
        !path.posix.isAbsolute(value) &&
        value.split('/').every((part) => part !== '.' && part !== '..' && !!part));
}
function componentPath(root, relative) {
    if (!safeRelative(relative))
        throw invalid('Component path escapes its root.');
    return path.join(root, ...relative.split('/'));
}
/**
 * Rejects a link at this exact path. Ancestors are user environment (relocated homes, Windows
 * junctions) and are not inspected; links inside a component tree are rejected by `inventory`.
 */
export async function assertNoSymlink(file) {
    try {
        const info = await lstat(path.resolve(file));
        if (info.isSymbolicLink())
            throw invalid('Symbolic links are not allowed in component/runtime paths.');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
}
/**
 * Lists every regular file below `root` as a `/`-separated relative path. Links and special
 * files are rejected; `fail` lets a sealed component map the failure to its own error code.
 */
export async function inventory(root, fail = invalid, prefix = '') {
    const result = [];
    for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
        if (item.isSymbolicLink())
            throw fail('Symbolic links are not allowed in components.');
        const relative = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.isDirectory())
            result.push(...(await inventory(root, fail, relative)));
        else if (item.isFile())
            result.push(relative);
        else
            throw fail('Unexpected component file type.');
    }
    return result;
}
/** Streams every listed file and compares it with its manifest SHA-256. */
export async function verifyFileHashes(root, files, fail = invalid) {
    for (const [relative, expected] of Object.entries(files)) {
        if (!safeRelative(relative))
            throw fail('Component path escapes its root.');
        const file = path.join(root, ...relative.split('/'));
        const info = await lstat(file);
        if (info.isSymbolicLink())
            throw fail('Symbolic links are not allowed in components.');
        if (!info.isFile())
            throw fail('Component files must be regular files.');
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file))
            hash.update(chunk);
        if (hash.digest('hex') !== expected)
            throw fail('Component file hash mismatch.');
    }
}
export function digest(value) {
    return createHash('sha256').update(value).digest('hex');
}
function invalid(message) {
    return new ComputerUseError('computer_component_invalid', message);
}
//# sourceMappingURL=component.js.map