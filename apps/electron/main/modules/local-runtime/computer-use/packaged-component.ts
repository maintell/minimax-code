import { prepareInstalledPackagedComponent, prepareInstalledShadowHost } from "@mavis/computer-use";
import path from "node:path";
import { readDesktopDevelopmentComponent, packagedComponentRelease } from "./component-release";
import { readDesktopDevelopmentShadowHost, packagedShadowHostRelease } from "./shadow-host-release";
/** All Desktop permission helpers and execution resolve the same component. */
export async function prepareDesktopComputerUseComponent(dataDir) {
    const development = readDesktopDevelopmentComponent();
    return {
        trustedInstalledComponent: await prepareInstalledPackagedComponent({
            dataDir,
            packagedRoot: development?.packagedRoot ?? path.join(process.resourcesPath, 'resources', 'computer-use'),
            releaseToken: development?.releaseToken ?? packagedComponentRelease,
        }),
    };
}
/**
 * Windows only. The experimental shadow desktop host is a separate sealed component; a build
 * without a registered host reports `shadow_host_missing` and never blocks Computer Use.
 */
export async function prepareDesktopShadowHost(dataDir) {
    if (process.platform !== 'win32')
        return {};
    try {
        const development = readDesktopDevelopmentShadowHost();
        return {
            hostExecutable: await prepareInstalledShadowHost({
                dataDir,
                packagedRoot: development?.packagedRoot ??
                    path.join(process.resourcesPath, 'resources', 'shadow-desktop-host'),
                releaseToken: development?.releaseToken ?? packagedShadowHostRelease,
            }),
        };
    }
    catch (error) {
        const code = error.code;
        return { errorCode: typeof code === 'string' ? code : 'shadow_host_invalid' };
    }
}
