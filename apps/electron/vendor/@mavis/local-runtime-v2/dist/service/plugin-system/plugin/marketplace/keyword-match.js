/**
 * Plugin keyword rules shared with archon-server's Marketplace and installed
 * lists: the whole keyword verbatim in one field, or every whitespace part
 * verbatim or through one of its terms. Terms are Latin words starting a text
 * word and Han bigrams, since Chinese has no word boundaries; a lone Han
 * character or one-letter word only matches verbatim. An empty keyword matches
 * everything.
 */
export function pluginMatchesKeyword(texts, keyword) {
    const query = normalizedSearchText(keyword);
    if (!query)
        return true;
    const fields = texts
        .filter((value) => value !== undefined)
        .map(normalizedSearchText);
    // Checked per field: a keyword carrying a newline must not join two fields.
    if (fields.some((field) => field.includes(query)))
        return true;
    // Parts and terms hold no whitespace, so they never span the separator.
    const text = fields.join('\n');
    const words = text.match(LATIN_WORD) ?? [];
    return query
        .split(/\s+/u)
        .filter(Boolean)
        .every((part) => text.includes(part) ||
        keywordTerms(part).some((term) => HAN_START.test(term) ? text.includes(term) : words.some((word) => word.startsWith(term))));
}
const LATIN_WORD = /[\p{Script=Latin}\p{Nd}]+/gu;
const KEYWORD_RUN = /[\p{Script=Latin}\p{Nd}]+|\p{Script=Han}+/gu;
const HAN_START = /^\p{Script=Han}/u;
function normalizedSearchText(value) {
    return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
function keywordTerms(part) {
    return (part.match(KEYWORD_RUN) ?? []).flatMap((run) => {
        const chars = [...run];
        if (!HAN_START.test(run))
            return chars.length >= 2 ? [run] : [];
        return chars.slice(0, -1).map((char, index) => char + (chars[index + 1] ?? ''));
    });
}
//# sourceMappingURL=keyword-match.js.map