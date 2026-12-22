/**
 * Runtime KV key that holds the whole desktop sidebar sections state. The
 * renderer used to own this in localStorage; it now reads and writes this one
 * copy so the sidebar UI and the Agent `sidebar.section` tools never disagree.
 */
export const SIDEBAR_SECTIONS_PREFERENCE_KEY = 'sidebar-sections';
/**
 * Completion marker for the one-time import of the renderer's localStorage
 * copy. It lives in the same per-data-directory KV table, so every data
 * directory imports once and then keeps its own sections.
 */
export const SIDEBAR_SECTIONS_IMPORTED_PREFERENCE_KEY = 'sidebar-sections-imported';
export const SIDEBAR_SECTION_NAME_MAX_LENGTH = 30;
/** Block id of 置顶 inside `blockOrder`; section ids are `sec_*`, so it never collides. */
export const SIDEBAR_PINNED_BLOCK_ID = 'pinned';
/** Block id of the 项目 list inside `blockOrder`; section ids are `sec_*`, so it never collides. */
export const SIDEBAR_PROJECTS_BLOCK_ID = 'projects';
/** Block id of the separate 最近任务 block inside `blockOrder`. */
export const SIDEBAR_RECENT_BLOCK_ID = 'recent';
/** The sortable built-in blocks, in the order they take when nothing is recorded. */
export const SIDEBAR_BUILTIN_BLOCK_IDS = [
    SIDEBAR_PROJECTS_BLOCK_ID,
    SIDEBAR_RECENT_BLOCK_ID,
];
//# sourceMappingURL=contracts.js.map