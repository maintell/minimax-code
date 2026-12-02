import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { PLUGIN_APPEARANCE_MAX_FILE_BYTES, PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES } from "@mavis/shared/plugin-appearance";
/**
 * Appearance cache under `<dataDir>/v2/appearance-cache/` (design §3):
 *
 *   <root>/index.json                                    resolved, currently effective appearance
 *   <root>/<pluginKeyHash>/<contentDigestKey>/<unit>/…   materialized files of one unit
 *
 * A unit is a font (`font-<id>`, the font files at their package-relative paths), a wallpaper
 * (`wallpaper-<id>`, its image, or its video and poster) or a page directory (`page-<slot>`,
 * the entry's directory). Units are written to a staging directory
 * and renamed into place, so a unit directory is either complete or absent. Each unit keeps a
 * manifest of file sizes to detect a damaged cache. Cold start reads only this directory.
 */
export let PLUGIN_APPEARANCE_PROTOCOL = 'mcode-appearance';
export let PLUGIN_APPEARANCE_INDEX_FILE = 'index.json';
const UNIT_MANIFEST_FILE = '.mcode-unit.json';
const STAGING_PREFIX = '.staging-';
/** Spec 1.7, from `@mavis/shared/plugin-appearance` so the cache and the reader agree. */
export let MAX_FILE_BYTES = PLUGIN_APPEARANCE_MAX_FILE_BYTES;
export let MAX_PAGE_DIRECTORY_BYTES = PLUGIN_APPEARANCE_MAX_PAGE_DIRECTORY_BYTES;
const MAX_PAGE_FILES = 10000;
export function createEmptyPluginAppearanceIndex() {
    return { version: 1, revision: -1, pages: {}, themes: [], fonts: [] };
}
export class PluginAppearanceCacheError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PluginAppearanceCacheError';
    }
}

// ─── Paths and URLs ─────────────────────────────────────────────────────────
export function unitDirectory(cacheRoot, ref) {
    return path.join(cacheRoot, ref.keyHash, ref.digestKey, ref.unit);
}
export function pluginAppearanceUrl(ref, relativePath) {
    const encoded = relativePath.split('/').map(encodeURIComponent).join('/');
    return `${PLUGIN_APPEARANCE_PROTOCOL}://${ref.keyHash}/${ref.digestKey}/${ref.unit}/${encoded}`;
}
/** Normalizes a package-relative path; null for absolute, parent-escaping or odd paths. */
export function normalizePackageRelativePath(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024)
        return null;
    if (value.includes('\u0000') || value.includes('\\') || value.includes(':'))
        return null;
    if (value.startsWith('/'))
        return null;
    const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0 || segments.some((segment) => segment === '..'))
        return null;
    return segments.join('/');
}
/**
 * Whether `child` is `parent` or inside it. `pathApi` defaults to this platform's rules; tests pass
 * `path.win32` to check drive letters, backslashes and case-insensitive names (verify B3).
 */
