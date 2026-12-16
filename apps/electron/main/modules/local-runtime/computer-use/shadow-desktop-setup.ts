import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { getCategoryLogger } from "../../../utils/logger";
import { shadowDesktopEnabled } from "./shadow-desktop-policy";
const logger = getCategoryLogger('main', 'computer-use');
const execFileAsync = promisify(execFile);
let enabling;
let signingOut;
let announced = false;
// Results that change what a retry finds: it then runs there or reports the new reason.
const RETRY_RESULTS = new Set([
    'enabled',
    'relogon_required',
    'policy_blocked',
]);
function profileDataDir() {
    const dataDir = process.env.MINIMAX_DATA_DIR;
    return dataDir && path.isAbsolute(dataDir) ? dataDir : undefined;
}
/**
 * The profile data directory for the background desktop's own preferences, or undefined when
 * this build has no background desktop: every preference entry then answers `null`, so the
 * settings page and the setup card see the same switch the runtime reads.
 */
function preferenceDataDir() {
    return process.platform === 'win32' && shadowDesktopEnabled() ? profileDataDir() : undefined;
}
async function hostExecutable() {
    const dataDir = profileDataDir();
    if (!dataDir)
        return undefined;
    const { prepareDesktopShadowHost } = await import('./packaged-component');
    return (await prepareDesktopShadowHost(dataDir, (record) => logger.warn('shadow_desktop_host_repaired', { ...record }))).hostExecutable;
}
/** Read-only preflight through the verified host; never prompts. */
export async function readShadowDesktopSupport() {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return 'off';
    try {
        const executable = await hostExecutable();
        if (!executable)
            return 'unknown';
        const { checkShadowSupport } = await import('@mavis/computer-use');
        return await checkShadowSupport(executable);
    }
    catch {
        return 'unknown';
    }
}
/**
 * The user's explicit "turn on": one UAC prompt, handled by the host itself. Concurrent clicks
 * share one prompt. `onEnabled` lets a running CUA utility retry the shadow desktop, also when
 * it takes effect only after a new sign-in or a policy blocks it: the retry reports that reason.
 */
export function enableShadowDesktop(onEnabled) {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return Promise.resolve('failed');
    enabling ?? (enabling = (async () => {
        try {
            const executable = await hostExecutable();
            if (!executable)
                return 'failed';
            const { enableShadowChildSessions } = await import('@mavis/computer-use');
            const result = await enableShadowChildSessions(executable);
            logger.info('shadow_desktop_enable', { result });
            if (RETRY_RESULTS.has(result))
                onEnabled();
            return result;
        }
        catch {
            return 'failed';
        }
    })().finally(() => {
        enabling = undefined;
    }));
    return enabling;
}
/**
 * The setup card's "Sign out now" while the background desktop waits for a new sign-in: an
 * ordinary Windows sign-out (`shutdown /l`, never `/f`), so apps with unsaved work still ask
 * to save or hold it up. Checks again that a new sign-in is pending; never a general sign-out.
 */
export function signOutForShadowDesktop() {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return Promise.resolve('failed');
    signingOut ?? (signingOut = (async () => {
        const support = await readShadowDesktopSupport();
        if (support !== 'relogon_required') {
            logger.info('shadow_desktop_sign_out', { result: 'skipped', support });
            return support === 'unknown' ? 'failed' : 'not_needed';
        }
        const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe');
        try {
            await execFileAsync(executable, ['/l'], { windowsHide: true, timeout: 15000 });
            logger.info('shadow_desktop_sign_out', { result: 'signing_out' });
            return 'signing_out';
        }
        catch (error) {
            logger.warn('shadow_desktop_sign_out', {
                result: 'failed',
                reason: error instanceof Error ? error.message : 'unknown',
            });
            return 'failed';
        }
    })().finally(() => {
        signingOut = undefined;
    }));
    return signingOut;
}
/**
 * Once per app run, after Computer Use first starts on Windows: tells the renderer when child
 * sessions are off so it can offer to turn them on. The renderer decides whether to show it.
 */
export function announceShadowDesktopSetup(send) {
    if (announced || process.platform !== 'win32' || !shadowDesktopEnabled())
        return Promise.resolve();
    announced = true;
    return readShadowDesktopSupport().then((support) => {
        if (support === 'not_enabled')
            send(support);
    });
}
/**
 * At app start on Windows: a host that was killed or caught by a shutdown may have left the
 * user's startup programs switched off. They must not wait for the next Computer Use run; the
 * host is only installed when such a backup exists.
 */
