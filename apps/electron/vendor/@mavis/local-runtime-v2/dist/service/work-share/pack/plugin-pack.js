import path from 'node:path';
import { normalizeWorkShareAuthor, normalizeWorkShareImages, normalizeWorkShareExamples, WORK_SHARE_SUMMARY_SCHEMA, } from '@mavis/shared/work-share';
import { WorkSharePackDiagnosticCode } from '@mavis/thrift-gen/generated/desktop-service/types';
import { collectPluginPackageFiles, normalizedPluginName, parseAppReference, scanLocalPluginPackages, } from '../../plugin-system/index.js';
import { contentUpdatedAt } from './archive.js';
import { isExcludedPluginPath, packFailure, readPackageFiles, scanDiagnosticCode, } from './packer.js';
/**
 * Reads a local Plugin for sharing. Only a package the local scanner accepts may be
 * shared; files follow the package path policy of its format and the v1 package limits.
 */
export async function readPluginForShare(pluginsRoot, pluginName) {
    const key = normalizedPluginName(pluginName);
    const scan = await scanLocalPluginPackages(pluginsRoot);
    const plugin = scan.plugins.find((entry) => normalizedPluginName(entry.plugin.name) === key)?.plugin;
    if (!plugin) {
        // The scanner skips a broken Plugin directory; report why instead of "not shareable".
        const broken = scan.diagnostics.find((entry) => normalizedPluginName(entry.directoryName) === key);
        if (broken) {
            throw packFailure(scanDiagnosticCode(broken.code), `local Plugin is invalid: ${broken.code}`);
        }
        throw packFailure(WorkSharePackDiagnosticCode.NOT_SHAREABLE, 'local Plugin is not readable');
    }
    const entries = await collectPluginPackageFiles(plugin.rootPath, {
        pathPolicy: plugin.manifestKind === 'MINIMAX' ? 'minimax-portable' : 'agent-plugin',
        enforceWindowsNames: true,
        skip: isExcludedPluginPath,
    });
    const files = await readPackageFiles(plugin.rootPath, entries);
    const manifestPath = path
        .relative(plugin.rootPath, plugin.manifestPath)
        .split(path.sep)
        .join('/');
    if (files.find((file) => file.path === manifestPath)?.content.includes(0)) {
        throw packFailure(WorkSharePackDiagnosticCode.UNREADABLE, 'Plugin manifest contains a NUL byte', manifestPath);
    }
    return { plugin, files, summary: pluginSummary(plugin, files) };
}
function readArchiveJson(files, filePath) {
    const file = files.find((entry) => entry.path === filePath);
    if (!file)
        return undefined;
    try {
        return JSON.parse(file.content.toString('utf8'));
    }
    catch {
        return undefined;
    }
}
function readManifestJson(plugin, files) {
    if (!plugin.manifestPath.endsWith('.json'))
        return undefined;
    const value = readArchiveJson(files, path.relative(plugin.rootPath, plugin.manifestPath).split(path.sep).join('/'));
    return value && typeof value === 'object' ? value : undefined;
}
function pluginShowcase(plugin, files) {
    // These optional public images are author-provided metadata, not generated examples.
    const manifest = readManifestJson(plugin, files);
    return manifest ? normalizeWorkShareImages(manifest.showcase) : undefined;
}
/**
 * App providers the Plugin declares. The local reader does not load App references
 * (local Plugins cannot connect Apps), so Work Share reads them from the archive for
 * display only; nothing here grants an App capability.
 */
function pluginApplications(plugin, files) {
    const declared = readManifestJson(plugin, files)?.apps;
    const fromArchive = (Array.isArray(declared) ? declared : []).flatMap((reference) => {
        if (typeof reference !== 'string')
            return [];
        const value = readArchiveJson(files, path.posix.normalize(reference));
        // Same contract the Plugin reader enforces, so the share lists only Apps it would load.
        const app = value && typeof value === 'object' && !Array.isArray(value)
            ? parseAppReference(value)
            : undefined;
        return app ? [app.provider] : [];
    });
    const providers = [...plugin.apps.map((app) => app.provider), ...fromArchive];
    return [...new Set(providers)].map((name) => ({ name }));
}
function pluginSummary(plugin, files) {
    const author = normalizeWorkShareAuthor(plugin.author);
    // Preserve real manifest examples; sharing does not require inventing examples.
    const examples = normalizeWorkShareExamples(plugin.exampleQueries);
    const showcase = pluginShowcase(plugin, files);
    const applications = pluginApplications(plugin, files);
    return {
        schema: WORK_SHARE_SUMMARY_SCHEMA,
        kind: 'plugin',
        name: plugin.name,
        ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
        ...(plugin.description ? { description: plugin.description } : {}),
        ...(plugin.version ? { version: plugin.version } : {}),
        fileCount: files.length,
        totalBytes: files.reduce((total, file) => total + file.content.length, 0),
        ...contentUpdatedAt(files),
        capabilities: { ...pluginShareCapabilities(plugin), apps: applications.length },
        ...(showcase?.length ? { showcase } : {}),
        applications,
        skills: plugin.skills.map((skill) => ({
            name: skill.name,
            description: skill.description.slice(0, 1000),
        })),
        mcpServers: plugin.mcpServers.map((server) => ({
            name: server.name,
            description: server.description?.slice(0, 1000),
        })),
        skillNames: plugin.skills.map((skill) => skill.name),
        agentNames: (plugin.agents ?? []).map((agent) => agent.name),
        mcpServerNames: plugin.mcpServers.map((server) => server.name),
        ...(examples.length > 0 ? { examples } : {}),
        ...(author ? { author } : {}),
    };
}
/** Capability counts of a Plugin package; its Mini App entry decides whether it shares as a Mini App. */
export function pluginShareCapabilities(plugin) {
    return {
        skills: plugin.skills.length,
        agents: plugin.agents?.length ?? 0,
        mcpServers: plugin.mcpServers.length,
        hooks: plugin.hooks?.length ?? 0,
        apps: plugin.apps.length,
        miniApp: plugin.miniapp !== undefined,
    };
}
//# sourceMappingURL=plugin-pack.js.map