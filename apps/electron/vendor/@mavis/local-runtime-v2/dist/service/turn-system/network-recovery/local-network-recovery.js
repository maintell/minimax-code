import { createNetworkWaitWindow, overranSystemSleep, } from '@mavis/agent-core/pi-turn-runner';
import { createFetchConnectivityProbe, hasRoutableNetworkInterface, networkEndpoint, probeEndpointConnectivity, } from './connectivity-probe.adapter.js';
import { createNetworkOnlineDetector, } from './network-online-detector.js';
import { createSystemResumeDetector } from './system-resume-detector.js';
/** One offline period a model call or a content review waits through before the Turn gives up. */
export const NETWORK_OFFLINE_WAIT_LIMIT_MS = 6 * 60 * 60 * 1_000;
/**
 * Bounded wait when an independent host probe confirms the endpoint is reachable,
 * meaning the device is online and only the runtime's own transport is congested.
 */
const NETWORK_CONGESTED_WAIT_LIMIT_MS = 15 * 60 * 1_000;
const OFFLINE_POLL_BASE_MS = 1_000;
const OFFLINE_POLL_MAX_MS = 30_000;
/**
 * Process-wide connectivity view for model calls and content reviews. A
 * transport failure is offline when the failing endpoint cannot be reached at
 * all: a HEAD sent through the runtime's own fetch gets no HTTP answer. When
 * an independent host probe is available and reaches the endpoint while the
 * runtime's own probe times out, the verdict is `congested` rather than
 * `offline`, bounding the wait to `maxCongestedWaitMs` instead of six hours.
 */
export function createLocalNetworkRecovery(options = {}) {
    const probeWithDetail = resolveProbeWithDetail(options);
    const resumeDetector = options.resumeDetector ?? createSystemResumeDetector();
    const maxOfflineWaitMs = options.maxOfflineWaitMs ?? NETWORK_OFFLINE_WAIT_LIMIT_MS;
    const maxCongestedWaitMs = options.maxCongestedWaitMs ?? Math.min(maxOfflineWaitMs, NETWORK_CONGESTED_WAIT_LIMIT_MS);
    const nowMs = options.nowMs ?? Date.now;
    const deviceSignals = () => ({
        ...(options.isDeviceOnline ? { hostOnline: readSignal(options.isDeviceOnline) } : {}),
        routableInterface: readSignal(options.hasRoutableInterface ?? hasRoutableNetworkInterface),
    });
    const onlineDetector = options.onlineDetector ??
        createNetworkOnlineDetector({ hasNetwork: () => hasNetwork(deviceSignals()) });
    const hints = {
        onResume: (listener) => resumeDetector.onResume(listener),
        onOnline: (listener) => onlineDetector.onOnline(listener),
    };
    const report = (check) => {
        options.onOfflineCheck?.(check);
    };
    const reached = new Map();
    const reviewEndpoint = () => {
        const url = options.reviewEndpoint?.();
        return url ? networkEndpoint(url) : undefined;
    };
    const endpointConnectivity = async (endpoint, signal, checkOptions) => {
        const signals = deviceSignals();
        // User-configured BYOK endpoints (custom_provider:*, minimax_api) may run on
        // a stopped localhost service, a dead SSH/WSL tunnel, or an unreachable
        // private gateway while the device itself is online. Keep those on the
        // bounded retry budget instead of holding the Turn in a 6-hour offline wait;
        // true device outages (hostOnline === false or no routable interface) still
        // wait for the network to return.
        if (checkOptions?.byokProvider && hasNetwork(signals)) {
            report({ ...signals, offline: false });
            return 'online';
        }
        const { verdict, probeError } = await probeWithDetail(endpoint, signal);
        if (verdict === 'online') {
            report({ ...signals, probe: 'online', offline: false });
            return 'online';
        }
        const probeErrorField = probeError ? { probeError } : {};
        if (hasNetwork(signals) && options.probeHostReachable && !signal?.aborted) {
            const hostReachable = await readHostReachability(options.probeHostReachable, endpoint.origin, signal);
            if (hostReachable === true) {
                report({
                    ...signals,
                    probe: 'offline',
                    ...probeErrorField,
                    hostProbe: 'online',
                    congested: true,
                    offline: false,
                });
                return 'congested';
            }
            if (hostReachable === false) {
                report({
                    ...signals,
                    probe: 'offline',
                    ...probeErrorField,
                    hostProbe: 'offline',
                    offline: true,
                });
                return 'offline';
            }
        }
        report({ ...signals, probe: 'offline', ...probeErrorField, offline: true });
        return 'offline';
    };
    /**
     * A content review asks the review service, or the most recently reached
     * model gateway when the service is unknown. Without either, only a device
     * without any routable interface is offline.
     */
    const anyGatewayConnectivity = async (signal) => {
        const target = reviewEndpoint() ?? [...reached.values()].at(-1);
        if (target)
            return endpointConnectivity(target, signal);
        const signals = deviceSignals();
        const offline = !signals.routableInterface;
        report({ ...signals, offline });
        return offline ? 'offline' : 'online';
    };
    return {
        maxOfflineWaitMs,
        maxCongestedWaitMs,
        markReachable(baseUrl) {
            const endpoint = networkEndpoint(baseUrl);
            if (!endpoint)
                return;
            const key = endpointKey(endpoint);
            reached.delete(key);
            reached.set(key, endpoint);
        },
        async isOffline(baseUrl, signal, checkOptions) {
            const endpoint = networkEndpoint(baseUrl);
            if (!endpoint)
                return false;
            return (await endpointConnectivity(endpoint, signal, checkOptions)) === 'offline';
        },
        async classifyConnectivity(baseUrl, signal, checkOptions) {
            const endpoint = networkEndpoint(baseUrl);
            if (!endpoint)
                return 'online';
            return endpointConnectivity(endpoint, signal, checkOptions);
        },
        onResume: hints.onResume,
        onOnline: hints.onOnline,
        createOfflineWait: ({ signal, observer }) => createOfflineWait({
            gatewayConnectivity: () => anyGatewayConnectivity(signal),
            hints,
            maxOfflineWaitMs,
            maxCongestedWaitMs,
            nowMs,
            ...(signal ? { signal } : {}),
            ...(observer ? { observer } : {}),
        }),
    };
}
function createOfflineWait(input) {
    // Bounded per offline/congested period: the device coming back, or a wake, opens a fresh window.
    const waitWindow = createNetworkWaitWindow();
    const cancelled = () => input.signal?.aborted === true;
    // A stop can land during any await, so it is checked before every probe and after it.
    const nextNonOnlineVerdict = async () => {
        if (cancelled())
            return undefined;
        const verdict = await input.gatewayConnectivity();
        return verdict === 'online' ? undefined : verdict;
    };
    const giveUp = async () => {
        await notify(() => input.observer?.resolved(false));
        return false;
    };
    const expired = (verdict) => cancelled() || waitWindow.recordAndIsExpired(verdict, input.nowMs(), input);
    return {
        async untilOnline() {
            const firstVerdict = await nextNonOnlineVerdict();
            if (firstVerdict === undefined)
                return false;
            waitWindow.recordAndIsExpired(firstVerdict, input.nowMs(), input);
            let polls = 0;
            let verdict;
            while ((verdict = await nextNonOnlineVerdict()) !== undefined) {
                if (expired(verdict))
                    return giveUp();
                polls += 1;
                const delayMs = Math.min(OFFLINE_POLL_MAX_MS, OFFLINE_POLL_BASE_MS * 2 ** (polls - 1));
                await notify(() => input.observer?.waiting(delayMs));
                const sleptFromMs = input.nowMs();
                const woke = await sleepUntilWake(delayMs, input.hints, input.signal);
                if (woke || overranSystemSleep(sleptFromMs, input.nowMs(), delayMs)) {
                    waitWindow.reset();
                    polls = 0;
                }
            }
            if (cancelled())
                return giveUp();
            waitWindow.reset();
            await notify(() => input.observer?.resolved(true));
            return true;
        },
    };
}
/**
 * Sleep for `delayMs`; resolves true when a system wake cut it short, false
 * when it ran out, the Turn stopped or an online hint cut it short.
 */
