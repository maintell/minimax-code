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
 * `session.run` continues one of those visible conversations with a new turn. None implies another.
 *
 * The strings match capability probe names, which answer a different question: `capabilities.has`
 * reports whether this Host version offers a method, while these answer what a package may do.
 */
export const MINIAPP_AGENT_CAPABILITIES = ['agent.run', 'session.read', 'session.run'];
export function isMiniAppAgentCapability(value) {
    return MINIAPP_AGENT_CAPABILITIES.some((item) => item === value);
}
/** The user switch behind each Agent capability; the only place the two spellings meet. */
export const MINIAPP_SWITCH_BY_CAPABILITY = Object.freeze({
    'agent.run': 'agent:run',
    'session.read': 'session:read',
    'session.run': 'session:run',
});
/**
 * The capability one declared `permissions.<group>` item grants. `session` items map one to one
 * (`read` and `run` are independent grants); `tool`, `device`, `host` and `connector` open API
 * access some other way and have no capability.
 */
export function miniAppCapabilityForGrant(group, item) {
    if (group === 'agent')
        return item === 'run' ? 'agent.run' : undefined;
    if (group === 'session') {
        if (item === 'read')
            return 'session.read';
        if (item === 'run')
            return 'session.run';
    }
    return undefined;
}
/**
 * Legacy `agentAccess` values, as published Hosts accepted them: `session.run` meant the
 * `agent.run` capability and `session.read` meant `session.read`. The reader translates them and
 * nothing else in the Host sees them.
 */
export const MINIAPP_LEGACY_AGENT_ACCESS = ['session.run', 'session.read'];
export function isMiniAppLegacyAgentAccess(value) {
    return MINIAPP_LEGACY_AGENT_ACCESS.some((item) => item === value);
}
/**
 * `session.run` was the old name of `agent.run`; `session.read` kept its meaning. The legacy
 * field never grants the `session.run` capability: that needs `permissions.session: ["run"]`.
 */
export const MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS = Object.freeze({
    'session.run': 'agent.run',
    'session.read': 'session.read',
});
/** `permissions.agent` takes `run`, which means the `agent.run` capability. */
export const MINIAPP_AGENT_GRANTS = ['run'];
export function isMiniAppAgentGrant(value) {
    return MINIAPP_AGENT_GRANTS.some((item) => item === value);
}
/** `permissions.session` takes `read` (`session.read`) and `run` (`session.run`). */
export const MINIAPP_SESSION_GRANTS = ['read', 'run'];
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
const MINIAPP_PERMISSION_DESCRIPTOR_BY_DOMAIN = Object.freeze({
    agent: { fallback: 'ask', prompt: 'checklist' },
    session: { fallback: 'ask', prompt: 'checklist' },
    connector: { fallback: 'ask', prompt: 'checklist' },
    tool: { fallback: 'ask', prompt: 'call' },
    device: { fallback: 'allow', prompt: 'none' },
    host: { fallback: 'allow', prompt: 'none' },
});
export function describeMiniAppPermission(id) {
    const parsed = parseMiniAppPermissionId(id);
    if (!parsed)
        throw new TypeError(`Unknown Mini App permission: ${String(id)}`);
    return MINIAPP_PERMISSION_DESCRIPTOR_BY_DOMAIN[parsed.domain];
}
/**
 * The one judge, in a fixed order: a deny of the permission itself wins over everything; then the
 * decision recorded for the resource; then an allow of the permission itself; then the fallback.
 */