export async function restoreShadowDesktopRegistry() {
    const dataDir = profileDataDir();
    if (process.platform !== 'win32' || !dataDir)
        return;
    try {
        const { reclaimShadowRegistry } = await import('@mavis/computer-use');
        const outcome = await reclaimShadowRegistry(hostExecutable, dataDir);
        if (outcome !== 'none')
            logger.info('shadow_desktop_registry_restore', { outcome });
    }
    catch (error) {
        logger.warn('shadow_desktop_registry_restore', {
            outcome: 'failed',
            reason: error instanceof Error ? error.message : 'unknown',
        });
    }
}
/**
 * The user's setting "use my desktop when the background desktop is unavailable". `null` when
 * there is no background desktop on this build, so the settings page hides the switch.
 */
export async function readUseHostDesktopPreference() {
    const dataDir = preferenceDataDir();
    if (!dataDir)
        return null;
    const { readUseHostDesktop } = await import('@mavis/computer-use');
    return readUseHostDesktop(dataDir);
}
/** Saves the setting from the user's own switch; returns the value now in effect. */
export async function writeUseHostDesktopPreference(value) {
    const dataDir = preferenceDataDir();
    if (!dataDir)
        return null;
    const { readUseHostDesktop, writeUseHostDesktop } = await import('@mavis/computer-use');
    await writeUseHostDesktop(dataDir, value);
    logger.info('shadow_desktop_use_host_desktop', { value });
    return readUseHostDesktop(dataDir);
}
/**
 * Whether the user ever chose the setting: `unset` while no choice was saved, so the setup card
 * offers "Later" instead of turning the user's desktop off. `null` like the setting itself.
 */
export async function readHostDesktopChoicePreference() {
    const dataDir = preferenceDataDir();
    if (!dataDir)
        return null;
    const { readHostDesktopChoice } = await import('@mavis/computer-use');
    const choice = await readHostDesktopChoice(dataDir);
    return choice === undefined ? 'unset' : choice ? 'on' : 'off';
}
/**
 * "Use my desktop this time": lets one conversation run on the user's desktop while the
 * background desktop waits for a new sign-in. Returns whether it was saved.
 */
export async function allowHostDesktopForSessionPreference(sessionId) {
    const dataDir = preferenceDataDir();
    if (!dataDir)
        return null;
    const { allowHostDesktopForSession } = await import('@mavis/computer-use');
    await allowHostDesktopForSession(dataDir, sessionId);
    logger.info('shadow_desktop_use_host_desktop_once', {});
    return true;
}
/** Account kind, default username and whether a credential is stored; never returns a password. */
export async function readShadowDesktopAccount() {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return null;
    try {
        const executable = await hostExecutable();
        if (!executable)
            return null;
        const { readShadowAccountInfo } = await import('@mavis/computer-use');
        return await readShadowAccountInfo(executable);
    }
    catch {
        return null;
    }
}
/** Saves background-desktop credentials into Windows Credential Manager and rearms a live client. */
export async function saveShadowDesktopCredentials(input, onSaved) {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return 'failed';
    try {
        const executable = await hostExecutable();
        if (!executable)
            return 'failed';
        const { saveShadowCredentials } = await import('@mavis/computer-use');
        const result = await saveShadowCredentials(executable, {
            username: input.username,
            password: input.password,
        });
        logger.info('shadow_desktop_credentials_save', { result });
        if (result === 'saved')
            onSaved();
        return result;
    }
    catch {
        return 'failed';
    }
}
/** Removes any stored background-desktop credential from Windows Credential Manager. */
export async function clearShadowDesktopCredentials() {
    if (process.platform !== 'win32' || !shadowDesktopEnabled())
        return false;
    try {
        const executable = await hostExecutable();
        if (!executable)
            return false;
        const { clearShadowCredentials } = await import('@mavis/computer-use');
        const cleared = await clearShadowCredentials(executable);
        logger.info('shadow_desktop_credentials_clear', { cleared });
        return cleared;
    }
    catch {
        return false;
    }
}
export function resetShadowDesktopSetupForTests() {
    enabling = undefined;
    signingOut = undefined;
    announced = false;
}
