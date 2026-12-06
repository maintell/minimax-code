/** Electron-private event that owns renderer JavaScript dialogs (alert/confirm/prompt). */
export let ELECTRON_RUN_DIALOG_EVENT = '-run-dialog';
/** Electron reports beforeunload here, not through `-run-dialog`; preventDefault leaves the page. */
export let ELECTRON_WILL_PREVENT_UNLOAD_EVENT = 'will-prevent-unload';
