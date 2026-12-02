import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
export function usesSshTestInstaller(buildEnv) {
    return buildEnv === 'dev' || buildEnv === 'test' || buildEnv === 'staging';
}
/**
 * The npm channel whose embedded backend matches this Desktop. A packaged CLI
 * serves the environment it was built for, so a test Desktop must not install
 * the staging-built `@preview` package. The channel is written to the remote
 * installation receipt, so managed updates stay on the same backend.
 */
export function sshTestPackageTag(buildEnv) {
    return buildEnv === 'staging' ? 'preview' : 'test';
}
/** The shipped script resolves the selected channel at installation time. */
export function readSshTestInstaller(buildEnv) {
    const resourcesPath = process.resourcesPath;
    const candidates = [
        ...(resourcesPath ? [path.join(resourcesPath, 'resources', 'install-mcode-test.sh')] : []),
        path.resolve(__dirname, '../../../resources/install-mcode-test.sh'),
        path.resolve(__dirname, '../../../../resources/install-mcode-test.sh'),
    ];
    const file = candidates.find((candidate) => existsSync(candidate));
    if (!file)
        throw new Error('The bundled SSH test installer is missing. Rebuild Desktop.');
    const script = readFileSync(file, 'utf8');
    if (!/^\s*MCODE_TEST_CHANNEL='test'$/mu.test(script)) {
        throw new Error('The bundled SSH test installer does not support the test channel.');
    }
    return { script, packageTag: sshTestPackageTag(buildEnv) };
}
