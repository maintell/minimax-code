import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import { incrementMetric, } from '@mavis/shared/local-runtime-logging/metric-registry';
import { createCommonConfigStore } from '../common-config-store.js';
import { COMPACTION_DEFAULT_MODEL_CONFIG_KEY, parseCompactionDefaultModel, } from './config.js';
const APPLIED_MESSAGE = 'Compaction default model first write settled';
const DECIDE_FAILED_MESSAGE = 'Compaction default model cohort could not be decided';
const APPLY_FAILED_MESSAGE = 'Compaction default model first write failed; it will be retried';
const INVALID_MESSAGE = 'Compaction default model config is unusable; it will be retried';
/**
 * Writes the Apollo-configured compaction model into `config.yaml` exactly once, and only on a
 * device that had never been used. Desktop is the only host that fetches Apollo and can act on
 * the answer, so every other owner leaves the device undecided rather than spending its single
 * first write on a run that could not carry it out.
 */
export function createCompactionDefaultModelService(options) {
    const log = options.logger ?? runtimeLogger;
    const nowMs = options.nowMs ?? Date.now;
    const appVersion = options.appVersion ?? '';
    const createStore = options.createStore ?? createCommonConfigStore;
    let store;
    let closed = false;
    let applying;
    const queue = createWriteQueue();
    const closeStore = () => {
        store?.close();
        store = undefined;
    };
    const warn = (event, reason, message) => {
        log.warn({ event, reason }, message);
    };
    const fallback = () => ({ nowMs: nowMs(), appVersion });
    /** Ends this device's single chance; false keeps the store open so the next refresh retries. */
    const settle = (patch, result, fields = {}) => {
        try {
            options.cohortStore.markApplied(patch, fallback());
        }
        catch (error) {
            warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
            return false;
        }
        log.info({ event: 'compaction_default_model_applied', result, ...fields }, APPLIED_MESSAGE);
        // Observation must not change what the first write did: incrementMetric is a no-op without a
        // sink and contains a throwing one.
        incrementMetric(options.metrics, 'compaction_default_model_apply_total', 1, { result });
        return true;
    };
    const settleUserSave = () => settleUserSaveFor({
        cohortStore: options.cohortStore,
        fallback,
        closeStore,
        warn,
        settleFirst: (patch) => settle(patch, 'skipped_user_configured'),
    });
    const runUserWrite = (operation) => queue.enqueue(async () => {
        const result = await operation();
        settleUserSave();
        return result;
    });
    const decideCohort = () => {
        let stored;
        let used;
        try {
            stored = options.cohortStore.read();
            if (isDecided(stored))
                return 'decided';
            // An earlier launch already recorded this device as new: a Session created while Apollo was
            // unreachable must not spend its single write. A model the user saved meanwhile is settled
            // by `runApply` as `skipped_user_configured`.
            if (isPendingNew(stored))
                return 'new';
            used =
                options.cohortStore.hasSessions() || options.readCurrentCompactionModel() !== undefined;
            const decidedAt = nowMs();
            if (used) {
                options.cohortStore.writeIfAbsent({
                    cohort: 'existing',
                    decidedAt,
                    appVersion,
                    applied: true,
                    appliedResult: 'existing',
                });
            }
            else {
                options.cohortStore.writeIfAbsent({ cohort: 'new', decidedAt, appVersion });
            }
        }
        catch (error) {
            warn('compaction_default_model_decide_failed', failureReason(error), DECIDE_FAILED_MESSAGE);
            return 'failed';
        }
        return used ? 'existing' : 'new';
    };
    const start = () => {
        if (closed || options.runtimeOwnerKind !== 'electron')
            return;
        const decision = decideCohort();
        if (decision === 'existing') {
            log.info({ event: 'compaction_default_model_applied', result: 'skipped_existing' }, APPLIED_MESSAGE);
            incrementMetric(options.metrics, 'compaction_default_model_apply_total', 1, {
                result: 'skipped_existing',
            });
            return;
        }
        if (decision !== 'new')
            return;
        store = createStore({
            keys: [COMPACTION_DEFAULT_MODEL_CONFIG_KEY],
            onRefresh: (values) => void applyRefresh(values),
        });
        store.start();
    };
    /**
     * Reads what the first write depends on. `undefined` ends this attempt without spending the
     * device's single chance: an earlier launch already settled it (the store is closed), or a read
     * threw and the next refresh retries.
     */
    const readBeforeApply = () => {
        try {
            if (isDecided(options.cohortStore.read())) {
                closeStore();
                return undefined;
            }
            return { current: options.readCurrentCompactionModel() };
        }
        catch (error) {
            warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
            return undefined;
        }
    };
    /** The enabled answer: write the model, then end this device's single chance. */
    const applyEnabled = async (parsed) => {
        try {
            await options.writeCompactionModel(parsed.choice);
        }
        catch (error) {
            warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
            return;
        }
        const written = settle({
            appliedResult: 'written',
            ...(parsed.version ? { appliedVersion: parsed.version } : {}),
            appliedModel: parsed.choice.model,
        }, 'written', { version: parsed.version, model: parsed.choice.model, effort: parsed.effortLabel });
        if (written)
            closeStore();
    };
    const runApplyOnce = async (values) => {
        try {
            await runApply(values);
        }
        finally {
            applying = undefined;
        }
    };
    const applyRefresh = (values) => {
        if (applying !== undefined)
            return applying;
        applying = queue.enqueue(() => runApplyOnce(values));
        return applying;
    };
    const runApply = async (values) => {
        if (closed) {
            closeStore();
            return;
        }
        const before = readBeforeApply();
        if (before === undefined)
            return;
        // The user picked a model (or Auto) before Apollo answered: their choice wins for good.
        if (before.current !== undefined) {
            if (settle({ appliedResult: 'user_configured' }, 'skipped_user_configured'))
                closeStore();
            return;
        }
        const parsed = parseCompactionDefaultModel(configValue(values));
        if (parsed.kind === 'invalid') {
            log.warn({ event: 'compaction_default_model_invalid', reason: parsed.reason }, INVALID_MESSAGE);
            return;
        }
        if (parsed.kind !== 'enabled') {
            if (settleSkipped(parsed.kind, parsed.kind === 'disabled' ? parsed.version : '')) {
                closeStore();
            }
            return;
        }
        await applyEnabled(parsed);
    };
    const settleSkipped = (kind, version) => settle({
        appliedResult: kind,
        ...(kind === 'disabled' && version ? { appliedVersion: version } : {}),
    }, kind === 'absent' ? 'skipped_absent' : 'skipped_disabled', { version });
    return {
        start,
        notifyUserConfigured: () => {
            settleUserSave();
        },
        runUserWrite,
        close: async () => {
            closed = true;
            closeStore();
            // A write already in flight still has to reach its SQLite settlement before the runtime
            // closes the database; the queue resolves once every queued write did.
            await queue.drain();
        },
    };
}
function failureReason(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * One serial chain for every write that touches `config.yaml` and the cohort record, so
 * Apollo's first write and the settings row's own save can never interleave. The chain only
 * ever resolves: a failed write rejects its own caller and still lets the next one run.
 */
function createWriteQueue() {
    let tail = Promise.resolve();
    const enqueue = async (operation) => {
        const previous = tail;
        let release = () => undefined;
        tail = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        }
        finally {
            release();
        }
    };
    return { enqueue, drain: () => tail };
}
/**
 * A saved choice — Auto included — ends Apollo's chance for good. A device that already
 * settled is only marked: its first settlement is never logged or counted a second time.
 */
