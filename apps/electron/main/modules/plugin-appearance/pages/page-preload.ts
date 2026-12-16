/**
 * Preload of plugin page slots (boot screen, pet). Runs sandboxed with context isolation and
 * exposes only `window.mcodeAppearance`. A sandboxed preload cannot require local modules, so
 * channel names and method lists are written out here; `page-preload.test.ts` keeps them in
 * sync with `contract.ts`.
 *
 * Every method returns a promise; a failed call rejects with a plain object `{ code }` and the
 * page keeps running. `on*` methods return an unsubscribe function and throw an Error whose
 * message is `invalid_argument` when the callback is not a function.
 */
import { ipcRenderer, contextBridge } from "electron";
const CHANNELS = {
    init: 'plugin-appearance-page:init',
    call: 'plugin-appearance-page:call',
    event: 'plugin-appearance-page:event',
};
const SLOT_ARGUMENT_PREFIX = '--mcode-appearance-slot=';
const slotArgument = process.argv.find((argument) => argument.startsWith(SLOT_ARGUMENT_PREFIX));
const slot = slotArgument?.slice(SLOT_ARGUMENT_PREFIX.length) === 'boot' ? 'boot' : 'pet';
const state = { ready: false };
const listeners = {
    appearance: new Set(),
    progress: new Set(),
    ready: new Set(),
    sessions: new Set(),
};
function emit(name, value) {
    for (const listener of [...listeners[name]]) {
        try {
            listener(value);
        }
        catch (error) {
            console.error('[mcodeAppearance] listener failed', error);
        }
    }
}
function apply(name, value) {
    if (name === 'appearance')
        state.appearance = value;
    else if (name === 'progress')
        state.progress = value;
    else if (name === 'sessions')
        state.sessions = value;
    else if (name === 'ready') {
        if (state.ready)
            return;
        state.ready = true;
    }
    else
        return;
    emit(name, name === 'ready' ? undefined : value);
}
ipcRenderer.on(CHANNELS.event, (_event, name, value) => {
    if (typeof name === 'string')
        apply(name, value);
});
void ipcRenderer
    .invoke(CHANNELS.init)
    .then((payload) => {
    if (!payload || typeof payload !== 'object')
        return;
    const init = payload;
    if (state.appearance === undefined && init.appearance !== undefined) {
        state.appearance = init.appearance;
    }
    if (state.progress === undefined && init.progress !== undefined) {
        apply('progress', init.progress);
    }
    if (state.sessions === undefined && init.sessions !== undefined) {
        apply('sessions', init.sessions);
    }
    if (init.ready === true)
        apply('ready', true);
})
    .catch(() => undefined);
function rejectWith(code) {
    return Promise.reject({ code });
}
function isUserActivated() {
    const navigatorLike = globalThis
        .navigator;
    return navigatorLike?.userActivation?.isActive === true;
}
function call(method, args, userAction = false) {
    let request;
    try {
        request = ipcRenderer.invoke(CHANNELS.call, method, args, {
            userActivated: userAction ? isUserActivated() : false,
        });
    }
    catch {
        return rejectWith('invalid_argument');
    }
    return request.then((result) => {
        const value = result;
        if (value && value.ok === true)
            return value.value;
        const code = value?.code;
        return rejectWith(typeof code === 'string' ? code : 'host_error');
    }, () => rejectWith('invalid_argument'));
}
function subscribe(name, callback, replay) {
    // A thrown plain object does not cross the context bridge; an Error arrives with its message.
    if (typeof callback !== 'function')
        throw new Error('invalid_argument');
    const listener = callback;
    listeners[name].add(listener);
    const current = replay?.();
    if (current?.has) {
        queueMicrotask(() => {
            if (!listeners[name].has(listener))
                return;
            try {
                listener(current.value);
            }
            catch (error) {
                console.error('[mcodeAppearance] listener failed', error);
            }
        });
    }
    return () => {
        listeners[name].delete(listener);
    };
}
const common = {
    getSettings: () => call('getSettings', []),
    getAppearance: () => call('getAppearance', []),
    onAppearanceChanged: (callback) => subscribe('appearance', callback),
};
const boot = {
    ...common,
    onProgress: (callback) => subscribe('progress', callback, () => ({
        has: state.progress !== undefined,
        value: state.progress,
    })),
    onReady: (callback) => subscribe('ready', callback, () => ({ has: state.ready, value: undefined })),
    dismiss: () => call('dismiss', []),
};
const pet = {
    ...common,
    getSessions: () => call('getSessions', []),
    onSessionsChanged: (callback) => subscribe('sessions', callback),
    setClickThrough: (enabled) => call('setClickThrough', [enabled]),
    moveTo: (x, y) => call('moveTo', [x, y]),
    resize: (width, height) => call('resize', [width, height]),
    showMenu: (items) => call('showMenu', [items]),
    openMainWindow: () => call('openMainWindow', [], true),
    openSession: (sessionId) => call('openSession', [sessionId], true),
    openSettings: () => call('openSettings', [], true),
    fillDraft: (text) => call('fillDraft', [text], true),
};
contextBridge.exposeInMainWorld('mcodeAppearance', Object.freeze(slot === 'boot' ? boot : pet));
