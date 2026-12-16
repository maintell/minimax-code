const loaders = new Map();
/** Called only by the packaged Utility bundle entry, before entry.ts evaluates. */
export function registerBundledEsmImports(entries) {
    for (const [specifier, load] of Object.entries(entries))
        loaders.set(specifier, load);
}
export function importBundledEsm(specifier) {
    return loaders.get(specifier)?.();
}
