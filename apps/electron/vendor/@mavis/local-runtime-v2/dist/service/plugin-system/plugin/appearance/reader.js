import { PLUGIN_APPEARANCE_DECLARATION_PATH, } from '@mavis/shared/plugin-appearance';
import { hasPluginAppearanceItems, invalidPluginAppearanceDeclaration, validatePluginAppearanceDeclaration, } from '@mavis/shared/plugin-appearance-validation';
import { readPluginJsonObject } from '../package/filesystem.js';
import { PluginPackageContractError } from '../package/package-contract.js';
import { PluginReaderError } from '../package/reader-errors.js';
import { readAppearanceFileFacts } from './file-facts.js';
/**
 * Reads `.minimax-plugin/plugin.json#appearance` (spec 1.1, 1.6). Every failure stays inside the
 * appearance: an unreadable or malformed declaration drops all of it, an invalid item drops that
 * item, and both report through the package's reader diagnostics. Never throws for package
 * content, so the package's other capabilities are read as before.
 */
export async function readOptionalAppearanceContribution(root, declared) {
    if (declared === undefined)
        return { diagnostics: [] };
    const validation = declared === PLUGIN_APPEARANCE_DECLARATION_PATH
        ? await readAndValidate(root)
        : invalidPluginAppearanceDeclaration();
    const diagnostics = validation.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        capability: 'APPEARANCE',
        name: diagnostic.name,
    }));
    const contribution = validation.contribution;
    if (!contribution)
        return { diagnostics };
    return hasPluginAppearanceItems(contribution)
        ? { appearance: contribution, declarationValid: true, diagnostics }
        : { declarationValid: true, diagnostics };
}
async function readAndValidate(root) {
    let value;
    try {
        ({ value } = await readPluginJsonObject(root, PLUGIN_APPEARANCE_DECLARATION_PATH, {
            portable: true,
        }));
    }
    catch (error) {
        if (error instanceof PluginReaderError || error instanceof PluginPackageContractError) {
            return invalidPluginAppearanceDeclaration();
        }
        throw error;
    }
    return validatePluginAppearanceDeclaration(value, await readAppearanceFileFacts(root, value));
}
//# sourceMappingURL=reader.js.map