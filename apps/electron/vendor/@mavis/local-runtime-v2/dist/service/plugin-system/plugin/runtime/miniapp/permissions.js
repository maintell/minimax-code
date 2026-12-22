import { describeMiniAppPermission, judgeMiniAppPermission, settableMiniAppPermissionStates, } from '@mavis/shared/miniapp-surface';
import { MiniAppGrantLedger, } from '../../../../miniapp/index.js';
import { PluginSystemError } from '../../../errors.js';
import { declaredMiniAppPermissions } from '../../package/miniapp/permissions.js';
import { listEnabledMiniAppDefinitions } from './candidate.js';
/** Declared items of an enabled Mini App, or undefined when the snapshot has no such Mini App. */
export function findMiniAppPermissionTarget(snapshot, pluginId) {
    const definition = listEnabledMiniAppDefinitions(snapshot).find(({ candidate }) => candidate.pluginId === pluginId);
    if (!definition)
        return undefined;
    const plugin = definition.source === 'official'
        ? snapshot.officialPackages.find(({ name }) => name === pluginId)?.plugin
        : snapshot.localPlugins.find(({ name }) => name === pluginId)?.plugin;
    if (!plugin?.miniapp)
        return undefined;
    return { source: definition.source, declared: declaredMiniAppPermissions(plugin.miniapp) };
}
const ALL_SOURCES = ['official', 'local'];
const TOOL_CALL_PERMISSION = 'tool:call';
/** The settings panel shows at most this many granted tools, oldest first. */
const MAX_LISTED_TOOLS = 256;
const DECISION_BY_CHOICE = Object.freeze({
    allowRun: null,
    allowAlways: 'allow',
    deny: 'deny',
});
/**
 * The stored grants as the Mini App gateways judge them. Grants are kept per account and package
 * source, so each read resolves the source of the Mini App the Host serves under that id; for an
 * id it does not serve, a deny in either source wins and an allow needs both.
 */
