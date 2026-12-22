/**
 * Power Management Module
 *
 * Owns the lifecycle of Electron's `powerSaveBlocker` assertion(s). The
 * effective assertion is derived from five independent inputs:
 *
 * - `keepAwakeEnabled` — user-controlled toggle (`config.keepAwake`).
 * - `remoteAccessEnabled` — this computer currently has an RC producer binding.
 * - `localWorkActive` — the local Runtime has a running Turn or an enabled
 *   scheduled task.
 * - `onExternalPower` — the OS reports that this computer is connected to AC power.
 * - `computerUseActive` — true while an eligible Turn may drive the screen,
 *   so the display must NOT sleep.
 *
 * Effective mode summary (see `computeMode`):
 *
 * - CU active → `display-sleep`, regardless of the other inputs.
 * - keep-awake + AC power + (RC producer binding or local work) → `app-suspension`.
 * - every other combination → `off`.
 *
 * Invariants enforced by `reconcile`:
 *   1. Mode switches start the new assertion BEFORE stopping the old one
 *      so the process never holds zero assertions during the transition
 *      (avoids a momentary gap where the OS could decide to sleep).
 *   2. Same-mode reconciliation is a no-op — no churn on the underlying
 *      `powerSaveBlocker` id.
 *   3. `'off'` releases all assertions; subsequent re-enable starts a
 *      fresh id.
 *
 * Callers MUST NOT touch `electron.powerSaveBlocker` directly — go
 * through the setters in this module. The legacy
 * `start/stop/isActive` helpers have been removed; there is no
 * compatibility wrapper.
 */

import { powerSaveBlocker, powerMonitor } from "electron";
import logger from "../../utils/logger";
// Module-level state — single source of truth for the reconciler.
const state = {
    keepAwakeEnabled: false,
    remoteAccessEnabled: false,
    computeConnectorEnabled: false,
    computeConnectorWorkActive: false,
    localWorkActive: false,
    onExternalPower: false,
    computerUseActive: false,
};
/** Back-to-back Turns must not churn the OS assertion between them. */
const LOCAL_WORK_RELEASE_DELAY_MS = 30000;
const CONNECTOR_WORK_RELEASE_DELAY_MS = 30000;
let localWorkReleaseTimer = null;
let connectorWorkReleaseTimer = null;
let currentMode = 'off';
let currentBlockerId = null;
let monitoringPowerSource = false;
const handleAcPower = () => {
    state.onExternalPower = true;
    reconcile();
};
const handleBatteryPower = () => {
    state.onExternalPower = false;
    reconcile();
};
/**
 * Derive the effective `powerSaveBlocker` mode from the current inputs.
 *
 * CU active forces `'display-sleep'` regardless of `keepAwakeEnabled`,
 * because CU is actively driving the mouse/keyboard/screen — letting
 * the display sleep mid-action breaks user-visible behavior even more
 * than the user's stated "let me sleep" preference.
 */
function computeMode(input) {
    if (input.computerUseActive)
        return 'display-sleep';
    // Prevent OS App Nap / mid-command sleep whenever a cloud chat is actively
    // running a command or background job on this computer, even with the window hidden.
    if (input.computeConnectorWorkActive)
        return 'app-suspension';
    const hasWork = input.remoteAccessEnabled || input.computeConnectorEnabled || input.localWorkActive;
    if (input.keepAwakeEnabled && hasWork && input.onExternalPower) {
        return 'app-suspension';
    }
    return 'off';
}
/**
 * Reconcile the OS-level assertion to match the effective mode.
 *
 * Order matters: start the new assertion FIRST, then stop the old one,
 * so the process is never in a zero-assertion state during the swap.
 * If the new mode is `'off'`, we just stop the current id (no new
 * assertion to acquire).
 */
function reconcile() {
    const nextMode = computeMode(state);
    if (nextMode === currentMode) {
        // Same mode — no churn. Common during repeated identical setter
        // calls (e.g. UI re-emit on focus, daemon echo).
        return;
    }
    let nextBlockerId = null;
    if (nextMode !== 'off') {
        const electronType = nextMode === 'app-suspension' ? 'prevent-app-suspension' : 'prevent-display-sleep';
        try {
            nextBlockerId = powerSaveBlocker.start(electronType);
            logger.info(`[Power] Started ${nextMode} blocker (id: ${nextBlockerId})`);
        }
        catch (error) {
            logger.error(`[Power] Failed to start ${nextMode} blocker: ${error}`);
            // Bail out — leave the previous assertion in place rather than
            // dropping into 'off' silently. Next setter call will retry.
            return;
        }
    }
    // Release the old assertion AFTER the new one is held. If start()
    // above threw, we returned early and the old one is still active.
    if (currentBlockerId !== null) {
        try {
            if (powerSaveBlocker.isStarted(currentBlockerId)) {
                powerSaveBlocker.stop(currentBlockerId);
                logger.info(`[Power] Stopped ${currentMode} blocker (id: ${currentBlockerId})`);
            }
        }
        catch (error) {
            // Log but don't throw — the new assertion (if any) is already
            // held; failing to release the old one is a leak, not a safety
            // issue, and Electron normally cleans them up on app exit.
            logger.error(`[Power] Failed to stop ${currentMode} blocker: ${error}`);
        }
    }
    currentMode = nextMode;
    currentBlockerId = nextBlockerId;
}
/**
 * Set the user's keep-awake preference (mirrors `config.keepAwake`).
 *
 * Idempotent: passing the current value reconciles to the same mode
 * (no-op at the OS layer).
 */
