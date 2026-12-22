import { ISLAND_LIMITS } from '@mavis/shared/plugin-extension';
import { siteKeyOf } from './render-registry.js';
import { FORGED_ISLAND_MODULE, islandIdentity } from './tree-guard.js';
export class IslandRegistry {
    clock;
    graceMs;
    seq = 0;
    /** Per site, the live Islands by `plugin\0key`. */
    sites = new Map();
    byIncarnation = new Map();
    lifetimes = new Map();
    /** Per `session\0plugin`. */
    bundles = new Map();
    constructor(clock, graceMs = ISLAND_LIMITS.bundleGraceTtlMs) {
        this.clock = clock;
        this.graceMs = graceMs;
    }
    /**
     * Issues the incarnations of a tree the site publishes and retires the site's Islands it no longer
     * draws. Call it on the final tree, after anything that compares the tree with what layers drew
     * (`handleSites`): `incarnation` is the host's, no layer drew it.
     */
    publish(site, tree, ownerOf) {
        const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
        const previous = this.sites.get(siteKey) ?? new Map();
        const next = new Map();
        const islandBundles = Object.create(null);
        const duplicates = [];
        const seen = new Set();
        const stamp = (node) => {
            if (typeof node === 'string' || node.type === 'host')
                return node;
            const identity = islandIdentity(node);
            if (!identity) {
                return node.children ? { ...node, children: node.children.map(stamp) } : node;
            }
            const bare = withoutIncarnation(node);
            const id = `${identity.plugin}\u0000${identity.key}`;
            if (identity.module === FORGED_ISLAND_MODULE)
                return bare;
            if (seen.has(id)) {
                duplicates.push({ plugin: identity.plugin, key: identity.key });
                return bare;
            }
            seen.add(id);
            const owner = ownerOf(identity.plugin);
            if (!owner)
                return bare;
            const live = this.liveFor(site, identity, owner, previous.get(id));
            next.set(id, live);
            if (live.bundle)
                islandBundles[live.pluginId] = live.bundle.hash;
            return { ...bare, props: { ...bare.props, incarnation: live.incarnation } };
        };
        const stamped = Array.isArray(tree)
            ? tree.map(stamp)
            : stamp(tree);
        this.replaceSite(siteKey, previous, next);
        return { tree: stamped, islandBundles, duplicates };
    }
    /** The prior record while the Island is drawn by the same activation from the same module. */
    liveFor(site, identity, owner, prior) {
        if (prior?.activationId === owner.activationId && prior.modulePath === identity.module) {
            return prior;
        }
        const incarnation = ++this.seq;
        const lifetime = new AbortController();
        this.lifetimes.set(incarnation, lifetime);
        return {
            ...site,
            incarnation,
            activationId: owner.activationId,
            realmKey: owner.realmKey,
            pluginId: identity.plugin,
            islandKey: identity.key,
            modulePath: identity.module,
            ...(owner.bundle ? { bundle: owner.bundle } : {}),
            signal: lifetime.signal,
            faultAutoInvalidated: false,
        };
    }
    /** Whether `site` currently holds any live Island incarnations. */
    hasSite(site) {
        return (this.sites.get(siteKeyOf(site.sessionId, site.slot, site.key))?.size ?? 0) > 0;
    }
    /** The site draws no Islands any more: an empty tree, the host default, an error or a closed view. */
    retireSite(site) {
        const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
        const previous = this.sites.get(siteKey);
        if (previous)
            this.replaceSite(siteKey, previous, new Map());
    }
    /** Retires every live Island `match` names (a retired activation, a dead Worker). */
    retireWhere(match) {
        for (const [siteKey, islands] of [...this.sites]) {
            const kept = new Map([...islands].filter(([, island]) => !match(island)));
            if (kept.size !== islands.size)
                this.replaceSite(siteKey, islands, kept);
        }
    }
    /** Forgets the session at once, its bundles' grace included. */
    dropSession(sessionId) {
        this.retireWhere((island) => island.sessionId === sessionId);
        for (const key of [...this.bundles.keys()]) {
            if (key.startsWith(`${sessionId}\u0000`))
                this.deleteBundleSlot(key);
        }
    }
    dropBundles(sessionId, pluginId) {
        this.deleteBundleSlot(`${sessionId}\u0000${pluginId}`);
    }
    close() {
        this.sites.clear();
        this.byIncarnation.clear();
        for (const lifetime of this.lifetimes.values())
            lifetime.abort();
        this.lifetimes.clear();
        for (const key of this.bundles.keys())
            this.deleteBundleSlot(key);
    }
    deleteBundleSlot(key) {
        const grace = this.bundles.get(key)?.grace;
        if (grace)
            this.clock.clearTimeout(grace.timer);
        this.bundles.delete(key);
    }
    /** The live Island `incarnation` names, when it lives on this site. */
    lookup(site) {
        const island = this.byIncarnation.get(site.incarnation);
        return island &&
            island.sessionId === site.sessionId &&
            island.slot === site.slot &&
            island.key === site.key
            ? island
            : undefined;
    }
    /** Whether `island` is still the live record of its incarnation. */
    isLive(island) {
        return this.byIncarnation.get(island.incarnation) === island;
    }
    bundle(sessionId, pluginId, hash) {
        const slot = this.bundles.get(`${sessionId}\u0000${pluginId}`);
        if (slot?.current?.hash === hash)
            return slot.current;
        const grace = slot?.grace;
        return grace && grace.bundle.hash === hash && this.clock.now() < grace.until
            ? grace.bundle
            : undefined;
    }
    replaceSite(siteKey, previous, next) {
        const touched = new Set();
        for (const island of previous.values()) {
            if (next.get(`${island.pluginId}\u0000${island.islandKey}`) !== island) {
                this.byIncarnation.delete(island.incarnation);
                this.lifetimes.get(island.incarnation)?.abort();
                this.lifetimes.delete(island.incarnation);
            }
            touched.add(`${island.sessionId}\u0000${island.pluginId}`);
        }
        for (const island of next.values()) {
            this.byIncarnation.set(island.incarnation, island);
            touched.add(`${island.sessionId}\u0000${island.pluginId}`);
        }
        if (next.size > 0)
            this.sites.set(siteKey, new Map(next));
        else
            this.sites.delete(siteKey);
        for (const slotKey of touched)
            this.settleBundle(slotKey);
    }
    /**
     * The bundle a `(session, plugin)` serves follows its live Islands; the one it replaced (or the
     * last one, when no Island is left) stays fetchable for the grace period, for a frame still
     * booting from it.
     */
    settleBundle(slotKey) {
        let live;
        for (const island of this.byIncarnation.values()) {
            if (`${island.sessionId}\u0000${island.pluginId}` === slotKey && island.bundle) {
                live = island.bundle;
            }
        }
        const slot = this.bundles.get(slotKey) ?? {};
        if (slot.current?.hash !== live?.hash) {
            if (slot.current) {
                if (slot.grace)
                    this.clock.clearTimeout(slot.grace.timer);
                const timer = this.clock.setTimeout(() => {
                    delete slot.grace;
                    if (!slot.current)
                        this.bundles.delete(slotKey);
                }, this.graceMs);
                slot.grace = { bundle: slot.current, until: this.clock.now() + this.graceMs, timer };
            }
            slot.current = live;
        }
        if (slot.current || slot.grace)
            this.bundles.set(slotKey, slot);
        else
            this.bundles.delete(slotKey);
    }
}
/** Resolve ownership against the activations that actually drew this pass. */
function publishIslands(input) {
    const { registry, site, tree, layers, isLive, diagnose } = input;
    const published = registry.publish(site, tree, (pluginId) => {
        const record = layers.find((layer) => layer.plugin === pluginId)?.activation;
        if (!record || !isLive(record))
            return undefined;
        const bundle = record.input.artifact.surfaceBundle;
        return { activationId: record.seq, realmKey: record.realmKey, ...(bundle ? { bundle } : {}) };
    });
    for (const duplicate of published.duplicates) {
        diagnose({
            code: 'EXTENSION_ISLAND_DUPLICATE_KEY',
            message: `Island "${duplicate.key}" is drawn more than once`,
            pluginId: duplicate.plugin,
            sessionId: site.sessionId,
            slot: site.slot,
            key: site.key,
        });
    }
    return published;
}
export function buildPublishedRenderResponse(input) {
    if (input.coreOnly) {
        input.islands.retireSite(input.request);
        return { kind: 'hostDefault', renderSeq: input.renderSeq, coreProps: input.coreProps };
    }
    const published = publishIslands({
        registry: input.islands,
        site: input.request,
        tree: input.tree,
        layers: input.layers,
        isLive: input.isLive,
        diagnose: input.diagnose,
    });
    return {
        kind: 'tree',
        renderSeq: input.renderSeq,
        tree: published.tree,
        ...(input.hasCore ? { coreProps: input.coreProps } : {}),
        ...(Object.keys(published.islandBundles).length > 0
            ? { islandBundles: published.islandBundles }
            : {}),
    };
}
/** Only the host issues `incarnation`: whatever a layer wrote there is dropped. */
function withoutIncarnation(node) {
    const props = { ...node.props };
    delete props.incarnation;
    return { ...node, props };
}
//# sourceMappingURL=island-registry.js.map