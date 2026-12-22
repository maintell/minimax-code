const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
/**
 * Identifier aliases of the run_code tool names JavaScript cannot dot-access. MCP tool names keep
 * their server's "-" (`mcp__mcode-browser__group_status`), and
 * `tools.mcp__mcode-browser__group_status(...)` parses as a subtraction: in the Chrome extension
 * bench the first program of every run failed on it. The alias writes each such character as "_"
 * (`tools.mcp__mcode_browser__group_status`). A name gets no alias when the alias is a tool name
 * of its own (`reserved` too) or two names share it; those keep only `tools["<name>"]`.
 */
export function ptcToolNameAliases(names, reserved = []) {
    const taken = new Set([...names, ...reserved]);
    const owners = new Map();
    for (const name of new Set(names)) {
        if (IDENTIFIER.test(name))
            continue;
        const alias = name.replace(/[^\w$]/gu, '_');
        if (!IDENTIFIER.test(alias) || taken.has(alias))
            continue;
        owners.set(alias, [...(owners.get(alias) ?? []), name]);
    }
    const aliases = new Map();
    for (const [alias, [name, ...others]] of owners) {
        if (name !== undefined && others.length === 0)
            aliases.set(name, alias);
    }
    return aliases;
}
/**
 * The program with each executable `tools.<name>` of an aliased name written as its alias, so the
 * dot form the model writes from a plugin Skill or a tool_search result runs instead of failing as
 * a subtraction, while string literals, template static text and comments keep their exact bytes.
 * An alias is as long as its name, so error positions still match the program.
 */
export function withPtcToolNameAliases(code, aliases) {
    const active = [...aliases].filter(([name]) => code.includes(name));
    if (active.length === 0)
        return code;
    const candidates = collectAliasCandidates(code, active);
    if (candidates.length === 0)
        return code;
    const oracleRewritten = rewriteViaV8ParserOracle(code, candidates);
    if (oracleRewritten !== undefined)
        return oracleRewritten;
    return mapExecutableJsSegments(code, (segment) => applyAliasCandidates(segment, active));
}
function collectAliasCandidates(code, active) {
    const found = [];
    for (const [name, alias] of active) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const pattern = new RegExp(`(?<![\\w$])(tools\\s*\\??\\.\\s*)(${escaped})(?![\\w$-])`, 'gu');
        for (const match of code.matchAll(pattern)) {
            const prefix = match[1] ?? '';
            const nameStart = match.index + prefix.length;
            found.push({ nameStart, nameEnd: nameStart + name.length, alias });
        }
    }
    found.sort((left, right) => left.nameStart - right.nameStart);
    return found;
}
function applyAliasCandidates(segment, active) {
    return active.reduce((text, [name, alias]) => {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const dotAccess = new RegExp(`(?<![\\w$])(tools\\s*\\??\\.\\s*)${escaped}(?![\\w$-])`, 'gu');
        return text.replace(dotAccess, (_match, access) => `${access}${alias}`);
    }, segment);
}
const ASYNC_FUNCTION_CTOR = Object.getPrototypeOf(async function () { }).constructor;
function canParseAsyncBody(source) {
    try {
        return Boolean(ASYNC_FUNCTION_CTOR(source));
    }
    catch {
        return false;
    }
}
/**
 * Uses V8's ECMA-262 parser to classify each candidate occurrence: replacing
 * `<name>` after `tools.` / `tools?.` with the invalid numeric token `0a` is an
 * unconditional SyntaxError in executable code (`tools.0a`), while remaining
 * valid plain ASCII inside any string, comment, template static text or RegExp
 * literal. Returns `undefined` only for inputs `Script` cannot wrap (e.g. ES
 * modules with top-level `import` / `export` or pre-existing syntax errors).
 */
