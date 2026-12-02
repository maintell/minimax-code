export function createMiniAppDeprecationReporter(warn) {
    const warned = new Set();
    return {
        once(id, replacement) {
            return ((...args) => {
                if (!warned.has(id)) {
                    warned.add(id);
                    warn?.(id);
                }
                return replacement(...args);
            });
        },
    };
}
//# sourceMappingURL=host-connector-deprecation.js.map