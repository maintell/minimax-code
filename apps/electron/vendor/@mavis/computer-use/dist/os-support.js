import os from 'node:os';
import { ComputerUseError } from './contracts.js';
/** The standalone macOS component declares LSMinimumSystemVersion 13.0, which is Darwin 22. */
const MIN_DARWIN_MAJOR = 22;
/** CUA component version whose `--probe-direct-capture` calls macOS 14+ `SCScreenshotManager.captureImage`. */
const DARWIN_22_UNSUPPORTED_PROBE_CUA_VERSION = '0.47.9';
/**
 * Whether this OS can launch the standalone component. Only macOS has a known lower bound;
 * an unparsable kernel release is treated as supported so the component launch decides.
 */
export function isComputerUseOsSupported(platform = process.platform, kernelRelease = os.release()) {
    if (platform !== 'darwin')
        return true;
    const major = Number.parseInt(kernelRelease, 10);
    return !Number.isSafeInteger(major) || major >= MIN_DARWIN_MAJOR;
}
/**
 * CUA 0.47.9's `--probe-direct-capture` calls `SCScreenshotManager.captureImage`, which exists
 * only from macOS 14.0 (Darwin 23); macOS 13 (Darwin 22) has no `SCScreenshotManager` or
 * macOS 15 replayd direct-capture consent prompt, and runtime captures fall back to
 * `screencapture` / SkyLight. Scoped to 0.47.9 so a future CUA upgrade re-evaluates macOS 13.
 */
export function isMacosDirectCaptureProbeSupported(componentVersion, platform = process.platform, kernelRelease = os.release()) {
    if (platform !== 'darwin')
        return false;
    if (componentVersion !== DARWIN_22_UNSUPPORTED_PROBE_CUA_VERSION)
        return true;
    return Number.parseInt(kernelRelease, 10) !== MIN_DARWIN_MAJOR;
}
export function assertComputerUseOsSupported() {
    if (!isComputerUseOsSupported())
        throw new ComputerUseError('computer_os_version_unsupported', 'MiniMax Computer Use requires macOS 13 or later.');
}
//# sourceMappingURL=os-support.js.map