export function isPathInside(parent, child, pathApi = path) {
    const relative = pathApi.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !pathApi.isAbsolute(relative));
}
async function resolveSourceFile(realRoot, packageRelative) {
    const real = await fsp.realpath(path.join(realRoot, ...packageRelative.split('/')));
    if (!isPathInside(realRoot, real)) {
        throw new PluginAppearanceCacheError(`file escapes the plugin package: ${packageRelative}`);
    }
    const stat = await fsp.stat(real);
    if (!stat.isFile())
        throw new PluginAppearanceCacheError(`not a file: ${packageRelative}`);
    if (stat.size > MAX_FILE_BYTES) {
        throw new PluginAppearanceCacheError(`file too large: ${packageRelative}`);
    }
    return { realPath: real, size: stat.size };
}
async function copyInto(stagingDir, unitRelative, source) {
    const target = path.join(stagingDir, ...unitRelative.split('/'));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.copyFile(source, target);
}
async function writeUnit(cacheRoot, ref, fill) {
    const finalDir = unitDirectory(cacheRoot, ref);
    if (await verifyUnit(cacheRoot, ref))
        return;
    const parent = path.dirname(finalDir);
    await fsp.mkdir(parent, { recursive: true });
    const stagingDir = path.join(parent, `${STAGING_PREFIX}${ref.unit}-${randomBytes(6).toString('hex')}`);
    await fsp.mkdir(stagingDir);
    try {
        const files = await fill(stagingDir);
        const manifest = { files };
        await fsp.writeFile(path.join(stagingDir, UNIT_MANIFEST_FILE), JSON.stringify(manifest));
        // A damaged unit with the same digest is moved aside before the complete one takes its place.
        if (fs.existsSync(finalDir)) {
            const discarded = `${stagingDir}-discarded`;
            await fsp.rename(finalDir, discarded);
            await fsp.rm(discarded, { recursive: true, force: true });
        }
        await fsp.rename(stagingDir, finalDir);
    }
    catch (error) {
        await fsp.rm(stagingDir, { recursive: true, force: true });
        if (await verifyUnit(cacheRoot, ref))
            return; // A concurrent writer completed it.
        throw error;
    }
}
/** Copies listed package files (font files) into a unit, keeping their package-relative paths. */
export async function materializeFileUnit(cacheRoot, ref, packageRoot, packageRelativePaths) {
    await writeUnit(cacheRoot, ref, async (stagingDir) => {
        const realRoot = await fsp.realpath(packageRoot);
        const files = {};
        for (const raw of packageRelativePaths) {
            const relative = normalizePackageRelativePath(raw);
            if (!relative)
                throw new PluginAppearanceCacheError(`invalid path: ${raw}`);
            if (files[relative] !== undefined)
                continue;
            const source = await resolveSourceFile(realRoot, relative);
            await copyInto(stagingDir, relative, source.realPath);
            files[relative] = source.size;
        }
        return files;
    });
}
/**
 * Copies a page directory (the entry's directory) into a unit. Files may be symlinks only when
 * they resolve inside the same page directory; symlinked directories are rejected.
 */