function sleepUntilWake(delayMs, hints, signal) {
    return new Promise((resolve) => {
        // An abort that already fired never dispatches again.
        if (signal?.aborted) {
            resolve(false);
            return;
        }
        let unsubscribeResume = () => undefined;
        let unsubscribeOnline = () => undefined;
        const settle = (woke) => {
            clearTimeout(timer);
            unsubscribeResume();
            unsubscribeOnline();
            signal?.removeEventListener('abort', onAbort);
            resolve(woke);
        };
        const onAbort = () => settle(false);
        const timer = setTimeout(() => settle(false), delayMs);
        timer.unref?.();
        unsubscribeResume = hints.onResume(() => settle(true));
        unsubscribeOnline = hints.onOnline(() => settle(false));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
/** Reporting a wait never changes it. */
async function notify(report) {
    try {
        await report();
    }
    catch {
        // Observability only.
    }
}
function hasNetwork(signals) {
    return signals.hostOnline !== false && signals.routableInterface;
}
/** A failing signal counts as online, so the bounded retry budget still applies. */
function readSignal(signal) {
    try {
        return signal();
    }
    catch {
        return true;
    }
}
async function readHostReachability(probeHostReachable, origin, signal) {
    try {
        return await probeHostReachable(origin, signal);
    }
    catch {
        return undefined;
    }
}
function resolveProbeWithDetail(options) {
    const customProbe = options.probe;
    if (customProbe) {
        return async (endpoint, signal) => ({ verdict: await customProbe(endpoint, signal) });
    }
    const fetchImpl = options.fetchImpl;
    if (fetchImpl) {
        const fetchProbe = createFetchConnectivityProbe(fetchImpl);
        return (endpoint, signal) => fetchProbe.withOutcome(endpoint, signal);
    }
    return async (endpoint, signal) => ({
        verdict: await probeEndpointConnectivity(endpoint, signal),
    });
}
function endpointKey(endpoint) {
    return `${endpoint.host}:${String(endpoint.port)}`;
}
//# sourceMappingURL=local-network-recovery.js.map