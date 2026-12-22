import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rename, stat, unlink, writeFile, } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
export const CONNECTOR_OWNER_STALE_MS = 40_000;
export const CONNECTOR_OWNER_HEARTBEAT_MS = 10_000;
export function resolveConnectorControlPaths(dataDir) {
    const controlDir = path.join(path.resolve(dataDir), 'compute-connector');
    return {
        controlDir,
        settingsPath: path.join(controlDir, 'settings.json'),
        ownerPath: path.join(controlDir, 'owner.json'),
        stderrLogPath: path.join(controlDir, 'daemon.stderr.log'),
    };
}
export function isConnectorPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === 'EPERM';
    }
}
export function isConnectorOwnerLeaseAlive(lease, options = {}) {
    if (!lease || typeof lease !== 'object')
        return false;
    const checkPid = options.isPidAlive ?? isConnectorPidAlive;
    if (!checkPid(lease.pid))
        return false;
    const now = options.nowMs ?? Date.now();
    const staleMs = options.staleMs ?? CONNECTOR_OWNER_STALE_MS;
    if (typeof lease.updatedAtMs === 'number' && now - lease.updatedAtMs > staleMs) {
        return false;
    }
    return true;
}
export function toOwnerStatusSummary(snap) {
    return {
        enabled: snap.enabled,
        phase: snap.phase,
        online: snap.online,
        ...(snap.envId ? { envId: snap.envId } : {}),
        deviceId: snap.deviceId,
        name: snap.name,
        defaultName: snap.defaultName,
        ...(snap.customName ? { customName: snap.customName } : {}),
        workspaceRoot: snap.workspaceRoot,
        activeWorkCount: snap.activeWorkCount ?? 0,
        ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
        ...(snap.lastError ? { lastError: snap.lastError } : {}),
    };
}
async function atomicWriteJson(filePath, value) {
    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpFile = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
    try {
        await writeFile(tmpFile, `${JSON.stringify(value, null, 2)}\n`, {
            encoding: 'utf8',
            mode: 0o600,
        });
        await chmod(tmpFile, 0o600).catch(() => undefined);
        await rename(tmpFile, filePath);
    }
    catch (err) {
        await unlink(tmpFile).catch(() => undefined);
        throw err;
    }
}
export async function readPersistedConnectorSettings(settingsPath) {
    try {
        const raw = await readFile(settingsPath, 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    catch {
        return {};
    }
}
export async function migrateLegacyConnectorSettingsIfNeeded(targetSettingsPath, legacySettingsPath) {
    if (!legacySettingsPath ||
        path.resolve(targetSettingsPath) === path.resolve(legacySettingsPath)) {
        return;
    }
    const existingTarget = await stat(targetSettingsPath).catch(() => null);
    if (existingTarget)
        return;
    const existingLegacy = await stat(legacySettingsPath).catch(() => null);
    if (!existingLegacy)
        return;
    await mkdir(path.dirname(targetSettingsPath), { recursive: true, mode: 0o700 });
    await copyFile(legacySettingsPath, targetSettingsPath).catch(() => undefined);
    await chmod(targetSettingsPath, 0o600).catch(() => undefined);
}
export function normalizeConnectorWorkspaceRoot(persistedWorkspaceRoot) {
    const home = os.homedir();
    const legacyDefault = path.join(home, 'MCodeWorkspace');
    const trimmed = persistedWorkspaceRoot?.trim();
    const migratedLegacy = trimmed === legacyDefault;
    return {
        workspaceRoot: trimmed && !migratedLegacy ? trimmed : home,
        migratedLegacy,
    };
}
export async function writePersistedConnectorSettings(settingsPath, settings) {
    await atomicWriteJson(settingsPath, {
        ...settings,
        updatedAtMs: settings.updatedAtMs ?? Date.now(),
    });
}
export async function readConnectorOwnerLease(ownerPath) {
    try {
        const raw = await readFile(ownerPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object')
            return null;
        const candidate = parsed;
        if ((candidate.ownerKind !== 'electron' && candidate.ownerKind !== 'tui-daemon') ||
            typeof candidate.pid !== 'number' ||
            typeof candidate.instanceId !== 'string' ||
            typeof candidate.updatedAtMs !== 'number') {
            return null;
        }
        return candidate;
    }
    catch {
        return null;
    }
}
export async function writeConnectorOwnerLease(ownerPath, lease) {
    await atomicWriteJson(ownerPath, lease);
}
export async function releaseConnectorOwnerLease(ownerPath, instanceId) {
    const current = await readConnectorOwnerLease(ownerPath);
    if (!current || current.instanceId !== instanceId)
        return;
    await unlink(ownerPath).catch(() => undefined);
}
//# sourceMappingURL=host-state.js.map