export async function materializeDirectoryUnit(cacheRoot, ref, packageRoot, packageRelativeDirectory) {
    await writeUnit(cacheRoot, ref, async (stagingDir) => {
        const realRoot = await fsp.realpath(packageRoot);
        const relativeDir = normalizePackageRelativePath(packageRelativeDirectory);
        if (!relativeDir)
            throw new PluginAppearanceCacheError('page directory is the package root');
        const realDir = await fsp.realpath(path.join(realRoot, ...relativeDir.split('/')));
        if (!isPathInside(realRoot, realDir) || realDir === realRoot) {
            throw new PluginAppearanceCacheError('page directory escapes the plugin package');
        }
        const files = {};
        let total = 0;
        let count = 0;
        const walk = async (absoluteDir, relativePrefix) => {
            const entries = await fsp.readdir(absoluteDir, { withFileTypes: true });
            for (const entry of entries) {
                const absolute = path.join(absoluteDir, entry.name);
                const relative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    await walk(absolute, relative);
                    continue;
                }
                let source = absolute;
                if (entry.isSymbolicLink()) {
                    const real = await fsp.realpath(absolute);
                    if (!isPathInside(realDir, real)) {
                        throw new PluginAppearanceCacheError(`symlink escapes the page directory: ${relative}`);
                    }
                    if (!(await fsp.stat(real)).isFile()) {
                        throw new PluginAppearanceCacheError(`symlinked directory in page: ${relative}`);
                    }
                    source = real;
                }
                else if (!entry.isFile()) {
                    continue;
                }
                const stat = await fsp.stat(source);
                if (stat.size > MAX_FILE_BYTES) {
                    throw new PluginAppearanceCacheError(`file too large: ${relative}`);
                }
                total += stat.size;
                count += 1;
                if (total > MAX_PAGE_DIRECTORY_BYTES || count > MAX_PAGE_FILES) {
                    throw new PluginAppearanceCacheError('page directory too large');
                }
                await copyInto(stagingDir, relative, source);
                files[relative] = stat.size;
            }
        };
        await walk(realDir, '');
        return files;
    });
}
// ─── Verification ───────────────────────────────────────────────────────────
function readManifestSync(unitDir) {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(unitDir, UNIT_MANIFEST_FILE), 'utf8'));
        if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object')
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function fileMatchesSync(unitDir, relative, size) {
    try {
        const stat = fs.lstatSync(path.join(unitDir, ...relative.split('/')));
        return stat.isFile() && stat.size === size;
    }
    catch {
        return false;
    }
}
/** Whether one file of a unit is listed in its manifest with the size it has on disk. */
export function isUnitFileIntactSync(cacheRoot, ref, relative) {
    const unitDir = unitDirectory(cacheRoot, ref);
    const manifest = readManifestSync(unitDir);
    return !!manifest && fileMatchesSync(unitDir, relative, manifest.files[relative]);
}
/** Synchronous check used on the first-paint path: manifest present, every file intact. */
export function verifyUnitSync(cacheRoot, ref, required = []) {
    const unitDir = unitDirectory(cacheRoot, ref);
    const manifest = readManifestSync(unitDir);
    if (!manifest)
        return false;
    if (required.some((relative) => manifest.files[relative] === undefined))
        return false;
    return Object.entries(manifest.files).every(([relative, size]) => fileMatchesSync(unitDir, relative, size));
}
export async function verifyUnit(cacheRoot, ref, required = []) {
    const unitDir = unitDirectory(cacheRoot, ref);
    let manifest;
    try {
        manifest = JSON.parse(await fsp.readFile(path.join(unitDir, UNIT_MANIFEST_FILE), 'utf8'));
        if (!manifest || typeof manifest.files !== 'object' || manifest.files === null)
            return false;
    }
    catch {
        return false;
    }
    if (required.some((relative) => manifest.files[relative] === undefined))
        return false;
    for (const [relative, size] of Object.entries(manifest.files)) {
        try {
            const stat = await fsp.lstat(path.join(unitDir, ...relative.split('/')));
            if (!stat.isFile() || stat.size !== size)
                return false;
        }
        catch {
            return false;
        }
    }
    return true;
}
// ─── Index ──────────────────────────────────────────────────────────────────
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isUnitRef(value) {
    return (isRecord(value) &&
        typeof value.keyHash === 'string' &&
        /^[0-9a-f]{16}$/.test(value.keyHash) &&
        typeof value.digestKey === 'string' &&
        /^[0-9a-f]{24}$/.test(value.digestKey) &&
        typeof value.unit === 'string' &&
        /^(?:font|page|wallpaper)-[a-z0-9-]{1,64}$/.test(value.unit));
}
function isRef(value) {
    return isRecord(value) && typeof value.pluginKey === 'string' && typeof value.itemId === 'string';
}
function readIndexedTheme(value) {
    if (!isRecord(value) || !isRef(value.ref) || !isRecord(value.theme))
        return undefined;
    if (!Array.isArray(value.units) || !value.units.every(isUnitRef))
        return undefined;
    if (typeof value.theme.id !== 'string' || !isRecord(value.theme.modes))
        return undefined;
    return value;
}
function readIndexedFont(value) {
    if (!isRecord(value) || !isRef(value.ref) || !isRecord(value.font))
        return undefined;
    if (!Array.isArray(value.units) || !value.units.every(isUnitRef))
        return undefined;
    if (typeof value.font.value !== 'string' || typeof value.font.family !== 'string') {
        return undefined;
    }
    if (!Array.isArray(value.font.files) || !Array.isArray(value.font.fallback))
        return undefined;
    return value;
}
function readIndexedWallpaper(value) {
    if (!isRecord(value) || !isRef(value.ref) || !isUnitRef(value.unit))
        return undefined;
    if (typeof value.still !== 'string')
        return undefined;
    if (value.video !== undefined && typeof value.video !== 'string')
        return undefined;
    const wallpaper = value.wallpaper;
    if (!isRecord(wallpaper) || typeof wallpaper.imageUrl !== 'string')
        return undefined;
    if (wallpaper.kind !== 'image' && wallpaper.kind !== 'video')
        return undefined;
    if (!isRecord(wallpaper.appearance))
        return undefined;
    return value;
}
function readIndexedPage(value, slot) {
    if (!isRecord(value) || !isRef(value.ref) || value.slot !== slot)
        return undefined;
    if (!isUnitRef(value.unit) || typeof value.entry !== 'string' || typeof value.url !== 'string') {
        return undefined;
    }
    if (!isRecord(value.settings) || typeof value.pluginKey !== 'string')
        return undefined;
    return value;
}
/** Reads index.json; a missing or damaged file yields an empty index (everything default). */
export function readPluginAppearanceIndexSync(cacheRoot) {
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(path.join(cacheRoot, PLUGIN_APPEARANCE_INDEX_FILE), 'utf8'));
    }
    catch {
        return createEmptyPluginAppearanceIndex();
    }
    if (!isRecord(raw) || raw.version !== 1)
        return createEmptyPluginAppearanceIndex();
    const index = createEmptyPluginAppearanceIndex();
    if (typeof raw.revision === 'number')
        index.revision = raw.revision;
    const theme = readIndexedTheme(raw.theme);
    if (theme)
        index.theme = theme;
    const uiFont = readIndexedFont(raw.uiFont);
    if (uiFont)
        index.uiFont = uiFont;
    const codeFont = readIndexedFont(raw.codeFont);
    if (codeFont)
        index.codeFont = codeFont;
    const wallpaper = readIndexedWallpaper(raw.wallpaper);
    if (wallpaper)
        index.wallpaper = wallpaper;
    const pages = isRecord(raw.pages) ? raw.pages : {};
    for (const slot of ['boot', 'pet']) {
        const page = readIndexedPage(pages[slot], slot);
        if (page)
            index.pages[slot] = page;
    }
    if (Array.isArray(raw.themes)) {
        index.themes = raw.themes.filter((option) => isRecord(option) && typeof option.id === 'string' && typeof option.label === 'string');
    }
    if (Array.isArray(raw.fonts)) {
        index.fonts = raw.fonts.filter((option) => isRecord(option) && typeof option.value === 'string' && typeof option.family === 'string');
    }
    return index;
}
export async function writePluginAppearanceIndex(cacheRoot, index) {
    await fsp.mkdir(cacheRoot, { recursive: true });
    const target = path.join(cacheRoot, PLUGIN_APPEARANCE_INDEX_FILE);
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(temporary, JSON.stringify(index, null, 2));
    try {
        await fsp.rename(temporary, target);
    }
    catch (error) {
        await fsp.rm(temporary, { force: true });
        throw error;
    }
}
export function indexUnitRefs(index) {
    return [
        ...(index.theme?.units ?? []),
        ...(index.uiFont?.units ?? []),
        ...(index.codeFont?.units ?? []),
        ...(index.wallpaper ? [index.wallpaper.unit] : []),
        ...Object.values(index.pages).flatMap((page) => (page ? [page.unit] : [])),
    ];
}
/**
 * Removes one unit, then its content version and plugin directories when they are left empty.
 */
