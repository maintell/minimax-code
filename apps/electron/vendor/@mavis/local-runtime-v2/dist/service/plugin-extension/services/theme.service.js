import { jsonEqual } from '@mavis/shared/plugin-extension';
import { planThemeSet } from '../sdk/theme-set.js';
/**
 * `ctx.theme`: one record per session, replaced as a whole by each `set`. The record keeps the
 * pack derived from the author's anchors, so a repaint costs nothing and the renderer never runs
 * the host's color math.
 *
 * `clear` takes no identity check (any plugin of the session clears), while a record whose owner
 * is gone is reclaimed by the host: withdrawn, disabled and uninstalled all mean the same thing.
 */
export class ExtensionThemeService {
    deps;
    records = new Map();
    /** Last revision handed out per session; it keeps counting while no record exists. */
    revisions = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    /** Replaces the session's record as a whole. */
    async set(callId, arg) {
        await this.deps.boundary.run({ callId, domain: 'ui', method: 'theme.set' }, async (invocation) => {
            const { sessionId, pluginId } = invocation.origin;
            // Read before the record is touched: a refused palette leaves the session's theme as it
            // was, rather than dropping the user back to a wallpaper the author did not ask for.
            const plan = planThemeSet(arg);
            const colors = plan.colors;
            this.deps.decided?.(sessionId, pluginId);
            // The same theme again is a no-op: a layer that calls `set` from its own render would
            // otherwise bump the revision, invalidate the site and render itself again, forever.
            if (this.isCurrent(sessionId, pluginId, plan.backdrop, colors))
                return;
            this.records.set(sessionId, {
                owner: pluginId,
                backdrop: plan.backdrop,
                ...(colors === undefined ? {} : { colors }),
                ...(plan.scheme === undefined ? {} : { scheme: plan.scheme }),
                revision: this.nextRevision(sessionId),
            });
            for (const line of colors?.diagnostics ?? []) {
                this.deps.diagnose?.({
                    code: 'THEME_PALETTE_ADJUSTED',
                    message: line,
                    sessionId,
                    pluginId,
                });
            }
            this.deps.invalidateTheme(sessionId);
        });
    }
    /** Empties the session record; it does not check who is asking. */
    async clear(callId) {
        await this.deps.boundary.run({ callId, domain: 'ui', method: 'theme.clear' }, async (invocation) => {
            const { sessionId, pluginId } = invocation.origin;
            this.deps.decided?.(sessionId, pluginId);
            this.clearRecord(sessionId);
        });
    }
    /**
     * The plugin stopped being active in the session (withdrawn, disabled, uninstalled): its theme
     * goes with it and the user's wallpaper comes back. Another plugin's theme is untouched.
     */
    reclaim(sessionId, pluginId) {
        if (this.records.get(sessionId)?.owner !== pluginId)
            return;
        this.clearRecord(sessionId);
    }
    deleteSession(sessionId) {
        this.records.delete(sessionId);
        this.revisions.delete(sessionId);
    }
    /**
     * The last revision handed out in the session, `0` before any. It never goes back while the
     * session lives, not even on `clear`, so the `theme` instance answers with it as its `renderSeq`.
     */
    revision(sessionId) {
        return this.revisions.get(sessionId) ?? 0;
    }
    /** The session's record, or `undefined` when no plugin theme is set. Read by the render path. */
    record(sessionId) {
        return this.records.get(sessionId);
    }
    isCurrent(sessionId, owner, backdrop, colors) {
        const current = this.records.get(sessionId);
        return (current !== undefined &&
            current.owner === owner &&
            jsonEqual(current.backdrop, backdrop) &&
            jsonEqual(current.colors, colors));
    }
    clearRecord(sessionId) {
        // The revision moves even with no record, so a renderer holding the previous one asks again.
        this.nextRevision(sessionId);
        if (this.records.delete(sessionId))
            this.deps.invalidateTheme(sessionId);
    }
    nextRevision(sessionId) {
        const revision = (this.revisions.get(sessionId) ?? 0) + 1;
        this.revisions.set(sessionId, revision);
        return revision;
    }
}
/**
 * The `backdrop` site's props for a session: what the runtime writes into every backdrop render
 * (`themedProps`) and returns as the `hostDefault` `coreProps`, and what every layer compares
 * `e.props` against. The renderer never sends it. No record means the user's wallpaper.
 */
export function backdropPropsOf(record) {
    if (!record)
        return { plugin: '', scene: '', revision: 0 };
    return { plugin: record.owner, scene: record.backdrop.scene, revision: record.revision };
}
/**
 * The palette the session's plugin theme derived, both modes as a theme pack writes them. The host
 * answers it in the `coreProps` of the host-only `theme` instance, and the window feeds it to the
 * desktop palette resolver as the plugin layer; no backdrop layer sees it.
 */
export function backdropPaletteOf(record) {
    if (!record?.colors)
        return undefined;
    return { light: record.colors.modes.light, dark: record.colors.modes.dark };
}
//# sourceMappingURL=theme.service.js.map