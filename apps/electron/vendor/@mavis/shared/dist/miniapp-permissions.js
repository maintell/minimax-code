import { isMiniAppHostAccess } from './miniapp-host.js';
/**
 * The permission domain: the switches a Mini App manifest can declare, the ids the Host stores
 * them under, and the list contract the UI reads.
 *
 * One vocabulary, three layers. A manifest names a group and an item (`permissions.agent:
 * ["run"]`); the Host stores the switch as `<group>:<item>` (`agent:run`); the process contract
 * carries the same capability dotted (`agent.run`). The group always names the API namespace the
 * grant opens, so `agent` covers `context.agent` and `session` covers `context.session`.
 *
 * The older `agentAccess` / `toolAccess` / `deviceAccess` / `hostAccess` / `hostConnectorAccess`
 * fields are spellings of the same switches, translated once in the manifest reader.
 */
/**
 * The Agent-side capabilities a policy can allow, named `<namespace>.<action>`.
 *
 * `agent.run` runs turns through `context.agent` / `window.miniapp.agent`. `session.read` lists,
 * reads and observes the user's conversations through `context.session` /
 * `window.miniapp.session`; a Mini App's own sessions are also readable under `agent.run` alone.
 * Neither implies the other.
 *
 * The strings match capability probe names, which answer a different question: `capabilities.has`
 * reports whether this Host version offers a method, while these answer what a package may do.
 */
export const MINIAPP_AGENT_CAPABILITIES = ['agent.run', 'session.read'];
export function isMiniAppAgentCapability(value) {
    return MINIAPP_AGENT_CAPABILITIES.some((item) => item === value);
}
/** The user switch behind each Agent capability; the only place the two spellings meet. */
export const MINIAPP_SWITCH_BY_CAPABILITY = Object.freeze({
    'agent.run': 'agent:run',
    'session.read': 'session:read',
});
/**
 * The capability a `permissions.<group>` group grants when it declares any item. `tool`, `device`,
 * `host` and `connector` open API access some other way and have no entry here.
 */
export const MINIAPP_CAPABILITY_BY_GROUP = Object.freeze({
    agent: 'agent.run',
    session: 'session.read',
});
/**
 * Legacy `agentAccess` values, as published Hosts accepted them: `session.run` meant the
 * `agent.run` capability and `session.read` meant `session.read`. The reader translates them and
 * nothing else in the Host sees them.
 */
export const MINIAPP_LEGACY_AGENT_ACCESS = ['session.run', 'session.read'];
export function isMiniAppLegacyAgentAccess(value) {
    return MINIAPP_LEGACY_AGENT_ACCESS.some((item) => item === value);
}
/** `session.run` was the old name of `agent.run`; `session.read` kept its meaning. */
export const MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS = Object.freeze({
    'session.run': 'agent.run',
    'session.read': 'session.read',
});
/** `permissions.agent` takes `run`, which means the `agent.run` capability. */
export const MINIAPP_AGENT_GRANTS = ['run'];
export function isMiniAppAgentGrant(value) {
    return MINIAPP_AGENT_GRANTS.some((item) => item === value);
}
/** `permissions.session` takes `read`, which means the `session.read` capability. */
export const MINIAPP_SESSION_GRANTS = ['read'];
export function isMiniAppSessionGrant(value) {
    return MINIAPP_SESSION_GRANTS.some((item) => item === value);
}
/** `deviceAccess` entries: each is one Chromium permission the page may hold. */
export const MINIAPP_DEVICE_ACCESS_ITEMS = Object.freeze([
    'microphone',
    'camera',
    'notifications',
]);
export function isMiniAppDeviceAccessItem(value) {
    return MINIAPP_DEVICE_ACCESS_ITEMS.includes(value);
}
/** The manifest groups, in the order the settings panel shows them. */
export const MINIAPP_PERMISSION_DOMAINS = Object.freeze([
    'agent',
    'session',
    'tool',
    'device',
    'host',
    'connector',
]);
const MINIAPP_CONNECTOR_PROVIDER = /^[a-z0-9_-]{1,64}$/u;
/** Builds the id of one declared item; the single place the `<domain>:<item>` shape is written. */
export function miniAppPermissionId(domain, item) {
    return `${domain}:${item}`;
}
/**
 * Whether `item` may appear in the `permissions.<group>` list of `domain`. The one answer to that
 * question: the manifest reader decides what a package may declare with it, and
 * `parseMiniAppPermissionId` uses it to judge the `<domain>:<item>` switch every item turns into.
 * Nothing else may keep a copy of the vocabulary, so the two cannot drift apart. `connector`
 * items are provider ids.
 */
