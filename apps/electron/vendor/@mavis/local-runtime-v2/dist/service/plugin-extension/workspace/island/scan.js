import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isElementName } from '@mavis/shared/plugin-extension';
import { EXTENSION_JSX_IMPORT_SOURCE, EXTENSION_SDK_SPECIFIERS, EXTENSION_TESTING_SPECIFIER, } from '../../contracts.js';
import { isDigestExcludedPath } from '../candidate.js';
import { diagnosticAt, findJsxPragmaDiagnostics, isExtensionSourceFile, isInlineFunction, isTypeOnlyNode, isValueReference, parseSource, sourceValueSymbols, unwrapExpression, } from '../syntax.js';
/**
 * Static reading of Islands (Island design §5.2): the `<Island module>` literals of the hooks, which
 * the compiler rewrites to plugin-root paths while esbuild loads each file, and the checks every
 * surface source file passes before it is bundled. Nothing here runs plugin code.
 */
const [SDK_ROOT, SDK_UI] = EXTENSION_SDK_SPECIFIERS;
const JSX_RUNTIMES = new Set([
    `${EXTENSION_JSX_IMPORT_SOURCE}/jsx-runtime`,
    `${EXTENSION_JSX_IMPORT_SOURCE}/jsx-dev-runtime`,
]);
const JSX_FACTORIES = new Set(['jsx', 'jsxs', 'jsxDEV']);
const ISLAND = 'Island';
/** `/ui` names a surface may not use: no nested Island or site table. */
const SURFACE_FORBIDDEN_UI = new Set([ISLAND, 'SITE_ELEMENTS']);
/**
 * Rewrites the `module` of every direct Island construction in one hooks source file from the
 * relative literal the author wrote (`./board.tsx`, against the file's own directory) to the
 * plugin-root path (`hooks/board.tsx`).
 */
