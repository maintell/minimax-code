/**
 * A namespace groups builtin tools that manage one product area and binds that
 * group to exactly one Skill. Four consumers read this table:
 *
 * - the host gate: an on-demand namespaced tool runs only after the model has
 *   loaded its Skill (or a Skill that lists it in `sharedReads`);
 * - the `skill` tool wrapper: loading a Skill appends this namespace's tool
 *   definitions, plus its `sharedReads`, to the Skill result;
 * - `tool_search`: a hit carries its namespace and Skill, and `namespace`
 *   queries resolve through the same names;
 * - the mavis capability switch: every name in
 *   `MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES` is a mavis-capability tool. A
 *   namespace whose `providedBy` does not depend on mavis (today `website`)
 *   stays out of that list, so the switch never removes its tools.
 *
 * Namespace names are the wire values the model sees; a name without a dot is a
 * prefix query (`sidebar` matches `sidebar.*`), a name with a dot is exact.
 * Only builtin tools carry a namespace; third-party MCP tools never do.
 */
export const BUILTIN_TOOL_NAMESPACES = {
    'sidebar.section': {
        skill: 'sidebar-section',
        providedBy: 'desktop',
        summary: 'Sidebar sections: list, create, rename, delete, reorder, and move chats or projects into them.',
        sharedReads: ['project_list', 'sidebar_read'],
    },
    'sidebar.project': {
        skill: 'sidebar-project',
        providedBy: 'desktop',
        coordinatorPreload: true,
        summary: "Sidebar projects: list, create, rename, remove, and archive a project's chats.",
        sharedReads: ['sidebar_read'],
    },
    'sidebar.view': {
        skill: 'sidebar-view',
        providedBy: 'desktop',
        summary: 'The whole sidebar view: read the session tree, pin chats, projects and Agents, reorder the pinned area.',
    },
    'session.manage': {
        skill: 'session-manage',
        providedBy: 'mavis',
        coordinatorPreload: true,
        summary: 'Chats themselves: list, read, rename, fork and open conversations.',
    },
    'session.dispatch': {
        skill: 'session-dispatch',
        providedBy: 'mavis',
        summary: 'Starting, continuing, interrupting and waiting on other conversations.',
        sharedReads: ['session_list', 'session_messages'],
    },
    panel: {
        skill: 'panel-manage',
        providedBy: 'desktop',
        summary: 'The right-hand panel: open a file or the review view.',
    },
    app: {
        skill: 'app-manage',
        providedBy: 'desktop',
        summary: 'Plugins and the app itself: usage, plugin list, enable or disable, uninstall, update check.',
    },
    agent: {
        skill: 'agent-manage',
        providedBy: 'mavis',
        summary: 'Agents: list, read, create, update and delete.',
    },
    mcp: {
        skill: 'mcp-manage',
        providedBy: 'mavis',
        summary: 'MCP servers: list, read, create, update and delete.',
    },
    cron: {
        skill: 'cron-manage',
        providedBy: 'mavis-cron',
        summary: 'Scheduled tasks: create, read, update and delete.',
    },
    memory: {
        skill: 'memory-manage',
        providedBy: 'memory',
        summary: 'Memory: search, read and add notes.',
    },
    website: {
        skill: 'website-manage',
        providedBy: 'website',
        // The two Skills that already taught deploying and editing a deployed site
        // keep working: loading either one unlocks the same tools.
        unlockSkills: ['deploy-website', 'edit-deployed-website'],
        summary: 'Hosted websites: deploy or update a site, inspect its state, manage its custom domains, read traffic, and unpublish, republish or delete it.',
    },
    'bunny.task': {
        skill: 'bunny-task',
        providedBy: 'desktop',
        coordinatorOnly: true,
        summary: "The coordinator's own task spaces and task model: list, read, create and update a space, read and write its context.md, and list or set the task model.",
    },
};
/**
 * Every builtin tool name, grouped by the namespace that owns it. The gate,
 * the host append, `tool_search` and the mavis capability switch
 * (`MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES`) all read the same rows, so adding
 * a tool is one edit here plus its `namespace` field.
 *
 * Groups still without tools list none; their Skill and search entry exist so
 * the framework is complete before the tools land.
 */
