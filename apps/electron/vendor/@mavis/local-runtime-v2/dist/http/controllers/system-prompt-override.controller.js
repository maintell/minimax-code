import { AppError } from '../../application/errors.js';
import { NotImplementedError } from '../errors.js';
import { SystemPromptOverrideControllerBase } from '../generated/system-prompt-override-controller-base.gen.js';
export class SystemPromptOverrideController extends SystemPromptOverrideControllerBase {
    application;
    constructor(application) {
        super();
        this.application = application;
    }
    async getSystemPromptOverride(ctx, req) {
        void req;
        const view = await this.require(ctx).get();
        return {
            ...(view.document ? { document: toWire(view.document) } : {}),
            ...(view.revision ? { revision: view.revision } : {}),
            ...(view.parseError ? { parseError: view.parseError } : {}),
            reminderSources: view.reminderSources.map(({ id, group, tag }) => ({
                id,
                group,
                ...(tag ? { tag } : {}),
            })),
            filePath: view.filePath,
            active: view.active,
        };
    }
    async putSystemPromptOverride(ctx, req) {
        return {
            revision: await this.require(ctx).put(fromWire(req.document), req.expectedRevision),
        };
    }
    async deleteSystemPromptOverride(ctx, req) {
        await this.require(ctx).delete(req.expectedRevision);
        return {};
    }
    async previewSystemPrompt(ctx, req) {
        const preview = await this.require(ctx).preview({
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
            ...(req.draft ? { draft: fromWire(req.draft) } : {}),
            ...(req.appMode === 'work' ? { appMode: 'work' } : {}),
        });
        return {
            systemPrompt: preview.systemPrompt,
            sections: preview.sections.map((section) => ({ ...section })),
            remindersOff: [...preview.remindersOff],
            applied: preview.applied,
            defaultSystemPrompt: preview.defaultSystemPrompt,
            modules: preview.modules.map((module) => ({ ...module })),
        };
    }
    /**
     * The override belongs to this Desktop: a request forwarded over Remote
     * Control is refused even when the gateway lets the path through.
     */
    require(ctx) {
        if (!this.application)
            throw new NotImplementedError('system prompt override');
        if (ctx.fromRemoteControl) {
            throw new AppError(403, 'SYSTEM_PROMPT_OVERRIDE_UNAVAILABLE', 'The System Prompt override is edited on this Desktop only.');
        }
        return this.application;
    }
}
function toWire(document) {
    return {
        enabled: document.enabled,
        mode: document.mode,
        body: document.body,
        layers: { ...document.layers },
        remindersOff: [...document.remindersOff],
    };
}
/** Wire documents are validated here for shape; the service validates mode and sources. */
function fromWire(document) {
    if (!document || typeof document !== 'object' || !document.layers) {
        throw new AppError(400, 'SYSTEM_PROMPT_OVERRIDE_INVALID', 'document is required.');
    }
    const { layers } = document;
    return {
        enabled: document.enabled === true,
        // An unknown mode reaches the service, which rejects it as invalid.
        mode: document.mode,
        body: typeof document.body === 'string' ? document.body : '',
        layers: {
            runtimeRules: layers.runtimeRules !== false,
            instructions: layers.instructions !== false,
            environment: layers.environment !== false,
            memory: layers.memory !== false,
            skills: layers.skills !== false,
            extensionPrompts: layers.extensionPrompts !== false,
        },
        remindersOff: Array.isArray(document.remindersOff)
            ? document.remindersOff.filter((id) => typeof id === 'string')
            : [],
    };
}
//# sourceMappingURL=system-prompt-override.controller.js.map