export async function rewriteIslandModules(input) {
    const { typescript, root, file, text } = input;
    const sourceFile = parseSource(typescript, file, text);
    const diagnostics = [];
    const fail = (code, node, detail) => {
        diagnostics.push(diagnosticAt(code, sourceFile, node, detail));
    };
    const edits = [];
    const modulePaths = new Set();
    for (const literal of findIslandLiterals(typescript, sourceFile, fail)) {
        const resolved = await resolveModule(root, file, literal.value);
        if ('code' in resolved) {
            fail(resolved.code, literal.node, resolved.detail);
            continue;
        }
        modulePaths.add(resolved.modulePath);
        const quoted = JSON.stringify(resolved.modulePath);
        edits.push({
            start: literal.node.getStart(sourceFile),
            end: literal.node.end,
            text: literal.jsx ? `{${quoted}}` : quoted,
        });
    }
    return { text: applyEdits(text, edits), modulePaths: [...modulePaths].sort(), diagnostics };
}
function findIslandLiterals(t, sourceFile, fail) {
    const imports = islandBindings(t, sourceFile, fail);
    let resolveSymbol;
    const symbolAt = (id) => {
        resolveSymbol ??= sourceValueSymbols(t, sourceFile);
        return resolveSymbol(id);
    };
    const bindingAt = importResolver(imports, symbolAt);
    const mutatedSymbols = imports.size > 0 ? collectMutatedSymbols(t, sourceFile, symbolAt) : new Set();
    const bindings = { bindingAt, symbolAt, mutatedSymbols };
    const literals = [];
    const explicitIslandTags = new Set();
    const visit = (node) => {
        if (t.isImportDeclaration(node) || isErasedSyntax(t, node))
            return;
        if (t.isExportDeclaration(node)) {
            checkLocalIslandExports(t, node, imports, fail);
            return;
        }
        checkUiRuntimeImport(t, node, symbolAt, fail);
        if (t.isCallExpression(node) &&
            expressionBinding(t, node.expression, bindingAt) === 'factory') {
            const reading = readFactoryCall(t, node, bindings, fail);
            if (reading) {
                explicitIslandTags.add(reading.tag);
                if (reading.literal)
                    literals.push(reading.literal);
            }
        }
        if (t.isIdentifier(node)) {
            const literal = readSdkReference(t, node, { bindingAt, explicitIslandTags }, fail);
            if (literal)
                literals.push(literal);
        }
        t.forEachChild(node, visit);
    };
    visit(sourceFile);
    return literals;
}
function isErasedSyntax(t, node) {
    if (t.isHeritageClause(node)) {
        return node.token !== t.SyntaxKind.ExtendsKeyword || !t.isClassLike(node.parent);
    }
    // The enclosing heritage clause already filtered out type-only extends/implements.
    return !t.isExpressionWithTypeArguments(node) && isTypeOnlyNode(t, node);
}
function drawIsland(t, reference, fail) {
    const parent = reference.parent;
    if ((t.isJsxOpeningElement(parent) || t.isJsxSelfClosingElement(parent)) &&
        parent.tagName === reference) {
        return jsxModule(t, parent, fail);
    }
    if (t.isJsxClosingElement(parent))
        return undefined;
    if (t.isCallExpression(parent) && parent.expression === reference) {
        if (parent.arguments.length === 1)
            return objectModule(t, parent, parent.arguments[0], fail);
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', parent, 'Island takes one object literal');
    }
    else {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', reference, 'Island is used as a value');
    }
    return undefined;
}
function isDirectCallee(t, node) {
    return t.isCallExpression(node.parent) && node.parent.expression === node;
}
function readSdkReference(t, id, options, fail) {
    if (!isValueReference(t, id))
        return undefined;
    const reference = sdkReference(t, id, options.bindingAt, fail);
    if (reference?.kind === 'island' && !options.explicitIslandTags.has(reference.node)) {
        return drawIsland(t, reference.node, fail);
    }
    if (reference?.kind === 'factory' && !isDirectCallee(t, reference.node)) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', reference.node, 'JSX factory is used as a value');
    }
    return undefined;
}
function checkUiRuntimeImport(typescript, node, symbolAt, fail) {
    if (typescript.isCallExpression(node) && importCall(typescript, node, symbolAt)) {
        const expression = node.arguments.some(typescript.isSpreadElement)
            ? undefined
            : node.arguments[0];
        checkRuntimeSpecifier(typescript, node, expression, fail);
    }
    else if (typescript.isImportEqualsDeclaration(node) &&
        !node.isTypeOnly &&
        typescript.isExternalModuleReference(node.moduleReference)) {
        checkRuntimeSpecifier(typescript, node, node.moduleReference.expression, fail);
    }
}
function checkRuntimeSpecifier(typescript, node, expression, fail) {
    const specifier = expression && stringLiteral(typescript, expression)?.text;
    if (specifier === undefined) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', node, 'use a static import');
    }
    else if (specifier === SDK_UI || JSX_RUNTIMES.has(specifier)) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', node, `use a static import from ${specifier}`);
    }
}
function checkLocalIslandExports(typescript, node, bindings, fail) {
    const clause = node.exportClause;
    if (node.moduleSpecifier || node.isTypeOnly || !clause || !typescript.isNamedExports(clause))
        return;
    for (const member of clause.elements) {
        const binding = bindings.get(importedName(member));
        if (!member.isTypeOnly && binding && restrictedExport(binding.kind)) {
            fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', member, 'Island or its JSX factory is re-exported');
        }
    }
}
/** The imported name of an import or export specifier. */
function importedName(element) {
    return (element.propertyName ?? element.name).text;
}
/** Whether a re-export passes any of the given names on as values. */
function reexportsNames(typescript, statement, includes) {
    if (statement.isTypeOnly)
        return false;
    const clause = statement.exportClause;
    if (!clause || typescript.isNamespaceExport(clause))
        return true;
    return clause.elements.some((element) => !element.isTypeOnly && includes(importedName(element)));
}
function namedBinding(specifier, name) {
    // esbuild's CJS interop uses the entire SDK object as the default import.
    if (name === 'default')
        return specifier === SDK_UI ? 'ui-namespace' : 'jsx-namespace';
    if (specifier === SDK_UI) {
        if (name === ISLAND)
            return 'island';
        return isElementName(name) ? 'element' : undefined;
    }
    return jsxBinding(name);
}
function restrictedExport(kind) {
    return (kind === 'island' || kind === 'factory' || kind === 'ui-namespace' || kind === 'jsx-namespace');
}
/** The SDK value bindings relevant to reading explicit or implicit JSX calls. */
function islandBindings(typescript, sourceFile, fail) {
    const imports = new Map();
    for (const statement of sourceFile.statements) {
        const specifier = moduleSpecifierOf(typescript, statement);
        if (!specifier || (specifier !== SDK_UI && !JSX_RUNTIMES.has(specifier)))
            continue;
        if (typescript.isExportDeclaration(statement)) {
            if (reexportsNames(typescript, statement, (name) => restrictedExport(namedBinding(specifier, name)))) {
                fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', statement, 'Island or its JSX factory is re-exported');
            }
            continue;
        }
        const clause = statement.importClause;
        if (clause && !clause.isTypeOnly)
            recordIslandImports(typescript, clause, specifier, imports);
    }
    return imports;
}
function recordIslandImports(t, clause, specifier, imports) {
    const namespace = specifier === SDK_UI ? 'ui-namespace' : 'jsx-namespace';
    if (clause.name)
        imports.set(clause.name.text, { kind: namespace, declaration: clause });
    const bindings = clause.namedBindings;
    if (!bindings)
        return;
    if (t.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, { kind: namespace, declaration: bindings });
        return;
    }
    for (const element of bindings.elements) {
        if (element.isTypeOnly)
            continue;
        const kind = namedBinding(specifier, importedName(element));
        if (kind)
            imports.set(element.name.text, { kind, declaration: element });
    }
}
function importResolver(imports, symbolAt) {
    return (id) => {
        const binding = imports.get(id.text);
        return binding && symbolAt(id)?.declarations?.includes(binding.declaration)
            ? binding.kind
            : undefined;
    };
}
function namespaceMember(kind, name) {
    if (kind === 'ui-namespace')
        return namedBinding(SDK_UI, name);
    return kind === 'jsx-namespace' ? jsxBinding(name) : undefined;
}
function jsxBinding(name) {
    if (JSX_FACTORIES.has(name))
        return 'factory';
    return name === 'Fragment' ? 'fragment' : undefined;
}
function expressionBinding(t, node, bindingAt) {
    if (t.isIdentifier(node))
        return bindingAt(node);
    if (t.isPropertyAccessExpression(node) && t.isIdentifier(node.expression)) {
        return namespaceMember(bindingAt(node.expression), node.name.text);
    }
    return undefined;
}
function sdkReference(t, id, bindingAt, fail) {
    const kind = bindingAt(id);
    if (kind !== 'ui-namespace' && kind !== 'jsx-namespace')
        return { kind, node: id };
    const parent = id.parent;
    if (t.isPropertyAccessExpression(parent) && parent.expression === id) {
        return { kind: namespaceMember(kind, parent.name.text), node: parent };
    }
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', id, 'an SDK namespace is used as a value');
    return undefined;
}
function readFactoryCall(t, call, bindings, fail) {
    const [argument, props] = call.arguments;
    if (!argument || t.isSpreadElement(argument) || (props && t.isSpreadElement(props))) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', call, 'JSX factory needs an explicit tag and props');
        return undefined;
    }
    const tag = unwrapExpression(t, argument);
    const text = stringLiteral(t, tag)?.text;
    const kind = expressionBinding(t, tag, bindings.bindingAt);
    if (text === ISLAND || kind === 'island') {
        return { tag, literal: objectModule(t, call, props, fail) };
    }
    if (text === undefined && !isKnownComponent(t, tag, kind, bindings)) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', tag, 'JSX factory tag is not statically known');
    }
    return undefined;
}
function isKnownComponent(t, tag, kind, { symbolAt, mutatedSymbols }) {
    if (kind === 'element' || kind === 'fragment' || isInlineFunction(t, tag))
        return true;
    if (!t.isIdentifier(tag))
        return false;
    const symbol = symbolAt(tag);
    if (!symbol || mutatedSymbols.has(symbol))
        return false;
    const declarations = symbol.declarations;
    if (declarations?.every(t.isFunctionDeclaration)) {
        return declarations.some((declaration) => declaration.body !== undefined);
    }
    return isConstFunction(t, symbol.valueDeclaration);
}
function isConstFunction(t, declaration) {
    return (declaration !== undefined &&
        t.isVariableDeclaration(declaration) &&
        t.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & t.NodeFlags.Const) !== 0 &&
        declaration.initializer !== undefined &&
        isInlineFunction(t, unwrapExpression(t, declaration.initializer)));
}
function collectMutatedSymbols(t, sourceFile, symbolAt) {
    const mutated = new Set();
    const addTarget = (node) => {
        if (t.isIdentifier(node)) {
            const symbol = symbolAt(node);
            if (symbol)
                mutated.add(symbol);
        }
        else if (t.isArrayLiteralExpression(node) || t.isObjectLiteralExpression(node)) {
            t.forEachChild(node, addTarget);
        }
        else {
            const target = nestedWriteTarget(t, node);
            if (target)
                addTarget(target);
        }
    };
    const visit = (node) => {
        if (isErasedSyntax(t, node))
            return;
        const target = writeTarget(t, node);
        if (target)
            addTarget(target);
        t.forEachChild(node, visit);
    };
    visit(sourceFile);
    return mutated;
}
function writeTarget(t, node) {
    if (t.isBinaryExpression(node)) {
        return isAssignmentOperator(t, node.operatorToken.kind) ? node.left : undefined;
    }
    if (t.isPrefixUnaryExpression(node) || t.isPostfixUnaryExpression(node)) {
        return node.operator === t.SyntaxKind.PlusPlusToken ||
            node.operator === t.SyntaxKind.MinusMinusToken
            ? node.operand
            : undefined;
    }
    if (t.isForInStatement(node) || t.isForOfStatement(node)) {
        return t.isVariableDeclarationList(node.initializer) ? undefined : node.initializer;
    }
    return undefined;
}
function isAssignmentOperator(t, operator) {
    return operator >= t.SyntaxKind.FirstAssignment && operator <= t.SyntaxKind.LastAssignment;
}
function nestedWriteTarget(t, node) {
    if (t.isPropertyAssignment(node))
        return node.initializer;
    if (t.isShorthandPropertyAssignment(node))
        return node.name;
    if (t.isBinaryExpression(node))
        return node.left;
    if (t.isSpreadElement(node) || t.isSpreadAssignment(node) || t.isParenthesizedExpression(node)) {
        return node.expression;
    }
    return undefined;
}
function moduleSpecifierOf(typescript, statement) {
    if (!typescript.isImportDeclaration(statement) && !typescript.isExportDeclaration(statement)) {
        return undefined;
    }
    const specifier = statement.moduleSpecifier;
    return specifier && typescript.isStringLiteral(specifier) ? specifier.text : undefined;
}
function jsxModule(typescript, element, fail) {
    const attributes = element.attributes.properties;
    if (attributes.some((attribute) => typescript.isJsxSpreadAttribute(attribute))) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', element, 'Island props are spread');
        return undefined;
    }
    const [module, duplicate] = attributes.filter((attribute) => typescript.isJsxAttribute(attribute) &&
        typescript.isIdentifier(attribute.name) &&
        attribute.name.text === 'module');
    if (duplicate) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', duplicate, 'Island has multiple module attributes');
        return undefined;
    }
    const initializer = module?.initializer;
    if (initializer && typescript.isStringLiteral(initializer)) {
        return { node: initializer, value: initializer.text, jsx: true };
    }
    const expression = initializer && typescript.isJsxExpression(initializer) ? initializer.expression : undefined;
    const literal = expression ? stringLiteral(typescript, expression) : undefined;
    if (literal)
        return { node: literal, value: literal.text, jsx: false };
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', module ?? element, 'module is no string literal');
    return undefined;
}
function objectModule(typescript, call, props, fail) {
    if (!props || !typescript.isObjectLiteralExpression(props)) {
        fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', call, 'Island props must be an object literal');
        return undefined;
    }
    const module = moduleProperty(typescript, props, fail);
    if (module === null)
        return undefined;
    const literal = module ? stringLiteral(typescript, module) : undefined;
    if (literal)
        return { node: literal, value: literal.text, jsx: false };
    fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', module ?? call, 'module is no string literal');
    return undefined;
}
/**
 * The `module` initializer of an `Island({ … })` object literal; `null` once a property that hides
 * it (a spread, a computed key, a shorthand or method `module`) was refused.
 */