export function isMiniAppPermissionItem(domain, item) {
    switch (domain) {
        case 'connector':
            return MINIAPP_CONNECTOR_PROVIDER.test(item);
        case 'agent':
            return isMiniAppAgentGrant(item);
        case 'session':
            return isMiniAppSessionGrant(item);
        case 'tool':
            return item === 'call';
        case 'device':
            return isMiniAppDeviceAccessItem(item);
        case 'host':
            return isMiniAppHostAccess(item);
        default:
            return false;
    }
}
export function parseMiniAppPermissionId(value) {
    if (typeof value !== 'string')
        return null;
    const separator = value.indexOf(':');
    if (separator <= 0)
        return null;
    const domain = value.slice(0, separator);
    const item = value.slice(separator + 1);
    return isMiniAppPermissionItem(domain, item)
        ? { id: value, domain: domain, item }
        : null;
}
/** 先查 `declared`；传输、代际、手势、过期引用、隐藏页面等非权限状态的拒绝不进这里。 */
export function miniAppPermissionVerdict(state) {
    if (!state.declared)
        return 'NOT_PERMITTED';
    return state.enabled ? null : 'PERMISSION_DENIED';
}
/**
 * The stored key of each switch whose public id changed. The key is what an older Host reads, so
 * it never changes; only the id the UI and the manifest speak changes. One table: everything else
 * below derives from it, so the two directions cannot disagree.
 */
export const MINIAPP_STORED_PERMISSION_KEY = Object.freeze({
    'agent:run': 'agent:session.run',
    'session:read': 'agent:session.read',
});
/**
 * The reverse of `MINIAPP_STORED_PERMISSION_KEY`, built once from it. Every switch that did not
 * move is missing here and reads back as itself.
 */
const MINIAPP_PERMISSION_ID_BY_STORED_KEY = new Map(Object.entries(MINIAPP_STORED_PERMISSION_KEY).map(([id, stored]) => [stored, id]));
/**
 * The row key a switch is stored under: the key an older Host reads, unchanged for every switch
 * whose public id did not move.
 */
export function storedMiniAppPermissionKey(id) {
    return MINIAPP_STORED_PERMISSION_KEY[id] ?? id;
}
/** The public id a stored row means; the exact inverse of `storedMiniAppPermissionKey`. */
export function currentMiniAppPermissionId(stored) {
    return MINIAPP_PERMISSION_ID_BY_STORED_KEY.get(stored) ?? stored;
}
const MINIAPP_PERMISSION_MAX_ITEMS = 256;
/** Rebuilds a permission list from contract fields only; any invalid entry rejects the whole list. */
export function parseMiniAppPermissionList(value) {
    if (!isPlainRecord(value))
        return null;
    const { pluginId, source, items } = value;
    if (typeof pluginId !== 'string' || !pluginId || pluginId.length > 256)
        return null;
    if (source !== 'local' && source !== 'official')
        return null;
    if (!Array.isArray(items) || items.length > MINIAPP_PERMISSION_MAX_ITEMS)
        return null;
    const seen = new Set();
    const parsed = [];
    for (const entry of items) {
        if (!isPlainRecord(entry) || typeof entry.enabled !== 'boolean')
            return null;
        const permission = parseMiniAppPermissionId(entry.id);
        if (!permission || seen.has(permission.id))
            return null;
        seen.add(permission.id);
        parsed.push({ id: permission.id, enabled: entry.enabled });
    }
    return { pluginId, source, items: parsed };
}
function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
//# sourceMappingURL=miniapp-permissions.js.map