export function judgeMiniAppPermission(input) {
    if (input.group === 'deny')
        return 'deny';
    if (input.resource)
        return input.resource;
    if (input.group === 'allow')
        return 'allow';
    return input.descriptor.fallback;
}
export function miniAppPermissionVerdict(state) {
    if (!state.declared)
        return 'NOT_PERMITTED';
    const current = 'state' in state ? state.state : state.enabled ? 'allow' : 'deny';
    if (current === 'allow')
        return null;
    return current === 'deny' ? 'PERMISSION_DENIED' : 'APPROVAL_REQUIRED';
}
/**
 * The stored key of each switch whose public id changed. The key is what an older Host reads, so
 * it never changes; only the id the UI and the manifest speak changes. One table: everything else
 * below derives from it, so the two directions cannot disagree. `session:run` is new and stored
 * under its own id; it must never be added here, since `agent:session.run` is `agent:run`'s row.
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
const MINIAPP_PERMISSION_STATES = ['ask', 'allow', 'deny'];
const MINIAPP_PERMISSION_PROMPTS = [
    'checklist',
    'call',
    'none',
];
/**
 * The states the user can set: what the descriptor can yield without a broader grant. A
 * checklist permission takes all three; one that is never asked is allowed or denied; `tool:call`
 * itself can only be denied or left to the per-call prompt, and one granted tool can only be
 * removed. No other permission takes a resource.
 */
export function settableMiniAppPermissionStates(id, resource) {
    if (resource !== undefined)
        return id === 'tool:call' && resource ? ['ask'] : [];
    switch (describeMiniAppPermission(id).prompt) {
        case 'checklist':
            return ['ask', 'allow', 'deny'];
        case 'call':
            return ['ask', 'deny'];
        case 'none':
            return ['allow', 'deny'];
    }
}
const MINIAPP_PERMISSION_CHOICES = [
    'allowRun',
    'allowAlways',
    'deny',
];
const MINIAPP_PERMISSION_MAX_ITEMS = 256;
/** Rebuilds a permission list from contract fields only; any invalid entry rejects the whole list. */
export function parseMiniAppPermissionList(value) {
    if (!isPlainRecord(value))
        return null;
    const { pluginId, source, items, tools } = value;
    if (!isMiniAppPermissionPluginId(pluginId))
        return null;
    if (source !== 'local' && source !== 'official')
        return null;
    if (!Array.isArray(items) || items.length > MINIAPP_PERMISSION_MAX_ITEMS)
        return null;
    if (!Array.isArray(tools) || tools.length > MINIAPP_PERMISSION_MAX_ITEMS)
        return null;
    if (!tools.every((tool) => typeof tool === 'string' && tool.length > 0))
        return null;
    const seen = new Set();
    const parsed = [];
    for (const entry of items) {
        if (!isPlainRecord(entry))
            return null;
        const { state, prompt, thisRun, requested } = entry;
        const permission = parseMiniAppPermissionId(entry.id);
        if (!permission || seen.has(permission.id))
            return null;
        if (!MINIAPP_PERMISSION_STATES.some((known) => known === state))
            return null;
        if (!MINIAPP_PERMISSION_PROMPTS.some((known) => known === prompt))
            return null;
        if (thisRun !== undefined && thisRun !== true)
            return null;
        if (requested !== undefined && requested !== true)
            return null;
        seen.add(permission.id);
        parsed.push({
            id: permission.id,
            state: state,
            prompt: prompt,
            ...(thisRun ? { thisRun } : {}),
            ...(requested ? { requested } : {}),
        });
    }
    return { pluginId, source, items: parsed, tools: [...tools] };
}
/**
 * Rebuilds a checklist submission from contract fields only. Rejects it whole when it is empty,
 * names a permission twice or carries more than 256 choices.
 */
export function parseMiniAppPermissionSubmitRequest(value) {
    if (!isPlainRecord(value))
        return null;
    const { pluginId, choices } = value;
    if (!isMiniAppPermissionPluginId(pluginId))
        return null;
    if (!Array.isArray(choices) || choices.length === 0)
        return null;
    if (choices.length > MINIAPP_PERMISSION_MAX_ITEMS)
        return null;
    const seen = new Set();
    const parsed = [];
    for (const entry of choices) {
        if (!isPlainRecord(entry))
            return null;
        const permission = parseMiniAppPermissionId(entry.permission);
        const { choice } = entry;
        if (!permission || seen.has(permission.id))
            return null;
        if (!MINIAPP_PERMISSION_CHOICES.some((known) => known === choice))
            return null;
        seen.add(permission.id);
        parsed.push({ permission: permission.id, choice: choice });
    }
    return { pluginId, choices: parsed };
}
function isMiniAppPermissionPluginId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}
function isPlainRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
//# sourceMappingURL=miniapp-permissions.js.map