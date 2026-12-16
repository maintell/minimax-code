import path from "node:path";
import { isDev } from "../../../config";
import os from "node:os";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nativeImage, app, desktopCapturer, screen } from "electron";
import { getScreenPermissionStatus } from "../../screenshot/permission";
import { getCategoryLogger } from "../../../utils/logger";
const logger = getCategoryLogger('main', 'computer-use-preview');
const targets = new Map();
const fallbackFrames = new Map();
let revision = 0;
let frameRevision = 0;
const icons = new Map();
let shadowBridge;
export function setCuaShadowBridge(bridge) {
    shadowBridge = bridge;
}
/** Best effort: without a running utility the next start tries the shadow desktop anyway. */
export function rearmCuaShadow() {
    void shadowBridge?.rearm().catch(() => undefined);
}
/** Live fallback reason from the running CUA utility without starting or waking the runtime. */
export async function readCuaShadowFallbackReason() {
    if (process.platform !== 'win32' || !shadowBridge?.fallbackReason)
        return null;
    try {
        const reason = await shadowBridge.fallbackReason();
        return typeof reason === 'string' && reason ? reason : null;
    }
    catch {
        return null;
    }
}
/** Matches the live preview stream's own size limit (computerUsePreview.ts). */
const SHADOW_FRAME_MAX_EDGE = 1104;
/** Native-resolution cap when the user opens the enlarged or full-screen shadow preview. */
const SHADOW_HIGH_RES_FRAME_MAX_EDGE = 1920;
function previewPlatformAllows(target) {
    return process.platform === 'darwin'
        ? target.kind !== 'shadow'
        : process.platform === 'win32' && target.kind === 'shadow';
}
async function appIcon(appPath) {
    if (!appPath || !path.isAbsolute(appPath) || !appPath.endsWith('.app'))
        return undefined;
    let pending = icons.get(appPath);
    if (!pending) {
        pending = (async () => {
            // macOS getFileIcon can return the generic application document icon.
            // Read the bundle-declared icon, including binary Info.plist files.
            try {
                const { stdout } = await promisify(execFile)('/usr/bin/plutil', [
                    '-extract',
                    'CFBundleIconFile',
                    'raw',
                    '-o',
                    '-',
                    path.join(appPath, 'Contents', 'Info.plist'),
                ], { timeout: 1500, maxBuffer: 16384 });
                const name = stdout.trim();
                if (name && path.basename(name) === name) {
                    const iconPath = path.join(appPath, 'Contents', 'Resources', path.extname(name) ? name : `${name}.icns`);
                    // Decode ICNS through macOS: Electron may select an empty small-size
                    // representation even when the bundle's full-resolution icon is valid.
                    const directory = await mkdtemp(path.join(os.tmpdir(), 'mcode-app-icon-'));
                    try {
                        const output = path.join(directory, 'icon.png');
                        await promisify(execFile)('/usr/bin/sips', ['-s', 'format', 'png', iconPath, '--out', output], { timeout: 1500, maxBuffer: 16384 });
                        const icon = nativeImage.createFromBuffer(await readFile(output));
                        if (!icon.isEmpty())
                            return icon.resize({ width: 32, height: 32 }).toDataURL();
                    }
                    finally {
                        await rm(directory, { recursive: true, force: true });
                    }
                }
            }
            catch {
                /* Some bundles use an asset catalog instead. */
            }
            const icon = await app.getFileIcon(appPath, { size: 'normal' });
            return icon.isEmpty() ? undefined : icon.toDataURL();
        })().catch(() => undefined);
        icons.set(appPath, pending);
        const oldest = icons.keys().next().value;
        if (icons.size > 32 && oldest)
            icons.delete(oldest);
    }
    return pending;
}
export function publishCuaPreviewTarget(target) {
    if (!previewPlatformAllows(target))
        return;
    const previous = targets.get(target.sessionId);
    if (previous &&
        previous.kind === target.kind &&
        previous.windowId === target.windowId &&
        previous.pid === target.pid &&
        previous.turnId === target.turnId &&
        previous.appName === target.appName &&
        previous.appPath === target.appPath)
        return;
    targets.set(target.sessionId, { ...target, revision: ++revision });
    const oldest = targets.keys().next().value;
    if (targets.size > 32 && oldest)
        targets.delete(oldest);
    if (isDev)
        logger.info('target_changed', { ...target, revision });
}
export function publishCuaPreviewFrame(value) {
    if (process.platform !== 'darwin' || !value || typeof value !== 'object')
        return;
    const raw = value;
    if (typeof raw.sessionId !== 'string' ||
        !raw.sessionId ||
        raw.sessionId.length > 256 ||
        (raw.kind !== 'window' && raw.kind !== 'desktop') ||
        (raw.mimeType !== 'image/png' && raw.mimeType !== 'image/jpeg') ||
        typeof raw.dataBase64 !== 'string' ||
        !raw.dataBase64 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(raw.dataBase64))
        return;
    try {
        const decoded = nativeImage.createFromBuffer(Buffer.from(raw.dataBase64, 'base64'));
        if (!decoded || decoded.isEmpty())
            return;
        const size = decoded.getSize?.();
        if (!size || size.width <= 0 || size.height <= 0)
            return;
        const scale = Math.min(1, SHADOW_FRAME_MAX_EDGE / Math.max(size.width, size.height));
        const width = Math.max(1, Math.round(size.width * scale));
        const height = Math.max(1, Math.round(size.height * scale));
        const finalImg = scale < 1 ? decoded.resize({ width, height }) : decoded;
        const jpeg = finalImg.toJPEG?.(80);
        const image = jpeg ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : finalImg.toDataURL();
        if (!image.startsWith('data:image/'))
            return;
        const existing = fallbackFrames.get(raw.sessionId);
        const nextFrames = {
            ...existing,
            [raw.kind]: {
                turnId: raw.turnId,
                kind: raw.kind,
                pid: raw.pid,
                windowId: raw.windowId,
                image,
                width,
                height,
                frameRevision: ++frameRevision,
            },
        };
        fallbackFrames.delete(raw.sessionId);
        fallbackFrames.set(raw.sessionId, nextFrames);
        const oldest = fallbackFrames.keys().next().value;
        if (fallbackFrames.size > 32 && oldest)
            fallbackFrames.delete(oldest);
    }
    catch {
        /* Malformed image bytes never disrupt preview or actions. */
    }
}
function storedFallbackFor(target) {
    if (target.kind !== 'window' && target.kind !== 'desktop')
        return undefined;
    const frame = fallbackFrames.get(target.sessionId)?.[target.kind];
    if (!frame || frame.turnId !== target.turnId)
        return undefined;
    if (target.kind === 'window' && frame.pid !== target.pid)
        return undefined;
    return frame;
}
function fallbackFrameFor(stored) {
    return stored ? { image: stored.image, width: stored.width, height: stored.height } : undefined;
}
/** A late release from an older turn must not clear a newer target. */
export function releaseCuaPreviewTarget(sessionId, turnId) {
    for (const [id, target] of targets) {
        if ((!sessionId || id === sessionId) && (!turnId || target.turnId === turnId)) {
            targets.delete(id);
        }
    }
    for (const [id, pair] of fallbackFrames) {
        if (sessionId && id !== sessionId)
            continue;
        if (!turnId) {
            fallbackFrames.delete(id);
            continue;
        }
        const next = {
            ...(pair.window && pair.window.turnId !== turnId ? { window: pair.window } : {}),
            ...(pair.desktop && pair.desktop.turnId !== turnId ? { desktop: pair.desktop } : {}),
        };
        if (!next.window && !next.desktop)
            fallbackFrames.delete(id);
        else
            fallbackFrames.set(id, next);
    }
}
export function clearCuaPreviewTargets() {
    targets.clear();
    fallbackFrames.clear();
    icons.clear();
}
export function selectCuaPreviewSource(target, sources, primaryDisplayId) {
    // The current desktop action facade is primary-display scoped, regardless
    // of which display contains our own app or the user's mouse pointer.
    return target.kind === 'desktop'
        ? sources.find((source) => source.id.startsWith('screen:') && source.display_id === String(primaryDisplayId))
        : sources.find((source) => source.id.split(':')[0] === 'window' &&
            source.id.split(':')[1] === String(target.windowId));
}
/** Never accepts a renderer-chosen source/window id. */
export async function inspectCuaPreview(sessionId, capture) {
    const target = targets.get(sessionId);
    if (!target || !previewPlatformAllows(target))
        return null;
    if (target.kind === 'shadow')
        // Frames come from the shadow desktop host; no Desktop capture source or grant is involved.
        return { ...target, sourceId: undefined, icon: undefined, available: true };
    const icon = await appIcon(target.appPath);
    if (targets.get(sessionId) !== target)
        return null;
    const storedFallback = storedFallbackFor(target);
    const metadata = {
        ...target,
        ...(storedFallback ? { frameRevision: storedFallback.frameRevision } : {}),
        sourceId: undefined,
        icon,
        available: false,
        unavailableReason: undefined,
    };
    if (!capture)
        return metadata;
    // Preview runs in this Desktop process; the Computer Use component grant does not cover it.
    const permission = getScreenPermissionStatus();
    if (permission !== 'granted') {
        logger.warn('desktop_screen_permission_missing', {
            sessionId,
            revision: target.revision,
            permission,
        });
        return {
            ...metadata,
            frameRevision: undefined,
            unavailableReason: 'desktop-screen-permission',
        };
    }
    const fallbackFrame = fallbackFrameFor(storedFallback);
    const withFallback = fallbackFrame ? { ...metadata, fallbackFrame } : metadata;
    try {
        const sources = await desktopCapturer.getSources({
            types: [target.kind === 'desktop' ? 'screen' : 'window'],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: !metadata.icon && target.kind === 'window',
        });
        if (targets.get(sessionId) !== target)
            return null;
        const source = selectCuaPreviewSource(target, sources, screen.getPrimaryDisplay().id);
        if (!source)
            return withFallback;
        return {
            ...withFallback,
            available: true,
            sourceId: source.id,
            icon: metadata.icon ??
                (source.appIcon && !source.appIcon.isEmpty()
                    ? source.appIcon.resize({ width: 32, height: 32 }).toDataURL()
                    : undefined),
        };
    }
    catch (error) {
        logger.warn('capture_source_unavailable', {
            sessionId,
            revision: target.revision,
            error: String(error),
        });
        return withFallback;
    }
}
function shadowTarget(sessionId) {
    const target = targets.get(sessionId);
    return process.platform === 'win32' && target?.kind === 'shadow' ? target : undefined;
}
const SHADOW_PHASES = [
    'active',
    'idle',
    'takeover',
    'reconnecting',
    'disconnected',
    'logged_off',
];
const LIVE_SHADOW_PHASES = [
    'active',
    'idle',
    'takeover',
    'reconnecting',
];
const SHADOW_CARD_LIMIT = 8;
const shadowCards = new Map();
let shadowOwner;
const shadowListeners = new Set();
/** Presentation listeners, e.g. a notice when a session's shadow desktop is lost. */
export function onCuaShadowCardChange(listener) {
    shadowListeners.add(listener);
    return () => shadowListeners.delete(listener);
}
function setShadowCard(sessionId, update) {
    const card = { ...shadowCards.get(sessionId), ...update };
    const changed = shadowCards.get(sessionId)?.phase !== card.phase;
    shadowCards.delete(sessionId);
    shadowCards.set(sessionId, card);
    for (const id of shadowCards.keys()) {
        if (shadowCards.size <= SHADOW_CARD_LIMIT)
            break;
        if (id !== shadowOwner)
            shadowCards.delete(id);
    }
    if (!changed)
        return;
    for (const listener of shadowListeners) {
        try {
            listener(sessionId, card.phase);
        }
        catch {
            /* Presentation only. */
        }
    }
}
/** Lifecycle reported by the CUA utility's client; the session is its last controller. */
export function updateCuaShadowState(state) {
    if (process.platform !== 'win32' || !state || typeof state !== 'object')
        return;
    const { phase, sessionId, idleLogoffAt } = state;
    if (typeof sessionId !== 'string' ||
        !sessionId ||
        sessionId.length > 256 ||
        !SHADOW_PHASES.includes(phase) ||
        (idleLogoffAt !== undefined && !Number.isSafeInteger(idleLogoffAt)))
        return;
    if (shadowOwner && shadowOwner !== sessionId) {
        // The next session reuses the same desktop; the previous one no longer sees it.
        const previous = shadowCards.get(shadowOwner);
        if (previous && LIVE_SHADOW_PHASES.includes(previous.phase))
            setShadowCard(shadowOwner, { phase: 'replaced', idleLogoffAt: undefined });
    }
    shadowOwner = sessionId;
    setShadowCard(sessionId, {
        phase: phase,
        idleLogoffAt: phase === 'idle' ? idleLogoffAt : undefined,
    });
    if (isDev)
        logger.info('shadow_state', { sessionId, phase, idleLogoffAt });
}
/** The CUA utility exited: its shadow desktop host went with it. */
export function endCuaShadowCards() {
    const owner = shadowOwner;
    shadowOwner = undefined;
    const card = owner && shadowCards.get(owner);
    if (owner && card && LIVE_SHADOW_PHASES.includes(card.phase))
        setShadowCard(owner, { phase: 'disconnected', idleLogoffAt: undefined });
}
function liveShadowOwner(sessionId) {
    const phase = shadowOwner === sessionId ? shadowCards.get(sessionId)?.phase : undefined;
    return phase === 'active' || phase === 'idle' || phase === 'takeover';
}
/** The current turn's target, or the last controller while its desktop is still there. */
function shadowAccess(sessionId) {
    return process.platform === 'win32' && (!!shadowTarget(sessionId) || liveShadowOwner(sessionId));
}
/** Only the session that owns the shadow desktop may read its frames. */
export async function readCuaShadowFrame(sessionId, highRes = false) {
    if (!shadowAccess(sessionId) || !shadowBridge)
        return null;
    const target = shadowTarget(sessionId);
    const maxEdge = highRes ? SHADOW_HIGH_RES_FRAME_MAX_EDGE : SHADOW_FRAME_MAX_EDGE;
    const frame = (await shadowBridge.frame(sessionId, maxEdge));
    if ((target ? targets.get(sessionId) !== target : !liveShadowOwner(sessionId)) ||
        !frame ||
        frame.mime !== 'image/jpeg' ||
        typeof frame.width !== 'number' ||
        typeof frame.height !== 'number' ||
        typeof frame.data !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data))
        return null;
    const result = {
        image: `data:image/jpeg;base64,${frame.data}`,
        width: frame.width,
        height: frame.height,
        takeover: frame.takeover === true,
    };
    if (shadowCards.has(sessionId))
        setShadowCard(sessionId, { frame: result });
    return result;
}
/** The session's shadow desktop card; `refresh` reads a new frame while it is still there. */
export async function readCuaShadowCard(sessionId, refresh, highRes = false) {
    if (process.platform !== 'win32' || !shadowCards.has(sessionId))
        return null;
    if (refresh && liveShadowOwner(sessionId))
        await readCuaShadowFrame(sessionId, highRes).catch(() => null);
    const card = shadowCards.get(sessionId);
    return card ? { ...card } : null;
}
/** A takeover prompt in this session's conversation waits for the user (for example a sign-in). */
export async function holdCuaShadow(sessionId) {
    if (!shadowAccess(sessionId) || !shadowBridge)
        return false;
    return (await shadowBridge.hold(sessionId)) === true;
}
/**
 * User handoff of the shadow desktop; refused unless this session owns the current target.
 * 'busy': the agent's native input was still running, so nothing changed and a retry may work.
 */
export async function setCuaShadowTakeover(sessionId, takeover) {
    if (!shadowAccess(sessionId) || !shadowBridge)
        return false;
    const result = await (takeover
        ? shadowBridge.takeover(sessionId)
        : shadowBridge.release(sessionId));
    if (isDev)
        logger.info('shadow_takeover', { sessionId, takeover, result });
    if (takeover && result === 'busy')
        return 'busy';
    return result === true;
}