function moduleProperty(typescript, props, fail) {
    let module;
    for (const property of props.properties) {
        const isModule = property.name && propertyText(typescript, property.name) === 'module';
        const refused = isModule && module
            ? 'Island has multiple module properties'
            : hidingProperty(typescript, property);
        if (refused) {
            fail('EXTENSION_ISLAND_MODULE_NOT_LITERAL', property, refused);
            return null;
        }
        if (isModule && typescript.isPropertyAssignment(property)) {
            module = property.initializer;
        }
    }
    return module;
}
/** Why a property of `Island({ … })` keeps `module` from being read, if it does. */
function hidingProperty(typescript, property) {
    if (typescript.isSpreadAssignment(property))
        return 'Island props are spread';
    const name = property.name;
    if (name && typescript.isComputedPropertyName(name))
        return 'Island props use a computed key';
    const named = name ? propertyText(typescript, name) === 'module' : false;
    return named && !typescript.isPropertyAssignment(property)
        ? 'module is no string literal'
        : undefined;
}
function propertyText(typescript, name) {
    return typescript.isIdentifier(name) || typescript.isStringLiteral(name) ? name.text : undefined;
}
function stringLiteral(typescript, node) {
    const value = unwrapExpression(typescript, node);
    return typescript.isStringLiteral(value) || typescript.isNoSubstitutionTemplateLiteral(value)
        ? value
        : undefined;
}
/** The plugin-root path of the surface module `literal` names from `file`. */
async function resolveModule(root, file, literal) {
    if (!literal.startsWith('./') && !literal.startsWith('../')) {
        return { code: 'EXTENSION_ISLAND_MODULE_NOT_RELATIVE', detail: literal };
    }
    const target = path.resolve(root, path.dirname(file), literal);
    if (relativeInside(root, target) === undefined) {
        return { code: 'EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE', detail: literal };
    }
    let real;
    try {
        real = await realpath(target);
        if (!(await stat(real)).isFile())
            throw new Error('not a file');
    }
    catch {
        return { code: 'EXTENSION_ISLAND_MODULE_NOT_FOUND', detail: literal };
    }
    const modulePath = relativeInside(root, real);
    if (modulePath === undefined) {
        return { code: 'EXTENSION_ISLAND_MODULE_OUTSIDE_PACKAGE', detail: literal };
    }
    if (!isSurfaceSourcePath(modulePath)) {
        return { code: 'EXTENSION_ISLAND_MODULE_NOT_FOUND', detail: literal };
    }
    return { modulePath };
}
/** A source file a surface may be: no declaration file, no test, nothing digest-excluded. */
function isSurfaceSourcePath(modulePath) {
    return (isExtensionSourceFile(modulePath) &&
        !/\.d\.[cm]?ts$/u.test(modulePath) &&
        !/\.test\.[^/]+$/u.test(modulePath) &&
        !isDigestExcludedPath(modulePath));
}
export function relativeInside(root, target) {
    const relative = path.relative(root, target);
    if (!relative ||
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)) {
        return undefined;
    }
    return relative.split(path.sep).join('/');
}
function applyEdits(text, edits) {
    let out = text;
    for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
        out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
    }
    return out;
}
/**
 * The checks one surface source file passes before it is bundled: no dynamic `import()` or
 * `require`, no value import of the SDK root, `/testing` or the `/ui` names a surface cannot use,
 * no top-level `await` and no CommonJS exports, host JSX settings only; an entry also exports its
 * render function as a surface does.
 */