export class PluginMiniAppGrants {
    options;
    ledger = new MiniAppGrantLedger({ records: this });
    sources = new WeakMap();
    accountId;
    constructor(options) {
        this.options = options;
        this.accountId = options.accountId();
    }
    read(pluginId, permission, resource) {
        const accountId = this.options.accountId();
        const source = this.sourceOf(pluginId);
        const decisions = (source ? [source] : ALL_SOURCES).map((candidate) => this.options.store.readMiniAppGrant({ accountId, pluginId, source: candidate }, permission, resource));
        if (decisions.includes('deny'))
            return 'deny';
        return decisions.every((decision) => decision === 'allow') ? 'allow' : undefined;
    }
    judge(pluginId, permission, resource) {
        return this.ledger.judge(pluginId, permission, resource);
    }
    subscribe(listener) {
        return this.ledger.subscribe(listener);
    }
    allowTool(pluginId, toolName) {
        const source = this.sourceOf(pluginId);
        if (!source) {
            throw new PluginSystemError('MINIAPP_NOT_FOUND', 'Mini App is not served by this Host');
        }
        this.options.store.writeMiniAppGrants({ accountId: this.options.accountId(), pluginId, source }, [{ permission: TOOL_CALL_PERMISSION, resource: toolName, decision: 'allow' }]);
        this.ledger.publish({
            kind: 'permission',
            pluginId,
            permission: TOOL_CALL_PERMISSION,
            resource: toolName,
            state: this.judge(pluginId, TOOL_CALL_PERMISSION, toolName),
        });
    }
    list(pluginId, target) {
        return {
            pluginId,
            source: target.source,
            items: target.declared.map((id) => {
                const state = this.judgeTarget(target, pluginId, id);
                const thisRun = state === 'allow' &&
                    this.readFromSource(target.source, pluginId, id) === undefined &&
                    this.ledger.hasRunGrant(pluginId, id);
                return {
                    id,
                    state,
                    prompt: describeMiniAppPermission(id).prompt,
                    ...(thisRun ? { thisRun: true } : {}),
                };
            }),
            tools: this.options.store
                .listMiniAppToolGrants(this.ownerOf(pluginId, target))
                .slice(0, MAX_LISTED_TOOLS),
        };
    }
    /**
     * A setting without a resource also ends the permission's this-run grant. Listeners hear it only
     * when what a call meets changed.
     */
    set(target, request) {
        const { pluginId, permission, state, resource } = request;
        if (!target.declared.includes(permission) ||
            !settableMiniAppPermissionStates(permission, resource).includes(state)) {
            throw unknownPermission();
        }
        const before = this.judgeTarget(target, pluginId, permission, resource);
        const decision = storedDecision(permission, state);
        const owner = this.ownerOf(pluginId, target);
        const { store } = this.options;
        if (store.readMiniAppGrant(owner, permission, resource) !== (decision ?? undefined)) {
            store.writeMiniAppGrants(owner, [
                { permission, ...(resource === undefined ? {} : { resource }), decision },
            ]);
        }
        if (resource === undefined)
            this.ledger.forgetRunGrant(pluginId, permission);
        this.publishTargetIfChanged(target, request, before);
    }
    /**
     * Stores the user's answers to the Host's permission prompt in one write, after validating
     * every choice against `target`: each permission is declared, asked by the prompt, named once
     * and still undecided at the moment of the write. A prompt that is out of date (the permission
     * was answered on another page, allowed for this run, or set in the plugin details) therefore
     * cannot overwrite that decision. Whether a call still waits is not checked: an answer pressed
     * as the last waiting call ended is stored. "Allow always" and "deny" are stored; "allow this
     * run" forgets the record and lives in memory. An invalid batch changes nothing. Settings use
     * `set`, which overwrites.
     */
    submit(target, request) {
        const { pluginId, choices } = request;
        const seen = new Set();
        for (const { permission } of choices) {
            if (seen.has(permission) ||
                !target.declared.includes(permission) ||
                describeMiniAppPermission(permission).prompt !== 'checklist' ||
                this.judgeTarget(target, pluginId, permission) !== 'ask') {
                throw unknownPermission();
            }
            seen.add(permission);
        }
        const before = choices.map(({ permission }) => ({
            permission,
            state: this.judgeTarget(target, pluginId, permission),
        }));
        this.options.store.writeMiniAppGrants(this.ownerOf(pluginId, target), choices.map(({ permission, choice }) => ({
            permission,
            decision: DECISION_BY_CHOICE[choice],
        })));
        const forRun = [];
        for (const { permission, choice } of choices) {
            if (choice === 'allowRun')
                forRun.push(permission);
            else
                this.ledger.forgetRunGrant(pluginId, permission);
        }
        if (forRun.length > 0)
            this.ledger.allowForRun(pluginId, forRun);
        for (const { permission, state } of before) {
            this.publishTargetIfChanged(target, { pluginId, permission }, state);
        }
    }
    runEnded(pluginId) {
        this.ledger.endRun(pluginId);
    }
    /** This-run grants belong to the account that gave them; another account starts without them. */
    authContextChanged() {
        const accountId = this.options.accountId();
        if (accountId === this.accountId)
            return;
        this.accountId = accountId;
        this.ledger.accountChanged();
    }
    ownerOf(pluginId, target) {
        return { accountId: this.options.accountId(), pluginId, source: target.source };
    }
    readFromSource(source, pluginId, permission, resource) {
        return this.options.store.readMiniAppGrant({ accountId: this.options.accountId(), pluginId, source }, permission, resource);
    }
    judgeTarget(target, pluginId, permission, resource) {
        const group = this.readFromSource(target.source, pluginId, permission) ??
            (this.ledger.hasRunGrant(pluginId, permission) ? 'allow' : undefined);
        const resourceDecision = resource === undefined
            ? undefined
            : this.readFromSource(target.source, pluginId, permission, resource);
        return judgeMiniAppPermission({
            descriptor: describeMiniAppPermission(permission),
            ...(group ? { group } : {}),
            ...(resourceDecision ? { resource: resourceDecision } : {}),
        });
    }
    publishTargetIfChanged(target, item, before) {
        const { pluginId, permission, resource } = item;
        const state = this.judgeTarget(target, pluginId, permission, resource);
        if (state === before)
            return;
        this.ledger.publish({
            kind: 'permission',
            pluginId,
            permission,
            ...(resource === undefined ? {} : { resource }),
            state,
        });
    }
    sourceOf(pluginId) {
        for (const snapshot of this.options.snapshots()) {
            const source = this.sourcesIn(snapshot).get(pluginId);
            if (source)
                return source;
        }
        return this.options.startingSource?.(pluginId);
    }
    /** The source of each enabled Mini App id, as `findMiniAppPermissionTarget` picks it. */
    sourcesIn(snapshot) {
        const cached = this.sources.get(snapshot);
        if (cached)
            return cached;
        const sources = new Map();
        for (const { candidate, source } of listEnabledMiniAppDefinitions(snapshot)) {
            if (!sources.has(candidate.pluginId))
                sources.set(candidate.pluginId, source);
        }
        this.sources.set(snapshot, sources);
        return sources;
    }
}
/** `deny` is remembered; `allow` only where it differs from the default; anything else forgets. */
function storedDecision(permission, state) {
    if (state === 'deny')
        return 'deny';
    if (state === 'allow' && describeMiniAppPermission(permission).prompt === 'checklist') {
        return 'allow';
    }
    return null;
}
function unknownPermission() {
    return new PluginSystemError('MINIAPP_PERMISSION_UNKNOWN', 'Mini App does not declare this permission, or it cannot take this state');
}
//# sourceMappingURL=permissions.js.map