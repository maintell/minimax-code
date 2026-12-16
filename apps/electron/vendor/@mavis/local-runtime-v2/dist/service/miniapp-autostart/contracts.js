/** The `local_runtime_preferences` key holding the switched-on plugin ids, in switch-on order. */
export const MINIAPP_AUTOSTART_PREFERENCE_KEY = 'miniapp-autostart.v1';
/**
 * `NOT_FOUND`: no available Mini App has this id. `LIMIT_REACHED`: turning this switch on would
 * put more available Mini Apps on than the device allows.
 */
export class MiniAppAutostartError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'MiniAppAutostartError';
    }
}
//# sourceMappingURL=contracts.js.map