export async function removeUnit(cacheRoot, ref) {
    const unitDir = unitDirectory(cacheRoot, ref);
    await fsp.rm(unitDir, { recursive: true, force: true });
    for (const dir of [path.dirname(unitDir), path.dirname(path.dirname(unitDir))]) {
        try {
            await fsp.rmdir(dir);
        }
        catch {
            return; // Not empty (another unit or version is still there), or already gone.
        }
    }
}
/**
 * Removes content versions the index no longer references and abandoned staging directories.
 * Run once per process before any page is shown, so a displayed page never loses its files.
 */
export async function collectPluginAppearanceGarbage(cacheRoot, index, keep = []) {
    const referenced = new Set([...indexUnitRefs(index), ...keep].map((ref) => `${ref.keyHash}/${ref.digestKey}`));
    let keyDirs;
    try {
        keyDirs = await fsp.readdir(cacheRoot, { withFileTypes: true });
    }
    catch {
        return;
    }
    for (const keyDir of keyDirs) {
        if (!keyDir.isDirectory()) {
            if (keyDir.name.endsWith('.tmp'))
                await fsp.rm(path.join(cacheRoot, keyDir.name), { force: true });
            continue;
        }
        const keyPath = path.join(cacheRoot, keyDir.name);
        const digestDirs = await fsp.readdir(keyPath, { withFileTypes: true }).catch(() => []);
        let kept = 0;
        for (const digestDir of digestDirs) {
            if (referenced.has(`${keyDir.name}/${digestDir.name}`)) {
                kept += 1;
                const unitPath = path.join(keyPath, digestDir.name);
                for (const unit of await fsp.readdir(unitPath).catch(() => [])) {
                    if (unit.startsWith(STAGING_PREFIX)) {
                        await fsp.rm(path.join(unitPath, unit), { recursive: true, force: true });
                    }
                }
                continue;
            }
            await fsp.rm(path.join(keyPath, digestDir.name), { recursive: true, force: true });
        }
        if (kept === 0)
            await fsp.rm(keyPath, { recursive: true, force: true });
    }
}