export function checkSurfaceSource(input) {
    const { typescript, file, text, entry } = input;
    // JS-mode binding synthesizes CommonJS symbols even when there is no lexical declaration.
    const sourceFile = typescript.createSourceFile(file, text, typescript.ScriptTarget.Latest, true, file.endsWith('x') ? typescript.ScriptKind.TSX : typescript.ScriptKind.TS);
    const diagnostics = [...findJsxPragmaDiagnostics(typescript, sourceFile)];
    const fail = (code, node, detail) => {
        diagnostics.push(diagnosticAt(code, sourceFile, node, detail));
    };
    const uiNamespaces = checkImports(typescript, sourceFile, fail);
    let cachedSymbols;
    const symbolAt = (id) => {
        const symbol = (cachedSymbols ??= sourceValueSymbols(typescript, sourceFile))(id);
        return symbol?.declarations?.some((decl) => !typescript.isTypeOnlyImportDeclaration(decl) &&
            !(typescript.getCombinedModifierFlags(decl) & typescript.ModifierFlags.Ambient))
            ? symbol
            : undefined;
    };
    const bindings = { bindingAt: importResolver(uiNamespaces, symbolAt), symbolAt };
    const visit = (node, topLevel) => {
        if (isErasedSyntax(typescript, node))
            return;
        const found = surfaceFault(typescript, node, topLevel, bindings);
        if (found)
            fail(found.code, node, found.detail);
        const inner = topLevel && !isFunctionLike(typescript, node);
        typescript.forEachChild(node, (child) => visit(child, inner));
    };
    visit(sourceFile, true);
    if (entry && !exportsRender(typescript, sourceFile)) {
        fail('EXTENSION_ISLAND_EXPORT_INVALID', sourceFile, 'export a default render function or exactly one PascalCase function');
    }
    return diagnostics;
}
/** What is wrong with one node of a surface file, if anything. */
function surfaceFault(typescript, node, topLevel, { bindingAt, symbolAt }) {
    const call = typescript.isCallExpression(node)
        ? importCall(typescript, node, symbolAt)
        : undefined;
    if (call)
        return { code: 'EXTENSION_ISLAND_FORBIDDEN_IMPORT', detail: call };
    if (topLevel && (typescript.isAwaitExpression(node) || isForAwait(typescript, node))) {
        return { code: 'EXTENSION_ISLAND_EXPORT_INVALID', detail: 'top-level await' };
    }
    if (isCommonJsExport(typescript, node, symbolAt)) {
        return { code: 'EXTENSION_ISLAND_EXPORT_INVALID', detail: 'CommonJS exports' };
    }
    const forbidden = typescript.isIdentifier(node)
        ? forbiddenUiNamespaceValue(typescript, node, bindingAt)
        : forbiddenUiMember(typescript, node, bindingAt);
    return forbidden ? { code: 'EXTENSION_ISLAND_FORBIDDEN_IMPORT', detail: forbidden } : undefined;
}
/** `import()` or `require()`, by what it is. */
function importCall(typescript, node, symbolAt) {
    if (node.expression.kind === typescript.SyntaxKind.ImportKeyword)
        return 'dynamic import()';
    const callee = node.expression;
    return typescript.isIdentifier(callee) && callee.text === 'require' && !symbolAt(callee)
        ? 'require()'
        : undefined;
}
function isMemberAccess(typescript, node) {
    return typescript.isPropertyAccessExpression(node) || typescript.isElementAccessExpression(node);
}
function forbiddenUiNamespaceValue(typescript, node, bindingAt) {
    if (!isValueReference(typescript, node) || bindingAt(node) !== 'ui-namespace')
        return undefined;
    const parent = node.parent;
    return isMemberAccess(typescript, parent) && parent.expression === node ? undefined : SDK_UI;
}
function forbiddenUiMember(typescript, node, bindingAt) {
    if (!isMemberAccess(typescript, node))
        return undefined;
    const target = node.expression;
    if (!typescript.isIdentifier(target) || bindingAt(target) !== 'ui-namespace')
        return undefined;
    const name = accessedName(typescript, node);
    if (name === undefined)
        return SDK_UI;
    return SURFACE_FORBIDDEN_UI.has(name) ? `${SDK_UI} ${name}` : undefined;
}
/** Refuses value imports a surface cannot use; answers the local names of `/ui` namespaces. */
function checkImports(typescript, sourceFile, fail) {
    const uiNamespaces = new Map();
    for (const statement of sourceFile.statements) {
        const specifier = moduleSpecifierOf(typescript, statement);
        if (specifier === undefined)
            continue;
        if (typescript.isExportDeclaration(statement)) {
            if ((isSdkOnly(specifier) && reexportsValue(typescript, statement)) ||
                (specifier === SDK_UI &&
                    reexportsNames(typescript, statement, (name) => name === 'default' || SURFACE_FORBIDDEN_UI.has(name)))) {
                fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, specifier);
            }
            continue;
        }
        checkImport(typescript, statement, specifier, {
            fail,
            uiNamespaces,
        });
    }
    checkLocalUiExports(typescript, sourceFile, uiNamespaces, fail);
    return uiNamespaces;
}
function checkLocalUiExports(typescript, sourceFile, uiNamespaces, fail) {
    if (uiNamespaces.size === 0)
        return;
    for (const statement of sourceFile.statements) {
        if (typescript.isExportDeclaration(statement) &&
            !statement.moduleSpecifier &&
            reexportsNames(typescript, statement, (name) => uiNamespaces.has(name))) {
            fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, SDK_UI);
        }
    }
}
function checkImport(typescript, statement, specifier, found) {
    const clause = statement.importClause;
    if (clause?.isTypeOnly)
        return;
    if (!isSdkOnly(specifier)) {
        if (specifier === SDK_UI)
            checkUiImport(typescript, clause, found.fail, found.uiNamespaces);
        return;
    }
    if (!clause || hasValueImport(typescript, clause)) {
        found.fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', statement, specifier);
    }
}
/** The specifiers a surface may at most import types from. */
function isSdkOnly(specifier) {
    return specifier === SDK_ROOT || specifier === EXTENSION_TESTING_SPECIFIER;
}
function checkUiImport(typescript, clause, fail, uiNamespaces) {
    if (!clause)
        return;
    if (clause.name) {
        uiNamespaces.set(clause.name.text, { kind: 'ui-namespace', declaration: clause });
    }
    const bindings = clause.namedBindings;
    if (!bindings)
        return;
    if (typescript.isNamespaceImport(bindings)) {
        uiNamespaces.set(bindings.name.text, { kind: 'ui-namespace', declaration: bindings });
        return;
    }
    for (const element of bindings.elements) {
        if (element.isTypeOnly)
            continue;
        const imported = importedName(element);
        if (imported === 'default') {
            uiNamespaces.set(element.name.text, { kind: 'ui-namespace', declaration: element });
        }
        else if (SURFACE_FORBIDDEN_UI.has(imported)) {
            fail('EXTENSION_ISLAND_FORBIDDEN_IMPORT', element, `${SDK_UI} ${imported}`);
        }
    }
}
function hasValueImport(typescript, clause) {
    if (clause.name)
        return true;
    const bindings = clause.namedBindings;
    if (!bindings)
        return false;
    if (typescript.isNamespaceImport(bindings))
        return true;
    return bindings.elements.some((element) => !element.isTypeOnly);
}
function reexportsValue(typescript, statement) {
    if (statement.isTypeOnly)
        return false;
    const clause = statement.exportClause;
    if (!clause || !typescript.isNamedExports(clause))
        return true;
    return clause.elements.some((element) => !element.isTypeOnly);
}
function isForAwait(typescript, node) {
    return typescript.isForOfStatement(node) && node.awaitModifier !== undefined;
}
function isFunctionLike(typescript, node) {
    return (typescript.isFunctionDeclaration(node) ||
        typescript.isFunctionExpression(node) ||
        typescript.isArrowFunction(node) ||
        typescript.isMethodDeclaration(node) ||
        typescript.isConstructorDeclaration(node) ||
        typescript.isGetAccessorDeclaration(node) ||
        typescript.isSetAccessorDeclaration(node) ||
        typescript.isClassStaticBlockDeclaration(node));
}
/** `module.exports`, `exports.x` or `exports['x']`. */
function isCommonJsExport(typescript, node, symbolAt) {
    if (!isMemberAccess(typescript, node))
        return false;
    const target = node.expression;
    if (!typescript.isIdentifier(target))
        return false;
    return ((target.text === 'exports' ||
        (target.text === 'module' && accessedName(typescript, node) === 'exports')) &&
        !symbolAt(target));
}
function accessedName(typescript, node) {
    return typescript.isPropertyAccessExpression(node)
        ? node.name.text
        : stringLiteral(typescript, node.argumentExpression)?.text;
}
function hasModifier(typescript, node, kind) {
    return (typescript.canHaveModifiers(node) &&
        (typescript.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind));
}
function isPascal(name) {
    return /^[A-Z]/u.test(name);
}
/**
 * `export default function` / arrow / identifier (also `export { x as default }`), or, without a
 * default, exactly one exported PascalCase function.
 */