export const BUILTIN_NAMESPACE_TOOL_NAMES = {
    'sidebar.section': [
        'section_list',
        'section_create',
        'section_rename',
        'section_delete',
        'section_move_session',
        'section_move_project',
        'section_reorder',
    ],
    'sidebar.project': [
        'project_list',
        'project_archive_sessions',
        'project_create',
        'project_rename',
        'project_remove',
    ],
    'sidebar.view': [
        'sidebar_read',
        'sidebar_pin',
        'pinned_reorder',
        'session_mark_read',
        'sidebar_preferences_update',
    ],
    'session.manage': [
        'session_list',
        'session_get',
        'session_update',
        'session_messages',
        'session_open',
        'session_fork',
    ],
    'session.dispatch': ['session_create', 'session_send', 'session_interrupt', 'session_wait'],
    panel: ['panel_open_file', 'panel_open_review'],
    app: ['usage_get', 'app_update_check', 'plugin_list', 'plugin_set_enabled', 'plugin_uninstall'],
    agent: ['agent_list', 'agent_get', 'agent_create', 'agent_update', 'agent_delete'],
    mcp: [
        'mcp_server_list',
        'mcp_server_get',
        'mcp_server_create',
        'mcp_server_update',
        'mcp_server_delete',
    ],
    cron: ['cron_create', 'cron_read', 'cron_update', 'cron_delete'],
    website: [
        'website_deploy',
        'website_read',
        'website_domain',
        'website_traffic',
        'website_lifecycle',
    ],
    // The memory tools carry namespace 'memory' on their definitions but are
    // listed nowhere here: this table is also the mavis capability switch, and
    // memory is owned by its own feature, not by mavis.
    memory: [],
    // The coordinator's own task-space tools are the same: they belong to the
    // coordinator, not to mavis, so the switch and the coordinator allowlist that
    // both read this table leave them alone.
    'bunny.task': [],
};
/**
 * Flat list of every namespaced builtin tool, in namespace order. This is the
 * full set the Skill gate, `tool_search`, the host append and the metric
 * registry read; it says nothing about the mavis switch.
 */
export const BUILTIN_NAMESPACED_TOOL_NAMES = Object.values(BUILTIN_NAMESPACE_TOOL_NAMES).flat();
/**
 * The `providedBy` values whose tools exist only while `features.mavis` is on:
 * `PROVIDED_BY_AVAILABILITY` requires `mavisEnabled` for each of them.
 */
const MAVIS_CAPABILITY_PROVIDED_BY = new Set([
    'mavis',
    'mavis-cron',
    'desktop',
]);
/**
 * Flat list of the namespaced builtin tools the mavis capability switch owns,
 * in namespace order — the list `MAVIS_CAPABILITY_TOOL_NAMES` spreads.
 *
 * `website` is deliberately absent: its `providedBy` is `website`, which
 * follows `websiteToolsAvailable` alone, so a CLI or TUI Turn with mavis off
 * and a built-in subagent's task child keep the website tools instead of
 * losing them to a switch that never owned them. Every other group keeps the
 * behaviour it had.
 */
export const MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES = Object.keys(BUILTIN_NAMESPACE_TOOL_NAMES)
    .filter((namespace) => {
    const providedBy = entryFor(namespace)?.providedBy;
    return providedBy !== undefined && MAVIS_CAPABILITY_PROVIDED_BY.has(providedBy);
})
    .flatMap((namespace) => BUILTIN_NAMESPACE_TOOL_NAMES[namespace]);
/**
 * Namespaced tools that load by default and are therefore not mavis-capability
 * tools: they stay in the per-turn list, the Skill gate (on-demand tools only)
 * never stands in front of them, and the mavis switch does not own them.
 *
 * Listed here only so `memory` counts as a namespace with tools — its Skill is
 * offered whenever the memory tools are, whatever the mavis switch says.
 */
