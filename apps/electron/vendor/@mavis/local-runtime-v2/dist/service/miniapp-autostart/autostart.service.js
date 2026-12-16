import { deletePreferenceValue, readPreferenceValue, upsertPreferenceValue, } from '../../infra/db/preference-values.js';
import { MINIAPP_AUTOSTART_PREFERENCE_KEY, MiniAppAutostartError, } from './contracts.js';
/**
 * The switches persist in the preference table. A switch of a disabled plugin stays stored but
 * does not count against the device limit until the plugin is available again.
 */
export class MiniAppAutostartStore {
    db;
    ports;
    constructor(db, ports) {
        this.db = db;
        this.ports = ports;
    }
    async get(pluginId) {
        return {
            pluginId,
            enabled: this.list().includes(pluginId),
            limit: this.ports.capacityLimit(),
        };
    }
    async set(input) {
        const available = await this.ports.listAvailableIds();
        if (!available.includes(input.pluginId)) {
            throw new MiniAppAutostartError('NOT_FOUND', `Mini App ${input.pluginId} is not installed`);
        }
        const current = this.list();
        if (input.enabled && !current.includes(input.pluginId)) {
            const availableSet = new Set(available);
            const limit = this.ports.capacityLimit();
            if (current.filter((id) => availableSet.has(id)).length >= limit) {
                throw new MiniAppAutostartError('LIMIT_REACHED', `At most ${limit} Mini Apps can start with the App`);
            }
            this.write([...current, input.pluginId]);
        }
        else if (!input.enabled && current.includes(input.pluginId)) {
            this.write(current.filter((id) => id !== input.pluginId));
        }
        return this.get(input.pluginId);
    }
    async listEnabledAvailable() {
        if (!this.ports.isAccountReady())
            return undefined;
        if (this.list().length === 0)
            return [];
        const availableSet = new Set(await this.ports.listAvailableIds());
        // Re-read after the await: a switch turned off or forgotten in the meantime is off.
        return this.list().filter((id) => availableSet.has(id));
    }
    forget(pluginId) {
        const current = this.list();
        if (current.includes(pluginId))
            this.write(current.filter((id) => id !== pluginId));
    }
    list() {
        const value = readPreferenceValue(this.db, MINIAPP_AUTOSTART_PREFERENCE_KEY);
        if (!Array.isArray(value))
            return [];
        const result = [];
        for (const item of value) {
            if (typeof item === 'string' && item && !result.includes(item))
                result.push(item);
        }
        return result;
    }
    write(pluginIds) {
        if (pluginIds.length === 0)
            deletePreferenceValue(this.db, MINIAPP_AUTOSTART_PREFERENCE_KEY);
        else
            upsertPreferenceValue(this.db, MINIAPP_AUTOSTART_PREFERENCE_KEY, pluginIds);
    }
}
//# sourceMappingURL=autostart.service.js.map