function rewriteViaV8ParserOracle(code, candidates) {
    const allAliased = spliceCandidates(code, candidates, () => true);
    if (!canParseAsyncBody(allAliased))
        return undefined;
    // Fast path for static documents: if replacing every candidate at once still
    // parses, zero candidates sit in executable code (1 parse regardless of N).
    if (canParseAsyncBody(spliceCandidates(code, candidates, () => '0a')))
        return code;
    const executable = new Array(candidates.length).fill(false);
    const collectRange = (lo, hi) => {
        if (hi <= lo)
            return;
        if (lo > 0 || hi < candidates.length) {
            const probed = spliceCandidates(code, candidates, (idx) => idx >= lo && idx < hi ? '0a' : true);
            if (canParseAsyncBody(probed))
                return;
        }
        if (hi - lo === 1) {
            executable[lo] = true;
            return;
        }
        const mid = (lo + hi) >> 1;
        collectRange(lo, mid);
        collectRange(mid, hi);
    };
    collectRange(0, candidates.length);
    return spliceCandidates(code, candidates, (idx) => executable[idx] === true);
}
function spliceCandidates(code, candidates, pick) {
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < candidates.length; i += 1) {
        const item = candidates[i];
        const choice = pick(i);
        if (choice === false)
            continue;
        parts.push(code.slice(cursor, item.nameStart));
        parts.push(typeof choice === 'string' ? choice : item.alias);
        cursor = item.nameEnd;
    }
    parts.push(code.slice(cursor));
    return parts.join('');
}
const NON_CODE_HEAD = /'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?:`|\$\{)|[(){}]|\/(?![/*])/gu;
const TEMPLATE_TAIL = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?:`|\$\{)/y;
const REGEX_BODY = /(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[dgimsuvy]*/y;
const REGEX_PREFIX_KEYWORD = /(?<![\w$.])(?:return|throw|case|delete|void|typeof|instanceof|in|new|yield|await)$/u;
const FOR_HEADER_KEYWORD = /(?<![\w$.])for(?:\s+await)?$/u;
const STMT_HEADER_KEYWORD = /(?<![\w$.])(?:if|while|with)$/u;
const FOR_OF_PREFIX = /(?<!\b(?:const|let|var)\s)(?<![\w$.])of$/u;
function mapExecutableJsSegments(code, rewrite) {
    const out = [];
    const state = { templateExprBraces: [], parenKinds: [], prevCodeTail: '' };
    let codeStart = 0;
    NON_CODE_HEAD.lastIndex = 0;
    while (NON_CODE_HEAD.lastIndex < code.length) {
        const match = NON_CODE_HEAD.exec(code);
        if (!match)
            break;
        const codeChunk = code.slice(codeStart, match.index);
        const trimmed = codeChunk.trimEnd();
        if (trimmed.length > 0)
            state.prevCodeTail = trimmed.slice(-24);
        const spanEnd = advanceNonCodeToken(code, match.index, match[0], state);
        if (spanEnd === undefined)
            continue;
        if (codeChunk.length > 0)
            out.push(rewrite(codeChunk));
        out.push(code.slice(match.index, spanEnd));
        codeStart = spanEnd;
        NON_CODE_HEAD.lastIndex = spanEnd;
    }
    if (codeStart < code.length)
        out.push(rewrite(code.slice(codeStart)));
    return out.join('');
}
function advanceNonCodeToken(code, tokenStart, token, state) {
    if (token === '(' || token === ')')
        return recordParenToken(token, state);
    if (token === '{' || token === '}')
        return advanceBraceToken(code, tokenStart, token, state);
    if (token === '/')
        return scanRegexLiteral(code, tokenStart, state);
    if (token.startsWith('//') || token.startsWith('/*'))
        return tokenStart + token.length;
    if (token.startsWith('`') && token.endsWith('${')) {
        state.templateExprBraces.push(1);
        state.prevCodeTail = '${';
        return tokenStart + token.length;
    }
    state.prevCodeTail = '"';
    return tokenStart + token.length;
}
function advanceBraceToken(code, tokenStart, token, state) {
    if (token === '}')
        return closeTemplateExprBrace(code, tokenStart, state);
    const top = state.templateExprBraces.length - 1;
    if (top >= 0)
        state.templateExprBraces[top] = (state.templateExprBraces[top] ?? 0) + 1;
    return undefined;
}
function recordParenToken(token, state) {
    if (token === '(') {
        let kind = 'expr';
        if (FOR_HEADER_KEYWORD.test(state.prevCodeTail))
            kind = 'for';
        else if (STMT_HEADER_KEYWORD.test(state.prevCodeTail))
            kind = 'stmt';
        state.parenKinds.push(kind);
        state.prevCodeTail = '(';
        return undefined;
    }
    const closed = state.parenKinds.pop();
    state.prevCodeTail = closed === 'for' || closed === 'stmt' ? 'if()' : ')';
    return undefined;
}
function scanRegexLiteral(code, slashIndex, state) {
    if (!canStartRegexLiteral(state.prevCodeTail, state.parenKinds.at(-1) === 'for')) {
        return undefined;
    }
    REGEX_BODY.lastIndex = slashIndex + 1;
    if (!REGEX_BODY.exec(code))
        return undefined;
    state.prevCodeTail = '/';
    return REGEX_BODY.lastIndex;
}
function canStartRegexLiteral(prev, inForHeader) {
    if (prev.length === 0 || prev === 'if()' || prev.endsWith('=>'))
        return true;
    if (prev.endsWith('++') || prev.endsWith('--'))
        return false;
    if (inForHeader && FOR_OF_PREFIX.test(prev))
        return true;
    return /[([{},;:?!=+*%&|^~<>]$/u.test(prev) || REGEX_PREFIX_KEYWORD.test(prev);
}
function closeTemplateExprBrace(code, tokenStart, state) {
    const top = state.templateExprBraces.length - 1;
    if (top < 0)
        return undefined;
    const remaining = (state.templateExprBraces[top] ?? 1) - 1;
    if (remaining > 0) {
        state.templateExprBraces[top] = remaining;
        return undefined;
    }
    state.templateExprBraces.pop();
    TEMPLATE_TAIL.lastIndex = tokenStart + 1;
    const tail = TEMPLATE_TAIL.exec(code);
    if (!tail)
        return code.length;
    if (tail[0].endsWith('${')) {
        state.templateExprBraces.push(1);
        state.prevCodeTail = '${';
    }
    else {
        state.prevCodeTail = '"';
    }
    return TEMPLATE_TAIL.lastIndex;
}
//# sourceMappingURL=tool-name-alias.js.map