import {} from '@mavis/shared/plugin-appearance';
import { OFFICIAL_PLUGIN_MARKETPLACE, pluginIdKey } from '@mavis/shared';
import { isEffectiveLocalPlugin } from '../runtime/snapshot-builder.js';
import { computePluginAppearanceDigest } from './content-digest.js';
/**
 * Projects the published snapshot (local plugins) and the official installations (which keep
 * disabled official plugins the snapshot leaves out) into `PluginAppearanceList`.
 * `contentDigest` hashes the declaration, the font files and every file of each page directory;
 * it is memoized per package content, so an unchanged package is not hashed again.
 */
export function createPluginAppearanceSource(system, options = {}) {
    const digest = options.digest ?? computePluginAppearanceDigest;
    let memo = new Map();
    return {
        async listPluginAppearance() {
            const snapshot = system.currentSnapshot;
            const officialStates = await system.listOfficialPluginStates();
            const candidates = uniqueByPluginKey([
                ...officialCandidates(officialStates, snapshot),
                ...localCandidates(snapshot),
            ]);
            const nextMemo = new Map();
            const entries = await Promise.all(candidates.map(async (candidate) => {
                const key = `${candidate.rootPath}\0${candidate.packageIdentity}`;
                const pending = memo.get(key) ?? digest(candidate.rootPath, candidate.contribution);
                nextMemo.set(key, pending);
                let contentDigest;
                try {
                    contentDigest = await pending;
                }
                catch {
                    // A package that changed or vanished while hashed is left out of this list; the next
                    // snapshot publication lists it again.
                    nextMemo.delete(key);
                    return undefined;
                }
                return {
                    pluginKey: candidate.pluginKey,
                    pluginName: candidate.pluginName,
                    ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
                    source: candidate.source,
                    enabled: candidate.enabled,
                    rootPath: candidate.rootPath,
                    contentDigest,
                    contribution: candidate.contribution,
                };
            }));
            memo = nextMemo;
            return {
                revision: snapshotRevisionNumber(snapshot.revision),
                entries: entries.filter((entry) => entry !== undefined),
                installedPluginKeys: installedPluginKeys(officialStates, snapshot),
            };
        },
    };
}
/**
 * Appearance identity: `<name>@<marketplace>`, the same key a PluginId has, so two installs that
 * only share a manifest name (one per marketplace) never share selections, settings, the pet
 * notice or a cache directory.
 */
function pluginAppearanceKey(id) {
    return pluginIdKey(id);
}
/** Every installed plugin, whether or not its appearance can be read right now. */
function installedPluginKeys(states, snapshot) {
    return [
        ...new Set([
            ...states
                .filter(({ installation }) => installation.installed)
                .map(({ installation }) => pluginAppearanceKey({
                name: installation.name,
                marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
            })),
            ...snapshot.localPlugins.map((projection) => pluginAppearanceKey(projection.id)),
        ]),
    ];
}
function officialCandidates(states, snapshot) {
    const effective = new Set(snapshot.enabledPlugins
        .filter((plugin) => plugin.source === 'OFFICIAL')
        .map((plugin) => plugin.name));
    return states.flatMap(({ installation, plugin }) => {
        if (!plugin?.appearance)
            return [];
        return [
            {
                pluginKey: pluginAppearanceKey({
                    name: plugin.name,
                    marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
                }),
                pluginName: plugin.name,
                ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
                source: plugin.source,
                enabled: installation.enabled && effective.has(plugin.name),
                rootPath: plugin.rootPath,
                // Official packages live in content-addressed cache directories.
                packageIdentity: 'official',
                contribution: plugin.appearance,
            },
        ];
    });
}
function localCandidates(snapshot) {
    return snapshot.localPlugins.flatMap((projection) => {
        const appearance = projection.plugin.appearance;
        if (!appearance)
            return [];
        return [
            {
                pluginKey: pluginAppearanceKey(projection.id),
                pluginName: projection.name,
                ...(projection.displayName ? { displayName: projection.displayName } : {}),
                source: projection.source,
                enabled: isEffectiveLocalPlugin(projection),
                rootPath: projection.rootPath,
                packageIdentity: projection.contentDigest,
                contribution: appearance,
            },
        ];
    });
}
/** Same-name installs share a key; the enabled one, else the first, represents it. */
function uniqueByPluginKey(candidates) {
    const byKey = new Map();
    for (const candidate of candidates) {
        const existing = byKey.get(candidate.pluginKey);
        if (!existing || (!existing.enabled && candidate.enabled)) {
            byKey.set(candidate.pluginKey, candidate);
        }
    }
    return [...byKey.values()];
}
function snapshotRevisionNumber(revision) {
    const match = /(\d+)$/u.exec(revision);
    return match ? Number(match[1]) : 0;
}
//# sourceMappingURL=list.js.map