export const DEFAULT_LOADED_NAMESPACE_TOOL_NAMES = {
    memory: ['memory', 'memories_search', 'memories_read', 'memories_add_ad_hoc_note'],
    // Always loaded, never gated, and reached without reading the Skill first:
    // these are the coordinator's own vocabulary, like its assignment tools.
    'bunny.task': [
        'bunny_task_space_list',
        'bunny_task_space_get',
        'bunny_task_space_create',
        'bunny_task_space_update',
        'bunny_task_space_delete',
        'bunny_task_space_merge',
        'bunny_task_space_split',
        'bunny_task_space_move_task',
        'bunny_task_space_link_session',
        'bunny_task_space_unlink_session',
        'bunny_task_space_ledger_read',
        'bunny_task_space_context_read',
        'bunny_task_space_context_write',
        'bunny_task_model_list',
        'bunny_task_model_set',
    ],
};
/**
 * Namespaced tools a PTC Turn keeps inline and calls at the top level, by their
 * own name: no `mcp_invoke` hop and no `run_code` program.
 *
 * `session_send` starts or continues another conversation's Turn. The v8 pilot
 * kept `task` and `task_append` inside run_code only; the evals delegated
 * clearly less and never continued a delegated Session, with no score gain, so
 * v9 put the spawn and continue calls back at the top level. This is the same
 * decision for the namespaced tool that replaced the `session send` command.
 * The rest of `session.dispatch` stays where it is: `session_create` is a spawn
 * the model still makes from a program, and `session_interrupt` and
 * `session_wait` are ordinary reads and writes of a program.
 *
 * The definitions keep `loading: 'on_demand'`, so the Skill gate, the appended
 * "Tools unlocked by this Skill" block and the deferred catalog all still treat
 * these as managed namespaced tools; only the Turn's loading plan keeps them
 * inline (`ToolLoadingCatalogOptions.inlineOnDemandToolNames`).
 */
export const PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES = [
    'session_send',
    // Publishing is a public write the user confirms, and a PTC Turn calls it at
    // the top level today. Keeping it inline preserves that call form now that it
    // loads on demand; its Skill gate is unchanged.
    'website_deploy',
];
/** Whether a tool name is one a PTC Turn calls at the top level. */
export function isPtcTopLevelNamespacedToolName(name) {
    return PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES.includes(name);
}
/** Whether a namespace has at least one tool that can be registered at all. */
function namespaceHasTools(namespace) {
    return (BUILTIN_NAMESPACE_TOOL_NAMES[namespace].length > 0 ||
        (DEFAULT_LOADED_NAMESPACE_TOOL_NAMES[namespace]?.length ?? 0) > 0);
}
/** The Turn facts each `providedBy` capability is decided by. */
const PROVIDED_BY_AVAILABILITY = {
    memory: (input) => input.memoryToolsAvailable,
    website: (input) => input.websiteToolsAvailable === true,
    desktop: (input) => input.mavisEnabled && input.desktopToolsAvailable,
    'mavis-cron': (input) => input.mavisEnabled && input.cronToolsAvailable,
    mavis: (input) => input.mavisEnabled,
};
export function availableBuiltinToolNamespaces(input) {
    const disabled = toDisabledSkillSet(input.disabledSkillNames);
    return Object.keys(BUILTIN_TOOL_NAMESPACES).filter((namespace) => {
        const entry = entryFor(namespace);
        if (entry === undefined)
            return false;
        return (namespaceHasTools(namespace) &&
            !disabled.has(normalizeSkillKey(entry.skill)) &&
            (entry.coordinatorOnly !== true || input.coordinator) &&
            PROVIDED_BY_AVAILABILITY[entry.providedBy](input));
    });
}
const NAMESPACE_BY_TOOL_NAME = new Map(Object.entries(BUILTIN_NAMESPACE_TOOL_NAMES).flatMap(([namespace, names]) => names.map((name) => [name, namespace])));
/** Whether a string is one of the registered namespaces; used to bound metric labels. */
export function isBuiltinToolNamespace(value) {
    return Object.hasOwn(BUILTIN_TOOL_NAMESPACES, value);
}
/**
 * Metric label of a namespace: registry label values are snake_case, so a
 * dotted wire name is reported with its dot written as an underscore. The
 * registry enum is `NAMESPACE_METRIC_LABELS` in
 * @mavis/shared/local-runtime-logging/metric-registry; `satisfies` keeps this
 * map complete when a namespace is added.
 */
export const NAMESPACE_METRIC_LABELS = {
    'sidebar.section': 'sidebar_section',
    'sidebar.project': 'sidebar_project',
    'sidebar.view': 'sidebar_view',
    'session.manage': 'session_manage',
    'session.dispatch': 'session_dispatch',
    panel: 'panel',
    app: 'app',
    agent: 'agent',
    mcp: 'mcp',
    cron: 'cron',
    memory: 'memory',
    'bunny.task': 'bunny_task',
    website: 'website',
};
/**
 * The `namespace` metric label of a wire namespace name. Every namespaced-tool
 * metric reports through this one map, so none carries a copy of its own.
 */
