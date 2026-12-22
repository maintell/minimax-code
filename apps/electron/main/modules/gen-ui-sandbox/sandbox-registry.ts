import { randomUUID } from "node:crypto";
import { webFrameMain } from "electron";
import { GEN_UI_MAX_SANDBOXES, genUiSandboxSrc, GEN_UI_GESTURE_TTL_MS, isGenUiSandboxSrc, parseGenUiSandboxUrl, GEN_UI_SANDBOX_CHANNELS } from "@mavis/shared/gen-ui-sandbox";
import { observeDisposableRendererExit } from "../../lifecycle/renderer-incident-controller";
const ATTACH_TIMEOUT_MS = 10000;
const LIVENESS_CHECK_INTERVAL_MS = 3000;
const RECENT_HOST_EXIT_TTL_MS = 5000;
const MAX_RECENT_HOST_EXITS = 32;
const GESTURE_HIT_PADDING_PX = 8;
const MAX_SANDBOX_CONSOLE_LOGS = 10;
const MAX_SANDBOX_CONSOLE_CHARS = 400;
const MOUSE_GESTURE_TYPES = new Set(['mouseDown', 'mouseUp', 'pointerDown']);
const KEY_GESTURE_TYPES = new Set(['keyDown', 'rawKeyDown', 'char']);
const MODIFIER_KEYS = new Set([
    'Shift',
    'Control',
    'Alt',
    'Meta',
    'CapsLock',
    'NumLock',
    'ScrollLock',
]);
/**
 * GenUI 沙箱的唯一权威：签发跨源 iframe 票据、锁死子帧导航、
 * 按卡片矩形/焦点消费宿主原生手势、过滤沙箱日志并感知 OOPIF 崩溃退出。
 */