function settleUserSaveFor(input) {
    input.closeStore();
    const markOverridden = () => {
        try {
            input.cohortStore.markUserOverridden(input.fallback());
        }
        catch (error) {
            input.warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
        }
    };
    let stored;
    try {
        stored = input.cohortStore.read();
    }
    catch (error) {
        input.warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
        // A record that cannot be read is no proof the first write settled; persisting the user's
        // choice without a metric keeps the settlement idempotent either way.
        markOverridden();
        return;
    }
    if (isDecided(stored)) {
        markOverridden();
        return;
    }
    input.settleFirst({ appliedResult: 'user_configured', userOverridden: true });
}
function configValue(values) {
    return Object.hasOwn(values, COMPACTION_DEFAULT_MODEL_CONFIG_KEY)
        ? { state: 'present', value: values[COMPACTION_DEFAULT_MODEL_CONFIG_KEY] }
        : { state: 'absent' };
}
/**
 * A `new` device that never got to write keeps its one chance across restarts; re-reading
 * `hasSessions()` would demote it to `existing` and lose the write for good.
 */
function isPendingNew(record) {
    if (typeof record !== 'object' || record === null || Array.isArray(record))
        return false;
    const stored = record;
    return stored.cohort === 'new' && stored.applied !== true;
}
/** A device whose cohort is `existing`, or whose single write already happened, is closed. */
function isDecided(record) {
    if (typeof record !== 'object' || record === null || Array.isArray(record))
        return false;
    const stored = record;
    return stored.applied === true || stored.cohort === 'existing';
}
//# sourceMappingURL=service.js.map