export function namespaceMetricLabel(namespace) {
    return namespace !== undefined && isBuiltinToolNamespace(namespace)
        ? NAMESPACE_METRIC_LABELS[namespace]
        : 'other';
}
/** The namespace that owns a builtin tool name; undefined for every other name. */
export function namespaceForToolName(name) {
    return NAMESPACE_BY_TOOL_NAME.get(name);
}
/** The Skill bound to a namespace, or undefined when the namespace is unknown. */
export function skillForNamespace(namespace) {
    return entryFor(namespace)?.skill;
}
/**
 * Every Skill whose receipt unlocks a namespace's tools: the bound one plus its
 * `unlockSkills`, in registry order. The bound Skill is first, so a hint that
 * names one Skill names the namespace's own.
 */
export function skillsForNamespace(namespace) {
    const entry = entryFor(namespace);
    if (entry === undefined)
        return [];
    return [entry.skill, ...(entry.unlockSkills ?? [])];
}
/**
 * Every Skill name that unlocks any builtin tool namespace (each namespace's own
 * `skill` plus its `unlockSkills`), deduplicated in registry order.
 */
export function allNamespaceUnlockSkillNames() {
    const names = new Set();
    for (const namespace of Object.keys(BUILTIN_TOOL_NAMESPACES)) {
        for (const skill of skillsForNamespace(namespace)) {
            names.add(skill);
        }
    }
    return [...names];
}
/**
 * The namespaces a Skill unlocks, in registry order: the one bound to it, plus
 * every namespace that lists it in `unlockSkills`. Empty for a Skill that owns
 * no namespace.
 */
export function namespacesForSkill(skill) {
    return Object.keys(BUILTIN_TOOL_NAMESPACES).filter((namespace) => skillsForNamespace(namespace).includes(skill));
}
/** The read tools another namespace's Skill also unlocks; empty when none. */
export function sharedReadsForNamespace(namespace) {
    return entryFor(namespace)?.sharedReads ?? [];
}
/** The one line shown for a namespace in the tool_search description. */
export function summaryForNamespace(namespace) {
    return entryFor(namespace)?.summary;
}
/** The namespace a Skill name belongs to; undefined for a Skill without one. */
export function namespaceForSkill(skill) {
    const match = Object.entries(BUILTIN_TOOL_NAMESPACES).find(([, entry]) => entry.skill === skill);
    return match?.[0];
}
/**
 * The on-demand namespaced tools a trusted coordinator (Bunny) may see and
 * call: the reads the two Skills its first Turn preloads (`coordinatorPreload`)
 * unlock. They stand for the `project list` and read-only `session` commands
 * its former mavis whitelist listed.
 *
 * This is an allowlist on purpose. Every other namespaced tool, including any
 * tool a namespace gains later, is hidden from the coordinator — its deferred
 * catalog, `tool_search`, Skill catalog, run_code `tools.*` and
 * `mcp_invoke` all lose it — and refused if it is called anyway. Most of them
 * are the user's own actions or its assignment tools' job, and the rest were
 * never the coordinator's.
 */
export const COORDINATOR_ON_DEMAND_TOOL_NAMES = [
    'project_list',
    'session_list',
    'session_get',
    'session_messages',
];
/**
 * The cron group, which a coordinator loads by default as its own scheduling
 * tools (`shapeCoordinatorTools`), so the on-demand allowlist does not govern
 * it. Named one by one, so a tool the group gains later stays hidden too.
 */
const COORDINATOR_DEFAULT_LOADED_TOOL_NAMES = [
    'cron_create',
    'cron_read',
    'cron_update',
    'cron_delete',
    'self_reminder',
];
const COORDINATOR_VISIBLE_TOOL_NAMES = new Set([
    ...COORDINATOR_ON_DEMAND_TOOL_NAMES,
    ...COORDINATOR_DEFAULT_LOADED_TOOL_NAMES,
]);
/**
 * Whether a trusted coordinator must not see or call a builtin tool: true for
 * every namespaced tool outside its allowlist, false for every other name. The
 * tool filter, the Skill gate and the executor guard all read this one rule.
 */
export function isCoordinatorHiddenToolName(name) {
    return namespaceForToolName(name) !== undefined && !COORDINATOR_VISIBLE_TOOL_NAMES.has(name);
}
/**
 * The namespaces a trusted coordinator owns no tool of, in registry order: its
 * Skill would only teach tools it cannot call. A namespace that registers no
 * mavis-capability tool here (memory) is not one of them.
 */
