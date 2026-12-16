/** A write or a delivery the test fault failed. */
class BunnyInboxFaultError extends Error {
    name = 'BunnyInboxFaultError';
    code = 'bunny_inbox_test_fault';
}
/**
 * The fault hooks, or undefined in a production build or when no fault is configured at
 * startup. Once configured, every check reads the config again.
 */
export function resolveBunnyInboxFault(read, buildEnv) {
    if (buildEnv === 'prod' || !isObject(read()))
        return undefined;
    const current = () => {
        const value = read();
        return isObject(value) ? value : {};
    };
    let writesFailed = 0;
    return {
        beforeWrite: (type) => {
            const write = current().write;
            if (!isObject(write) || !matches(write.types, type))
                return;
            const fail = write.fail;
            const failing = fail === 'always' ||
                (typeof fail === 'number' && Number.isInteger(fail) && writesFailed < fail);
            if (!failing)
                return;
            writesFailed += 1;
            throw new BunnyInboxFaultError(`Bunny inbox test fault: writing ${type} fails`);
        },
        holds: (type) => {
            const hold = current().hold;
            return isObject(hold) && matches(hold.types, type);
        },
        stalls: (type) => {
            const stall = current().stall;
            return isObject(stall) && Array.isArray(stall.types) && stall.types.includes(type);
        },
        beforeDeliver: (type) => {
            const failing = current().throw;
            if (isObject(failing) && Array.isArray(failing.types) && failing.types.includes(type))
                throw new BunnyInboxFaultError(`Bunny inbox test fault: delivering ${type} fails`);
        },
        failsEntry: (type) => {
            const entry = current().entry;
            return isObject(entry) && matches(entry.types, type);
        },
    };
}
/** A missing type list matches every type. */
function matches(types, type) {
    return types === undefined || (Array.isArray(types) && types.includes(type));
}
function isObject(value) {
    return typeof value === 'object' && value !== null;
}
//# sourceMappingURL=faults.js.map