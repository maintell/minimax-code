const QUERY_CHUNK = 500;
export function chunks(values, size = QUERY_CHUNK) {
    const result = [];
    for (let index = 0; index < values.length; index += size) {
        result.push(values.slice(index, index + size));
    }
    return result;
}
//# sourceMappingURL=chunks.js.map