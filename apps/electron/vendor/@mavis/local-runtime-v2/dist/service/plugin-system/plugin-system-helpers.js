import { settleInBackground as settleDetached } from '../../infra/async/settle.js';
import { pluginIdKey } from '@mavis/shared';
import { logger } from '../../infra/logging/logger.js';
import { PluginSystemError } from './errors.js';
export function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}
export async function runAfter(prior, operation) {
    await prior;
    return operation();
}
/**
 * Apps are discovered and called through mcode-tools. Turn admission never resolves a Connector
 * catalog, so a slow or failed discovery cannot delay the turn or change its tool prefix.
 */
export function capturePluginSystemTurnCapabilities(snapshot) {
    const toolNames = new Set();
    const bindingNames = new Set();
    return freeze({
        ...snapshot,
        runtimeTools: freeze(snapshot.runtimeTools.filter((tool) => keepFirstName(tool.def.name, toolNames))),
        runtimeToolBindings: freeze(snapshot.runtimeToolBindings.filter((binding) => keepFirstName(binding.tool.def.name, bindingNames))),
    });
}
function keepFirstName(name, names) {
    const key = name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
    if (names.has(key))
        return false;
    names.add(key);
    return true;
}
export function assertPluginSystemPublicationAttached(attached) {
    if (!attached) {
        throw new PluginSystemError('NOT_ATTACHED', 'PluginSystem publication port is not attached');
    }
}
export async function ignoreFailure(promise) {
    try {
        await promise;
    }
    catch {
        // Queue and shutdown cleanup deliberately continue after an operation fails.
    }
}
export async function runAllFinally(operations) {
    let hasError = false;
    let firstError;
    for (const operation of operations) {
        try {
            await operation();
        }
        catch (error) {
            if (!hasError)
                firstError = error;
            hasError = true;
        }
    }
    if (hasError)
        throw firstError;
}
/** Waits for best-effort background work without allowing it to block admission forever. */
export async function waitUntilSettledOrDeadline(promise, timeoutMs) {
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
    });
    try {
        await Promise.race([promise, deadline]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export function waitForScopedOperation(operation, currentScopeKey, timeoutMs = 20_000) {
    if (!operation || operation.scopeKey !== currentScopeKey)
        return Promise.resolve();
    return waitUntilSettledOrDeadline(ignoreFailure(operation.operation), timeoutMs);
}
export function settleInBackground(promise) {
    if (promise)
        settleDetached(promise);
}
/** Lets accepted official Mini App roots outlive cache pruning when the reconciler retains them. */
export function officialPackageRetentionOption(reconciler) {
    const retain = reconciler?.retainPackageRoot?.bind(reconciler);
    return retain ? { retainOfficialPackage: retain } : {};
}
export function findEnabledCachedPackage(installations, contentDigest) {
    for (const installation of installations.values()) {
        if (!installation.installed || !installation.enabled)
            continue;
        const cached = installation.cachedPackages.find((item) => item.contentDigest === contentDigest);
        if (cached)
            return cached;
    }
    return undefined;
}
export function resolvePluginRepositoryScope(input) {
    const principalId = input.authContextGetter()?.realUserID?.trim();
    const target = input.deploymentGetter().trim();
    return principalId && target ? { principalId, deployment: target } : undefined;
}
export function scopeKey(scope) {
    return scope ? `${scope.principalId}\0${scope.deployment}` : 'custom-only';
}
export function toSelector(selector) {
    return typeof selector === 'string' ? { name: selector } : selector;
}
export function normalizedPluginName(value) {
    return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
/**
 * Resolves an installed local Plugin. A selector with a marketplace addresses
 * exactly one PluginId. A bare name matches the name part of every installed
 * PluginId and is rejected when more than one Plugin shares it.
 */
export function findLocalPlugin(snapshot, selector) {
    if (selector.marketplace !== undefined) {
        return findInstalledLocalPlugin(snapshot, {
            name: selector.name,
            marketplace: selector.marketplace,
        });
    }
    const key = normalizedPluginName(selector.name);
    const matches = snapshot.localPlugins.filter((plugin) => normalizedPluginName(plugin.id.name) === key);
    if (matches.length > 1) {
        throw new PluginSystemError('PLUGIN_ID_AMBIGUOUS', 'Plugin name matches several installed Plugins; specify its marketplace');
    }
    return matches[0];
}
export function findInstalledLocalPlugin(snapshot, id) {
    const key = pluginIdKey(id);
    return snapshot.localPlugins.find((plugin) => pluginIdKey(plugin.id) === key);
}
function freeze(value) {
    return Object.freeze(value);
}
/** Explicit disable/uninstall revokes persisted selections before publishing the new snapshot. */
export async function revokeOfficialPluginSelection(onRevoked, mutation, scope) {
    if (!mutation.installExists || !mutation.enabled) {
        await onRevoked?.({
            pluginName: mutation.pluginName,
            scope,
            reason: mutation.installExists ? 'disabled' : 'uninstalled',
        });
    }
}
/** Fence explicit mutations against both the active publication and current identity. */
export function assertOfficialMutationScope(expected, desiredKey, current) {
    if (scopeKey(expected) !== desiredKey || scopeKey(expected) !== scopeKey(current)) {
        throw new PluginSystemError('SCOPE_CHANGED', 'official Plugin identity changed');
    }
}
/**
 * Official reconciliation is skipped whole while the account is on hold, and caught up once
 * the hold is released.
 *
 * What is actually blocked locally is narrower than "every official route": only the six
 * POST classes in `isAccountHoldBlockedPluginRequest` (plugin actions, download
 * authorization, the Connector tool call). The full-state GET that reconciliation reads is
 * let through both here and by the server. Skipping the whole segment is the v5/v6
 * trade-off: a package missing from the local cache needs download authorization, which is
 * refused, and a reconciler that cannot get one retries forever (30s, then every 5min,
 * unbounded). The cost is that an official Plugin the server revokes during a hold only
 * disappears locally after the release catch-up — Installed Plugins keep loading from the
 * local repository and cache until then.
 */
export function createPluginAccountHoldGate(options, hooks) {
    let unsubscribe;
    /**
     * Which login the most recent held notification belonged to, or `undefined` while no hold
     * is being tracked. A catch-up is owed only to that same login.
     */
    let heldUserKey;
    const held = () => options.accountHold?.currentHold() !== undefined;
    return {
        get active() {
            return held();
        },
        attach() {
            unsubscribe ??= options.accountHold?.subscribe((change) => {
                if (change.hold) {
                    heldUserKey = change.userKey;
                    return;
                }
                // Only "this same login went from held to not held" owes a catch-up. Every other
                // no-hold notification — a first answer for a login that was never held, a switch to
                // another login, a logout — clears the tracking and runs none, so a re-login does
                // not pay for a second forced official reconciliation on top of the normal one.
                const released = heldUserKey !== undefined && heldUserKey === change.userKey;
                heldUserKey = undefined;
                if (!released)
                    return;
                // One reconciliation per release. A hold that never lifts runs none; a hold
                // that lifts while this Runtime is disposed runs none either. On logout readScope()
                // is empty and the gate does nothing — that is a dependency this gate relies on
                // deliberately, not an incidental early return: without it a release that lands
                // while signed out would reconcile the previous login's scope.
                if (hooks.isDisposed() || held())
                    return;
                if (!options.officialReconciler || !hooks.readScope())
                    return;
                // 'recovery' is the existing "reconcile again after the obstacle cleared"
                // trigger: it bypasses the in-flight de-duplication and, if the catch-up
                // itself fails, re-arms the bounded recovery schedule.
                settleInBackground(ignoreFailure(hooks.synchronizeAfterRelease()));
            });
        },
        detach() {
            unsubscribe?.();
            unsubscribe = undefined;
        },
        skipSync(trigger) {
            logger.info({ trigger }, 'official plugin sync skipped: account on hold');
            return Promise.resolve();
        },
    };
}
/** Every effective installed extension, whatever its package source. */
/** Every effective installed extension, whatever its package source. */
function installedExtensionsOf(snapshot) {
    return snapshot.extensions;
}
/** Extension modules of the published snapshot's effective Plugins, whatever their source. */
export function createInstalledExtensionSource(currentSnapshot, snapshotListeners) {
    return {
        current: () => installedExtensionsOf(currentSnapshot()),
        subscribe: (listener) => {
            const notify = (snapshot) => listener(installedExtensionsOf(snapshot));
            snapshotListeners.add(notify);
            return () => {
                snapshotListeners.delete(notify);
            };
        },
    };
}
//# sourceMappingURL=plugin-system-helpers.js.map