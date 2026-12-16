import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { computePluginContentDigest, computePluginDirectoryDigest, PLUGIN_PACKAGE_V1_LIMITS, PluginPackageContractError, writePackageEntries, } from '../../plugin-system/index.js';
import { SKILL_PACKAGE_MAX_BYTES } from '../../skill/index.js';
import { WorkShareError } from '../errors.js';
import { readShareArchive } from '../pack/archive.js';
/**
 * Downloads into `<importRoot>/share-*`, then verifies archive SHA-256, the
 * `sha256-tree-v1` digest of the archive entries, and the digest of the extracted tree
 * before any reader parses the package. Modes are restored as 0644 / 0755.
 */
export async function downloadVerifiedPackage(input) {
    await mkdir(input.importRoot, { recursive: true });
    const container = await mkdtemp(path.join(input.importRoot, 'share-'));
    try {
        const archivePath = path.join(container, 'package.zip');
        await input.download(archivePath);
        const archive = await readFile(archivePath);
        const sha256 = createHash('sha256').update(archive).digest('hex');
        if (sha256 !== input.expectedArchiveSha256 || archive.length !== input.expectedSizeBytes) {
            throw invalid('archive SHA-256 does not match the share version');
        }
        const maxTotalBytes = input.kind === 'skill' ? SKILL_PACKAGE_MAX_BYTES : PLUGIN_PACKAGE_V1_LIMITS.maxTotalBytes;
        const files = await readShareArchive(archive, {
            maxEntries: PLUGIN_PACKAGE_V1_LIMITS.maxArchiveEntries,
            maxFileBytes: PLUGIN_PACKAGE_V1_LIMITS.maxFileBytes,
            maxTotalBytes,
        });
        const digest = computeEntryDigest(files);
        if (digest !== input.expectedContentDigest) {
            throw invalid('package content does not match the share version');
        }
        await rm(archivePath, { force: true });
        const root = path.join(container, 'package');
        await mkdir(root, { mode: 0o755 });
        await writePackageEntries(root, files.map((file) => ({
            path: file.path,
            kind: 'file',
            content: file.content,
            mode: file.mode,
        })));
        const staged = await computePluginDirectoryDigest(root, {
            pathPolicy: 'agent-plugin',
            enforceWindowsNames: true,
        });
        if (staged.contentDigest !== input.expectedContentDigest) {
            throw invalid('staged package changed during extraction');
        }
        return { container, root, files };
    }
    catch (error) {
        await rm(container, { recursive: true, force: true });
        throw error;
    }
}
function computeEntryDigest(files) {
    try {
        return computePluginContentDigest(files.map((file) => ({ path: file.path, kind: 'file', content: file.content })), { pathPolicy: 'agent-plugin', enforceWindowsNames: true }).contentDigest;
    }
    catch (error) {
        if (error instanceof PluginPackageContractError) {
            throw invalid(`${error.code}: ${error.detail}`);
        }
        throw error;
    }
}
function invalid(detail) {
    return new WorkShareError('WORK_SHARE_PACKAGE_INVALID', `Shared package is invalid: ${detail}`);
}
//# sourceMappingURL=staging.js.map