export class GenUiSandboxRegistry {
    constructor(options = {}) {
        this.options = options;
        this.records = new Map();
        this.hosts = new Map();
        this.recentHostExitCounts = new Map();
        this.livenessTimer = null;
        this.now = options.now ?? Date.now;
        this.createId = options.createId ?? randomUUID;
        this.livenessIntervalMs = options.livenessIntervalMs ?? LIVENESS_CHECK_INTERVAL_MS;
        this.resolveFrame =
            options.resolveFrame ?? ((processId, routingId) => webFrameMain.fromId(processId, routingId));
        this.contentOrigin = options.contentOrigin ?? (() => null);
    }
    create(host) {
        this.watchHost(host);
        if (this.records.size >= GEN_UI_MAX_SANDBOXES)
            return { ok: false, reason: 'capacity' };
        const id = this.createId();
        const record = {
            id,
            src: genUiSandboxSrc(id),
            host,
            loaded: false,
            osProcessId: null,
            timer: setTimeout(() => {
                if (this.records.get(record.id) !== record)
                    return;
                this.emitSandboxCrash('attach_timeout', record);
                this.remove(record, 'attach_timeout');
            }, ATTACH_TIMEOUT_MS),
            consoleLogCount: 0,
        };
        this.records.set(id, record);
        return {
            ok: true,
            ticket: { sandboxId: id, src: record.src },
        };
    }
    destroy(host, sandboxId) {
        const record = this.owned(host, sandboxId);
        if (record)
            this.remove(record, null);
    }
    /**
     * 一次原生输入最多放行一个落在该卡片内（鼠标命中矩形 / 键盘命中聚焦 iframe）的敏感动作。
     * 未命中本卡片时拒绝放行但不误消属于其他卡片的手势；命中或超时后立即作废。
     */
    consumeGesture(host, sandboxId, context) {
        const record = this.owned(host, sandboxId);
        const hostState = this.hosts.get(host);
        const gesture = hostState?.lastGesture;
        if (!record || !hostState || !gesture)
            return false;
        const age = this.now() - gesture.at;
        if (age < 0 || age > GEN_UI_GESTURE_TTL_MS) {
            hostState.lastGesture = null;
            return false;
        }
        if (gesture.kind === 'key') {
            if (context?.focused !== true)
                return false;
            hostState.lastGesture = null;
            return true;
        }
        const rect = context?.rect;
        if (!rect)
            return false;
        const zoom = typeof host.getZoomFactor === 'function' ? host.getZoomFactor() || 1 : 1;
        const left = rect.left * zoom - GESTURE_HIT_PADDING_PX;
        const right = rect.right * zoom + GESTURE_HIT_PADDING_PX;
        const top = rect.top * zoom - GESTURE_HIT_PADDING_PX;
        const bottom = rect.bottom * zoom + GESTURE_HIT_PADDING_PX;
        const hit = gesture.x >= left && gesture.x <= right && gesture.y >= top && gesture.y <= bottom;
        if (!hit)
            return false;
        hostState.lastGesture = null;
        return true;
    }
    hasSandbox(sandboxId) {
        return this.records.has(sandboxId);
    }
    hasHostSandbox(sandboxId, webContentsId) {
        if (webContentsId === undefined)
            return false;
        return this.records.get(sandboxId)?.host.id === webContentsId;
    }
    /**
     * 供宿主崩溃/卡死探针查询当前活跃的 GenUI 沙箱数。
     * 宿主 `render-process-gone` 若先触发了本类的清理回调，短窗口内仍能还原崩溃瞬间该宿主持有的沙箱数。
     */
    getActiveSnapshot(host) {
        const currentTotal = this.records.size;
        if (!host)
            return { activeSandboxes: currentTotal, hostActiveSandboxes: 0 };
        const currentHost = this.countHostSandboxes(host);
        if (currentHost > 0) {
            return { activeSandboxes: currentTotal, hostActiveSandboxes: currentHost };
        }
        const recent = this.recentHostExitCounts.get(host.id);
        if (recent && this.now() - recent.at <= RECENT_HOST_EXIT_TTL_MS) {
            return {
                activeSandboxes: currentTotal + recent.count,
                hostActiveSandboxes: recent.count,
            };
        }
        return { activeSandboxes: currentTotal, hostActiveSandboxes: 0 };
    }
    dispose() {
        this.stopLivenessTimer();
        this.recentHostExitCounts.clear();
        for (const record of [...this.records.values()])
            this.remove(record, null);
    }
    countHostSandboxes(host) {
        let count = 0;
        for (const record of this.records.values()) {
            if (record.host === host)
                count += 1;
        }
        return count;
    }
    emitSandboxCrash(reason, record) {
        try {
            this.options.onSandboxCrash?.({
                reason,
                activeSandboxes: this.records.size,
                hostActiveSandboxes: this.countHostSandboxes(record.host),
                loaded: record.loaded,
            });
        }
        catch {
            // 观测回调失败不得影响沙箱清理流程。
        }
    }
    owned(host, sandboxId) {
        if (typeof sandboxId !== 'string')
            return null;
        const record = this.records.get(sandboxId);
        return record?.host === host ? record : null;
    }
    watchHost(host) {
        if (this.hosts.has(host))
            return;
        const state = { lastGesture: null };
        this.hosts.set(host, state);
        const clear = () => {
            state.lastGesture = null;
            for (const record of [...this.records.values()])
                if (record.host === host)
                    this.remove(record, null);
        };
        host.on('before-mouse-event', (_event, mouse) => {
            if (!MOUSE_GESTURE_TYPES.has(mouse?.type))
                return;
            const candidate = mouse;
            const localOk = typeof candidate.x === 'number' &&
                Number.isFinite(candidate.x) &&
                typeof candidate.y === 'number' &&
                Number.isFinite(candidate.y);
            const globalOk = typeof candidate.globalX === 'number' &&
                Number.isFinite(candidate.globalX) &&
                typeof candidate.globalY === 'number' &&
                Number.isFinite(candidate.globalY);
            // 跨源 OOPIF 内点击时，Electron before-mouse-event 的 x/y 是子帧局部坐标，
            // 用 globalX/globalY 减去宿主内容区原点还原为主视口 DIP 坐标，对齐 iframe.getBoundingClientRect() * zoom。
            const origin = globalOk ? this.contentOrigin(host) : null;
            const syntheticZeroGlobal = globalOk &&
                origin !== null &&
                candidate.globalX === 0 &&
                candidate.globalY === 0 &&
                (origin.x !== 0 || origin.y !== 0) &&
                localOk &&
                (candidate.x !== 0 || candidate.y !== 0);
            let x = null;
            let y = null;
            if (globalOk && origin !== null && !syntheticZeroGlobal) {
                x = candidate.globalX - origin.x;
                y = candidate.globalY - origin.y;
            }
            else if (localOk) {
                x = candidate.x;
                y = candidate.y;
            }
            if (x === null || y === null)
                return;
            state.lastGesture = { at: this.now(), kind: 'mouse', x, y };
        });
        host.on('before-input-event', (_event, input) => {
            if (!KEY_GESTURE_TYPES.has(input?.type))
                return;
            if (typeof input.key === 'string' && MODIFIER_KEYS.has(input.key))
                return;
            state.lastGesture = { at: this.now(), kind: 'key' };
        });
        host.on('will-frame-navigate', (event) => {
            const currentUrl = event.frame?.url ?? '';
            if (isGenUiSandboxSrc(currentUrl)) {
                const parsed = parseGenUiSandboxUrl(currentUrl);
                const record = parsed ? this.owned(host, parsed.sandboxId) : null;
                if (!record) {
                    event.preventDefault();
                    return;
                }
                const allowed = event.url === record.src || event.url.startsWith(`${record.src}#`);
                if (!allowed)
                    event.preventDefault();
                return;
            }
            if (isGenUiSandboxSrc(event.url)) {
                const target = parseGenUiSandboxUrl(event.url);
                const record = target ? this.owned(host, target.sandboxId) : null;
                const allowed = Boolean(!event.isMainFrame && target && target.pathname === '/' && record && !record.loaded);
                if (!allowed)
                    event.preventDefault();
            }
        });
        host.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
            if (isMainFrame)
                return;
            const frame = this.resolveFrame(frameProcessId, frameRoutingId) ??
                this.findSandboxFrame(host, frameProcessId, frameRoutingId);
            const parsed = frame?.url ? parseGenUiSandboxUrl(frame.url) : null;
            if (!parsed || parsed.pathname !== '/')
                return;
            const record = this.owned(host, parsed.sandboxId);
            if (!record)
                return;
            record.loaded = true;
            clearTimeout(record.timer);
            record.osProcessId =
                typeof frame?.osProcessId === 'number' && frame.osProcessId > 0 ? frame.osProcessId : null;
            if (record.osProcessId !== null)
                this.ensureLivenessTimer();
        });
        host.on('console-message', (details) => {
            const sourceId = typeof details?.sourceId === 'string' ? details.sourceId : '';
            if (!isGenUiSandboxSrc(sourceId))
                return;
            const parsed = parseGenUiSandboxUrl(sourceId);
            const record = parsed ? this.owned(host, parsed.sandboxId) : null;
            if (!record || record.consoleLogCount >= MAX_SANDBOX_CONSOLE_LOGS)
                return;
            const level = details?.level;
            if (level !== 'error' && level !== 'warning')
                return;
            record.consoleLogCount += 1;
            const rawMessage = typeof details.message === 'string' ? details.message : '';
            const payload = {
                sandboxId: record.id,
                level,
                message: rawMessage.slice(0, MAX_SANDBOX_CONSOLE_CHARS),
                line: details.lineNumber,
            };
            if (level === 'error')
                this.options.logger?.error('[gen-ui-sandbox] console', payload);
            else
                this.options.logger?.warn('[gen-ui-sandbox] console', payload);
        });
        host.on('did-start-navigation', (details) => {
            if (details.isMainFrame && !details.isSameDocument)
                clear();
        });
        // 宿主崩溃后可能在同一个 WebContents 里重载，下一批卡片仍需监听退出。
        const onHostExit = () => {
            const hostCount = this.countHostSandboxes(host);
            if (hostCount > 0) {
                this.recentHostExitCounts.set(host.id, { count: hostCount, at: this.now() });
                if (this.recentHostExitCounts.size > MAX_RECENT_HOST_EXITS) {
                    const oldest = this.recentHostExitCounts.keys().next().value;
                    if (oldest !== undefined)
                        this.recentHostExitCounts.delete(oldest);
                }
            }
            clear();
            if (!host.isDestroyed())
                observeDisposableRendererExit(host, onHostExit);
        };
        observeDisposableRendererExit(host, onHostExit);
        host.once('destroyed', () => {
            clear();
            this.recentHostExitCounts.delete(host.id);
            this.hosts.delete(host);
        });
    }
    findSandboxFrame(host, frameProcessId, frameRoutingId) {
        const frames = host.mainFrame?.framesInSubtree;
        if (!Array.isArray(frames))
            return undefined;
        return (frames.find((candidate) => candidate.processId === frameProcessId && candidate.routingId === frameRoutingId) ?? frames.find((candidate) => isGenUiSandboxSrc(candidate.url)));
    }
    ensureLivenessTimer() {
        if (this.livenessTimer || !this.options.liveProcessIds)
            return;
        this.livenessTimer = setInterval(() => this.checkLiveness(), this.livenessIntervalMs);
        this.livenessTimer.unref?.();
    }
    stopLivenessTimer() {
        if (!this.livenessTimer)
            return;
        clearInterval(this.livenessTimer);
        this.livenessTimer = null;
    }
    checkLiveness() {
        const livePids = this.options.liveProcessIds?.();
        if (!livePids)
            return;
        let remainingTracked = 0;
        for (const record of [...this.records.values()]) {
            if (!record.loaded || record.osProcessId === null)
                continue;
            const hostPid = typeof record.host.getOSProcessId === 'function' ? record.host.getOSProcessId() : null;
            if (hostPid !== null && record.osProcessId === hostPid)
                continue;
            if (!livePids.has(record.osProcessId)) {
                this.options.logger?.error('[gen-ui-sandbox] render-process-gone', {
                    sandboxId: record.id,
                    osProcessId: record.osProcessId,
                    reason: 'crashed',
                });
                this.emitSandboxCrash('crashed', record);
                this.remove(record, 'crashed');
                continue;
            }
            remainingTracked += 1;
        }
        if (remainingTracked === 0)
            this.stopLivenessTimer();
    }
    remove(record, reason) {
        if (this.records.get(record.id) !== record)
            return;
        this.records.delete(record.id);
        clearTimeout(record.timer);
        if (this.records.size === 0)
            this.stopLivenessTimer();
        if (!reason || record.host.isDestroyed())
            return;
        try {
            record.host.send(GEN_UI_SANDBOX_CHANNELS.closed, { sandboxId: record.id, reason });
        }
        catch {
            // 宿主正在关闭时没有人需要这条通知。
        }
    }
}

