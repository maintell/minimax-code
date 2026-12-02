export class CallbackDispatch {
    deps;
    subscriptions = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    /** Under the calling Invocation as it is; each change runs in an Invocation of its own. */
    subscribe(invocation, callbackId) {
        const { activation, breakerKey, slot, identity } = invocation;
        const key = `${slot.key}#${slot.generation}:${callbackId}`;
        const unsubscribe = this.deps.subscribeStore(identity, (change) => {
            this.deps.background(this.run({
                realmKey: activation.realmKey,
                sessionId: activation.input.sessionId,
                callbackId,
                breakerKey,
                kind: 'store-change',
                args: [{ key: change.key, value: change.value ?? null }],
            }));
        });
        this.subscriptions.set(key, {
            realmKey: activation.realmKey,
            sessionId: activation.input.sessionId,
            unsubscribe,
        });
    }
    drop(match) {
        for (const [key, subscription] of [...this.subscriptions]) {
            if (!match(subscription))
                continue;
            this.subscriptions.delete(key);
            subscription.unsubscribe();
        }
    }
    orphanNotify(slot, method, args) {
        if (method !== 'store.unsubscribe' || typeof args[0] !== 'number')
            return;
        const key = `${slot.key}#${slot.generation}:${args[0]}`;
        const subscription = this.subscriptions.get(key);
        if (subscription)
            this.drop((candidate) => candidate === subscription);
    }
    fire(message) {
        this.deps.background(this.run({ ...message, kind: 'clock' }));
    }
    async run(job) {
        const pluginId = job.realmKey.slice(0, job.realmKey.lastIndexOf('@'));
        const activation = this.deps.activation(job.sessionId, pluginId);
        if (!activation ||
            activation.realmKey !== job.realmKey ||
            this.deps.ledger.isRealmDisabled(job.realmKey)) {
            this.deps.diagnose({
                code: 'ACTIVATION_RETIRED',
                message: `${job.kind} callback of a retired activation`,
                pluginId,
                sessionId: job.sessionId,
            });
            this.deps.retired(job.realmKey, job.sessionId);
            return;
        }
        if (this.deps.ledger.isHookDisabled(job.breakerKey))
            return;
        await this.deps.run({
            activation,
            kind: job.kind,
            breakerKey: job.breakerKey,
            target: { type: 'callback', id: job.callbackId },
            args: job.args,
        });
    }
}
//# sourceMappingURL=callbacks.js.map