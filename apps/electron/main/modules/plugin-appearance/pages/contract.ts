/**
 * Bridge contract of plugin page slots (spec 3.4, 4.2, 5.6, 5.7). The page preload exposes
 * exactly these methods on `window.mcodeAppearance`; it duplicates the lists because a sandboxed
 * preload cannot require local modules (a test keeps both in sync).
 */
export let PAGE_COMMON_METHODS = ['getSettings', 'getAppearance', 'onAppearanceChanged'];
export let BOOT_PAGE_METHODS = [
    ...PAGE_COMMON_METHODS,
    'onProgress',
    'onReady',
    'dismiss',
];
export let PET_PAGE_METHODS = [
    ...PAGE_COMMON_METHODS,
    'getSessions',
    'onSessionsChanged',
    'setClickThrough',
    'moveTo',
    'resize',
    'showMenu',
    'openMainWindow',
    'openSession',
    'openSettings',
    'fillDraft',
];
export let PAGE_SLOT_ARGUMENT_PREFIX = '--mcode-appearance-slot=';
export let PAGE_CHANNELS = {
    init: 'plugin-appearance-page:init',
    call: 'plugin-appearance-page:call',
    event: 'plugin-appearance-page:event',
};
export class PageBridgeError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
        this.name = 'PageBridgeError';
    }
}

