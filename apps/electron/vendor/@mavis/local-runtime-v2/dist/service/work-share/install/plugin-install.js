import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { LOCAL_PLUGIN_MARKETPLACE, pluginIdKey } from '@mavis/shared';
import { WorkShareConflictKind, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { PluginPackageContractError, PluginReaderError, PluginSystemError, readImportedPluginPackage, } from '../../plugin-system/index.js';
import { WorkShareError } from '../errors.js';
/** Parses a verified staging root with the same reader GitHub import uses. */
export async function readStagedPlugin(root, dataDir) {
    try {
        return await readImportedPluginPackage(root, { dataDir, createPluginData: false });
    }
    catch (error) {
        if (error instanceof PluginReaderError ||
            error instanceof PluginPackageContractError ||
            error instanceof PluginSystemError) {
            throw new WorkShareError('WORK_SHARE_PACKAGE_INVALID', `Shared Plugin is not readable: ${error.message}`);
        }
        throw error;
    }
}
/**
 * Conflicts are by PluginId like every local install: an official or marketplace
 * Plugin of the same name coexists with `<name>@local`. An owned `<name>@local`
 * may be replaced; a linked one loads in place, and an unreadable directory at
 * the install path is never touched.
 */
export async function analyzePluginConflict(input) {
    const key = pluginIdKey({ name: input.name, marketplace: LOCAL_PLUGIN_MARKETPLACE });
    const local = input.installed.find((plugin) => pluginIdKey(plugin.id) === key);
    if (local) {
        return {
            kind: local.ownership === 'owned'
                ? WorkShareConflictKind.OVERWRITABLE
                : WorkShareConflictKind.BLOCKED,
            location: 'local_plugin',
            existingPath: local.rootPath,
        };
    }
    const target = path.join(input.pluginsRoot, input.name);
    try {
        await lstat(target);
        return { kind: WorkShareConflictKind.BLOCKED, location: 'local_plugin', existingPath: target };
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    return { kind: WorkShareConflictKind.NONE };
}
//# sourceMappingURL=plugin-install.js.map