import { readFileSync } from "node:fs";
import path from "node:path";
export let GEN_UI_VENDOR_MANIFEST = 'manifest.json';
function isEntry(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const entry = value;
    return (typeof entry.file === 'string' &&
        /^[A-Za-z0-9._-]+$/u.test(entry.file) &&
        typeof entry.sha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(entry.sha256) &&
        typeof entry.mimeType === 'string' &&
        typeof entry.packageName === 'string' &&
        Number.isSafeInteger(entry.major) &&
        Array.isArray(entry.paths) &&
        entry.paths.every((item) => typeof item === 'string'));
}
/** 清单缺失或格式不对时返回空列表：不做本地映射，页面照常走 CDN。 */
export function loadGenUiVendorManifest(assetRoot, read = (file) => readFileSync(file, 'utf8')) {
    try {
        const parsed = JSON.parse(read(path.join(assetRoot, 'vendor', GEN_UI_VENDOR_MANIFEST)));
        return Array.isArray(parsed.files) ? parsed.files.filter(isEntry) : [];
    }
    catch {
        return [];
    }
}
