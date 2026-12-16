/**
 * Seed the account-hold `mcode-tools` shims into `<dataDir>/shims/account-hold/`.
 *
 * WHY A SHIM
 * ----------
 * The model reaches App / Connector and multimodal tools by running the
 * `mcode-tools` command inside agent bash. That command authenticates through the
 * host's lease broker and then talks to our server itself — neither its request
 * nor its response passes through this Runtime, so no judgement point here can
 * see it. What this Runtime does own is the PATH of every bash subprocess it
 * spawns, so a same-named shim at the front of PATH is the one place that can
 * stop the command before it starts.
 *
 * The message is the one the platform tool result carries (see
 * `accountOnHoldToolText`): a temporary hold names its end time, a permanent
 * one says so. Contents follow the current hold, so a hold that turns
 * permanent cannot leave a stale end time on disk.
 *
 * Windows gets `.cmd` variants, mirroring the placeholder launchers in
 * `packages/mcode-tools-host/src/resource.ts`; the other platform's form is
 * removed so a stale file cannot shadow a launcher.
 *
 * Idempotent: only rewrites when the on-disk content differs.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { accountHoldDisplayEndAt, accountOnHoldToolText } from '@mavis/agent-tools/desktop';
/** Same command names the real launchers use, so PATH order decides which wins. */
const SHIM_BASE_NAMES = ['mcode-tools', 'mcode-tools-cn', 'mcode-tools-global'];
/** The shim reports a failed command; 127 would read as "not installed". */
const SHIM_EXIT_CODE = 1;
/**
 * Absolute path of the account-hold shim directory.
 * @internal Exported only for focused tests.
 */
export function resolveAccountHoldShimDir(dataDir) {
    return path.join(dataDir, 'shims', 'account-hold');
}
function shimFileName(baseName, isWindows) {
    return isWindows ? `${baseName}.cmd` : baseName;
}
/**
 * POSIX and Windows bodies for one shim. The message goes to stderr so it lands
 * in the Bash tool result the model reads, and the process exits non-zero.
 * @internal Exported only for focused tests.
 */
export function accountHoldShimContents(hold, isWindows) {
    const message = accountOnHoldToolText(accountHoldDisplayEndAt(hold));
    return isWindows
        ? [
            '@echo off',
            `echo ${message} 1>&2`,
            `exit /b ${SHIM_EXIT_CODE}`,
            '',
        ].join('\r\n')
        : [
            '#!/bin/sh',
            '# Managed by MiniMax Code. Do not edit.',
            `echo '${message}' >&2`,
            `exit ${SHIM_EXIT_CODE}`,
            '',
        ].join('\n');
}
/**
 * Seed the shims. Returns the directory to put at the front of PATH.
 * @internal Exported only for focused tests.
 */
export function ensureAccountHoldShim(dataDir, hold, platform = process.platform) {
    const isWindows = platform === 'win32';
    const shimDir = resolveAccountHoldShimDir(dataDir);
    mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    const contents = accountHoldShimContents(hold, isWindows);
    for (const baseName of SHIM_BASE_NAMES) {
        seedFileIfChanged(path.join(shimDir, shimFileName(baseName, isWindows)), contents, isWindows ? 0o600 : 0o755);
        // A form left by the other platform must not shadow a real launcher.
        rmSync(path.join(shimDir, shimFileName(baseName, !isWindows)), { force: true });
    }
    return shimDir;
}
/**
 * The one synchronous input `resolveAgentBashEnvPolicy` reads for the hold.
 *
 * `readHold` is the account-hold service's synchronous entry
 * (`AccountHoldService.currentHold`): it reads the in-memory marker and, when the
 * last confirmation is older than the 60s window, schedules one background
 * re-check whose answer lands on a later command. A bash spawn must never block
 * on the network, so the re-check deliberately does not happen here.
 *
 * The shim directory is seeded lazily and only while a hold is in force, so a
 * Runtime that is not on hold never writes these files.
 */
export function createAccountHoldBashShimResolver(options) {
    const platform = options.platform ?? process.platform;
    return () => {
        const hold = options.readHold();
        if (!hold)
            return undefined;
        return ensureAccountHoldShim(options.dataDir, hold, platform);
    };
}
function seedFileIfChanged(filePath, content, mode) {
    let existing;
    try {
        existing = readFileSync(filePath, 'utf8');
    }
    catch {
        existing = undefined;
    }
    if (existing !== content)
        writeFileSync(filePath, content, { mode });
    try {
        // Repair the execute bit even when the content matched: a shim that is
        // present but not executable would let bash fall through to the launcher.
        chmodSync(filePath, mode);
    }
    catch {
        // Best effort — a read-only dataDir surfaces as a command failure instead.
    }
}
//# sourceMappingURL=account-hold-shim.js.map