function exportsRender(typescript, sourceFile) {
    const functions = new Set(sourceFile.statements.flatMap((node) => declaredRenderNames(typescript, node)));
    let pascal = 0;
    let namedValid = true;
    for (const statement of sourceFile.statements) {
        const reading = readRenderExport(typescript, statement, functions);
        if (typeof reading === 'boolean')
            return reading;
        if (reading === undefined)
            namedValid = false;
        else
            pascal += reading;
    }
    return namedValid && pascal === 1;
}
function declaredRenderNames(typescript, statement) {
    if (typescript.isFunctionDeclaration(statement)) {
        return statement.name && syncFunction(typescript, statement) ? [statement.name.text] : [];
    }
    if (!typescript.isVariableStatement(statement))
        return [];
    return statement.declarationList.declarations.flatMap(({ name, initializer }) => typescript.isIdentifier(name) &&
        initializer &&
        syncFunction(typescript, unwrapExpression(typescript, initializer))
        ? [name.text]
        : []);
}
function readRenderExport(typescript, statement, functions) {
    if (typescript.isExportAssignment(statement)) {
        const value = unwrapExpression(typescript, statement.expression);
        return (!statement.isExportEquals &&
            (syncFunction(typescript, value) ||
                (typescript.isIdentifier(value) && functions.has(value.text))));
    }
    if (typescript.isExportDeclaration(statement)) {
        return readRenderExportList(typescript, statement, functions);
    }
    if (!hasModifier(typescript, statement, typescript.SyntaxKind.ExportKeyword))
        return 0;
    if (hasModifier(typescript, statement, typescript.SyntaxKind.DefaultKeyword)) {
        return syncFunction(typescript, statement);
    }
    const names = declaredValueNames(typescript, statement).filter(isPascal);
    return names.every((name) => functions.has(name)) ? names.length : undefined;
}
function declaredValueNames(typescript, statement) {
    if (hasModifier(typescript, statement, typescript.SyntaxKind.DeclareKeyword))
        return [];
    if (typescript.isVariableStatement(statement)) {
        return statement.declarationList.declarations.flatMap(({ name }) => bindingNames(typescript, name));
    }
    if (typescript.isImportEqualsDeclaration(statement)) {
        return statement.isTypeOnly ? [] : [statement.name.text];
    }
    if (typescript.isFunctionDeclaration(statement) ||
        typescript.isClassDeclaration(statement) ||
        typescript.isEnumDeclaration(statement) ||
        typescript.isModuleDeclaration(statement)) {
        return statement.name ? [statement.name.text] : [];
    }
    return [];
}
function bindingNames(typescript, name) {
    if (typescript.isIdentifier(name))
        return [name.text];
    return name.elements.flatMap((member) => typescript.isBindingElement(member) ? bindingNames(typescript, member.name) : []);
}
function readRenderExportList(typescript, statement, functions) {
    const clause = statement.exportClause;
    if (statement.isTypeOnly)
        return 0;
    if (!clause)
        return undefined;
    if (typescript.isNamespaceExport(clause)) {
        return isPascal(clause.name.text) ? undefined : 0;
    }
    return readNamedRenderExports(clause, !statement.moduleSpecifier, functions);
}
function readNamedRenderExports(clause, local, functions) {
    const values = clause.elements.filter((member) => !member.isTypeOnly);
    const isRender = (member) => local && functions.has(importedName(member));
    const defaultExport = values.find((member) => member.name.text === 'default');
    if (defaultExport)
        return isRender(defaultExport);
    const named = values.filter((member) => isPascal(member.name.text));
    return named.every(isRender) ? named.length : undefined;
}
function syncFunction(typescript, node) {
    return ((typescript.isFunctionDeclaration(node) ||
        typescript.isFunctionExpression(node) ||
        typescript.isArrowFunction(node)) &&
        node.body !== undefined &&
        !node.asteriskToken &&
        !hasModifier(typescript, node, typescript.SyntaxKind.AsyncKeyword));
}
//# sourceMappingURL=scan.js.map