export function setKeepAwakeEnabled(enabled) {
    state.keepAwakeEnabled = enabled;
    reconcile();
}
/**
 * Start observing the power source. Unknown power state fails closed so an
 * unavailable OS query cannot unexpectedly drain a laptop battery.
 */
export function startPowerSourceMonitoring() {
    if (monitoringPowerSource)
        return;
    try {
        state.onExternalPower = !powerMonitor.isOnBatteryPower();
    }
    catch (error) {
        state.onExternalPower = false;
        logger.error(`[Power] Failed to read power source: ${error}`);
    }
    powerMonitor.on('on-ac', handleAcPower);
    powerMonitor.on('on-battery', handleBatteryPower);
    monitoringPowerSource = true;
    reconcile();
}
/** Being available as an RC producer is one of the reasons keep-awake applies. */
export function setRemoteAccessEnabled(enabled) {
    state.remoteAccessEnabled = enabled;
    reconcile();
}
/** Having Cloud chat access enabled participates in keep-awake while on AC power. */
export function setComputeConnectorEnabled(enabled) {
    state.computeConnectorEnabled = enabled;
    reconcile();
}
function clearConnectorWorkReleaseTimer() {
    if (connectorWorkReleaseTimer === null)
        return;
    clearTimeout(connectorWorkReleaseTimer);
    connectorWorkReleaseTimer = null;
}
/**
 * Hold app-suspension while a cloud conversation is actively executing commands
 * or background shell jobs on this computer, with a 30s release grace window.
 */
export function setComputeConnectorWorkActive(active) {
    if (active) {
        clearConnectorWorkReleaseTimer();
        state.computeConnectorWorkActive = true;
        reconcile();
        return;
    }
    if (!state.computeConnectorWorkActive || connectorWorkReleaseTimer !== null)
        return;
    connectorWorkReleaseTimer = setTimeout(() => {
        connectorWorkReleaseTimer = null;
        state.computeConnectorWorkActive = false;
        reconcile();
    }, CONNECTOR_WORK_RELEASE_DELAY_MS);
    connectorWorkReleaseTimer.unref?.();
}
function clearLocalWorkReleaseTimer() {
    if (localWorkReleaseTimer === null)
        return;
    clearTimeout(localWorkReleaseTimer);
    localWorkReleaseTimer = null;
}
/**
 * Set whether the local Runtime has work. Called only from Electron main's
 * utility lifecycle; renderer state must never write this flag. Work starting
 * applies at once, and work ending applies after a short delay.
 */
export function setLocalWorkActive(active) {
    if (active) {
        clearLocalWorkReleaseTimer();
        state.localWorkActive = true;
        reconcile();
        return;
    }
    if (!state.localWorkActive || localWorkReleaseTimer !== null)
        return;
    localWorkReleaseTimer = setTimeout(() => {
        localWorkReleaseTimer = null;
        state.localWorkActive = false;
        reconcile();
    }, LOCAL_WORK_RELEASE_DELAY_MS);
    localWorkReleaseTimer.unref?.();
}
/**
 * Set the Computer Use active flag.
 *
 * Called only from Electron main's CUA utility lifecycle. The sibling driver
 * reports its authoritative in-flight request count; renderer state must never
 * write this flag. Idempotent repeated values are a no-op at the OS layer.
 */
export function setComputerUseActive(active) {
    state.computerUseActive = active;
    reconcile();
}
/**
 * Release all power save assertions held by this module. Called on
 * app quit so the OS doesn't think we're still pinning the system
 * awake after the process exits (Electron normally cleans up, but
 * being explicit makes shutdown traces easier to read).
 */
export function stopPowerSaveBlocker() {
    if (monitoringPowerSource) {
        powerMonitor.removeListener('on-ac', handleAcPower);
        powerMonitor.removeListener('on-battery', handleBatteryPower);
        monitoringPowerSource = false;
    }
    clearLocalWorkReleaseTimer();
    clearConnectorWorkReleaseTimer();
    state.keepAwakeEnabled = false;
    state.remoteAccessEnabled = false;
    state.computeConnectorEnabled = false;
    state.computeConnectorWorkActive = false;
    state.localWorkActive = false;
    state.onExternalPower = false;
    state.computerUseActive = false;
    reconcile();
}
/**
 * Test-only inspector: report the effective mode currently held.
 * Production code should not branch on this — always go through the
 * setters and let the reconciler do the work.
 */
export function getCurrentPowerSaveMode() {
    return currentMode;
}
