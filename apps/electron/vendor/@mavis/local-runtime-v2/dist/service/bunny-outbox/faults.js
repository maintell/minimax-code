/** A write or a hand-over the test fault failed. */
class BunnyOutboxFaultError extends Error {
    name = 'BunnyOutboxFaultError';
    code = 'bunny_outbox_test_fault';
}
/** The fault hooks, or undefined in a production build or when no fault is configured. */
export function resolveBunnyOutboxFault(read, buildEnv) {
    if (buildEnv === 'prod' || !isObject(read()))
        return undefined;
    let failed = 0;
    return {
        beforeWrite: (op, kind) => {
            const config = read();
            const write = isObject(config) ? config.write : undefined;
            if (!isObject(write) || !listed(write.kinds, kind) || !listed(write.ops, op))
                return;
            const fail = write.fail;
            const failing = fail === 'always' || (typeof fail === 'number' && Number.isInteger(fail) && failed < fail);
            if (!failing)
                return;
            failed += 1;
            throw new BunnyOutboxFaultError(`Bunny outbox test fault: ${op} of ${kind} fails`);
        },
        beforeHand: (kind) => {
            const config = read();
            const outlet = isObject(config) ? config.outlet : undefined;
            if (isObject(outlet) && listed(outlet.kinds, kind))
                throw new BunnyOutboxFaultError(`Bunny outbox test fault: handing ${kind} over fails`);
        },
    };
}
/** A missing list names everything. */
function listed(values, value) {
    return values === undefined || (Array.isArray(values) && values.includes(value));
}
function isObject(value) {
    return typeof value === 'object' && value !== null;
}
//# sourceMappingURL=faults.js.map