export function coordinatorHiddenNamespaces() {
    return Object.keys(BUILTIN_TOOL_NAMESPACES).filter((namespace) => {
        const names = BUILTIN_NAMESPACE_TOOL_NAMES[namespace];
        return names.length > 0 && names.every(isCoordinatorHiddenToolName);
    });
}
/** Every namespaced tool a trusted coordinator must not see or call, in registry order. */
export function coordinatorHiddenToolNames() {
    return BUILTIN_NAMESPACED_TOOL_NAMES.filter(isCoordinatorHiddenToolName);
}
/**
 * The Skills a trusted coordinator's first Turn preloads, in registry order:
 * every namespace marked `coordinatorPreload` that owns one of `toolNames`.
 *
 * The names are this Turn's own tools, so a namespace this Runtime does not
 * provide contributes nothing — which is what keeps `sidebar-project`, a
 * desktop-only group, out of a CLI coordinator's preload.
 */
export function coordinatorPreloadSkillNames(toolNames) {
    const present = new Set(toolNames.map((name) => namespaceForToolName(name)));
    return Object.keys(BUILTIN_TOOL_NAMESPACES)
        .filter((namespace) => present.has(namespace))
        .filter((namespace) => entryFor(namespace)?.coordinatorPreload === true)
        .map((namespace) => BUILTIN_TOOL_NAMESPACES[namespace].skill);
}
/**
 * The namespaces whose Skill receipt unlocks a tool: its own namespace, plus
 * every namespace that lists it in `sharedReads`.
 */
export function namespacesUnlockingToolName(name) {
    const own = namespaceForToolName(name);
    const shared = Object.keys(BUILTIN_TOOL_NAMESPACES).filter((namespace) => entryFor(namespace)?.sharedReads?.includes(name) === true);
    return [...new Set([...(own ? [own] : []), ...shared])];
}
function normalizeSkillKey(name) {
    return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
function toDisabledSkillSet(disabledSkillNames) {
    if (!disabledSkillNames)
        return new Set();
    const normalized = new Set();
    for (const name of disabledSkillNames) {
        const key = normalizeSkillKey(name);
        if (key)
            normalized.add(key);
    }
    return normalized;
}
/** Whether a Skill name is listed among the Turn's disabled builtin Skills. */
export function isBuiltinSkillDisabled(skill, disabledSkillNames) {
    if (skill === undefined || !disabledSkillNames)
        return false;
    return toDisabledSkillSet(disabledSkillNames).has(normalizeSkillKey(skill));
}
/**
 * Builtin namespaces whose Skill can actually unlock `name` on this Turn:
 * excludes coordinator-hidden namespaces on a coordinator Turn and namespaces
 * whose bound Skill is disabled.
 */
export function enabledUnlockingNamespacesForTool(name, options = {}) {
    const disabled = toDisabledSkillSet(options.disabledSkillNames);
    const hiddenForCoordinator = options.coordinator === true ? new Set(coordinatorHiddenNamespaces()) : undefined;
    const own = options.namespace !== undefined && isBuiltinToolNamespace(options.namespace)
        ? [options.namespace]
        : [];
    const candidates = [...new Set([...own, ...namespacesUnlockingToolName(name)])];
    return candidates.filter((namespace) => {
        if (hiddenForCoordinator?.has(namespace))
            return false;
        const skills = skillsForNamespace(namespace);
        // A namespace stays unlockable while any Skill that unlocks it is enabled.
        return skills.length > 0 && skills.some((skill) => !disabled.has(normalizeSkillKey(skill)));
    });
}
/**
 * True when `def` is a Skill-gated on-demand builtin namespace tool and every
 * builtin Skill that can unlock it on this Turn is disabled. Default-loaded
 * tools (such as `self_reminder`, `memory` and a coordinator's inline Cron
 * tools) and unbound test namespaces are never dropped here.
 */
export function isNamespacedOnDemandToolDisabledBySkills(def, options = {}) {
    if (def.namespace === undefined || def.loading !== 'on_demand')
        return false;
    if (options.coordinator === true && COORDINATOR_DEFAULT_LOADED_TOOL_NAMES.includes(def.name)) {
        return false;
    }
    const disabled = toDisabledSkillSet(options.disabledSkillNames);
    if (disabled.size === 0)
        return false;
    const allUnlocking = enabledUnlockingNamespacesForTool(def.name, { namespace: def.namespace });
    if (allUnlocking.length === 0)
        return false;
    return (enabledUnlockingNamespacesForTool(def.name, {
        namespace: def.namespace,
        coordinator: options.coordinator,
        disabledSkillNames: disabled,
    }).length === 0);
}
function entryFor(namespace) {
    return BUILTIN_TOOL_NAMESPACES[namespace];
}
//# sourceMappingURL=builtin-tool-namespaces.js.map