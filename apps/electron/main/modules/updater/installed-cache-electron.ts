import { app } from "electron";
import { ElectronAppAdapter } from "electron-updater/out/ElectronAppAdapter";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { createInstalledUpdateCache } from "./installed-cache";
import { isChecking, isDownloading, hasUpdateReady } from "./state";
import { getCategoryLogger } from "../../utils/logger";
let cache;
/** Use electron-updater's platform root and this installed app's channel-specific config. */
async function resolveCacheDir() {
    if (!app.isPackaged)
        return undefined;
    const adapter = new ElectronAppAdapter(app);
    const config = parse(await readFile(adapter.appUpdateConfigPath, 'utf8'));
    const name = config && typeof config === 'object' ? Reflect.get(config, 'updaterCacheDirName') : undefined;
    if (typeof name !== 'string' || !/^[\w.@-]+$/u.test(name) || name === '.' || name === '..')
        return undefined;
    return path.join(adapter.baseCachePath, name);
}
export function getInstalledUpdateCache() {
    return (cache ?? (cache = createInstalledUpdateCache({
        userDataDir: app.getPath('userData'),
        resolveCacheDir,
        currentVersion: () => app.getVersion(),
        isBusy: () => isChecking() || isDownloading() || hasUpdateReady(),
        platform: process.platform,
    })));
}
/** Best effort bookkeeping must never delay native update staging or prevent installation. */
export async function recordInstalledUpdateDownload(file, version) {
    try {
        await getInstalledUpdateCache().record(file, version);
    }
    catch {
        getCategoryLogger('update').warn('[Updater] 安装包清理记录保存失败，保留下载文件');
    }
}
