import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { betaResolutionContextFor, resolveBetaFeature } from '@mavis/config';
import { replaceFileAtomically } from '../../infra/file/jsonl.js';
import { SystemPromptOverrideError, } from './contracts.js';
import { fileRevision, overrideDecision, parseOverrideDocument, serializeOverrideDocument, validateOverrideDocument, } from './document.js';
/**
 * Reads and writes `<dataDir>/internal/prompts/system.md`. Every Turn asks
 * again; the parsed file is reused only while its mtime and size are unchanged,
 * so no Session or Turn state is kept. Production and Inside builds resolve
 * `beta.promptOverride` off and never read the file.
 */
export class SystemPromptOverrideService {
    options;
    filePath;
    cached;
    mutations = Promise.resolve();
    constructor(options) {
        this.options = options;
        this.filePath = join(options.dataDir, 'internal', 'prompts', 'system.md');
    }
    available() {
        const config = this.options.config();
        return resolveBetaFeature('promptOverride', config.beta?.promptOverride, betaResolutionContextFor(config));
    }
    async readState() {
        let key;
        try {
            const info = await stat(this.filePath);
            key = `${info.mtimeMs}:${info.size}`;
        }
        catch (error) {
            if (isMissing(error))
                return { status: 'absent' };
            throw error;
        }
        if (this.cached?.key === key)
            return this.cached.state;
        let raw;
        try {
            raw = await readFile(this.filePath, 'utf8');
        }
        catch (error) {
            if (isMissing(error))
                return { status: 'absent' };
            throw error;
        }
        const revision = fileRevision(raw);
        let state;
        try {
            state = { status: 'ok', revision, document: parseOverrideDocument(raw) };
        }
        catch (error) {
            state = { status: 'invalid', revision, error: error.message };
        }
        this.cached = { key, state };
        return state;
    }
    /**
     * What the Session's next Turn applies. Only local main conversations get an
     * override; coordinator and task Sessions keep their prompts. An unreadable or
     * invalid file applies nothing: the Turn uses the default prompt and the
     * editor shows the parse error.
     */
    async decisionFor(session, draft) {
        if (!this.available() || !this.reaches(session))
            return undefined;
        if (draft)
            return overrideDecision(draft, fileRevision(serializeOverrideDocument(draft)));
        let state;
        try {
            state = await this.readState();
        }
        catch (error) {
            this.options.logger?.warn({ session_id: session.sessionId, file: this.filePath, error: String(error) }, 'system prompt override read failed');
            return undefined;
        }
        return state.status === 'ok' ? overrideDecision(state.document, state.revision) : undefined;
    }
    /**
     * Rejects a document the file format cannot hold (unknown mode or reminder
     * source), or, when saving, an enabled raw document without text.
     */
    validate(document, scope = {}) {
        try {
            validateOverrideDocument(document, scope);
        }
        catch (error) {
            throw new SystemPromptOverrideError('SYSTEM_PROMPT_OVERRIDE_INVALID', error.message);
        }
    }
    write(document, expectedRevision) {
        return this.serializeMutation(async () => {
            this.requireAvailable();
            this.validate(document, { saving: true });
            await this.checkRevision(expectedRevision);
            const raw = serializeOverrideDocument(document);
            await mkdir(dirname(this.filePath), { recursive: true });
            await replaceFileAtomically(this.filePath, raw);
            return fileRevision(raw);
        });
    }
    /** Same rule as a write: an existing file needs its current revision; a missing one is done. */
    delete(expectedRevision) {
        return this.serializeMutation(async () => {
            this.requireAvailable();
            const state = await this.readState();
            if (state.status === 'absent')
                return;
            if (expectedRevision !== state.revision)
                throw conflict();
            await rm(this.filePath, { force: true });
        });
    }
    /** Serializes revision checks with their writes so concurrent saves cannot overwrite each other. */
    serializeMutation(operation) {
        const prior = this.mutations;
        const run = (async () => {
            await prior;
            return operation();
        })();
        this.mutations = (async () => {
            try {
                await run;
            }
            catch {
                // Keep the lane open after a failed write or delete.
            }
        })();
        return run;
    }
    requireAvailable() {
        if (!this.available()) {
            throw new SystemPromptOverrideError('SYSTEM_PROMPT_OVERRIDE_UNAVAILABLE', 'System Prompt override is not available in this build.');
        }
    }
    reaches(session) {
        if (session.sessionKind !== 'conversation')
            return false;
        return this.options.coordinatorScope?.(session) !== true;
    }
    /** Writing over an existing file needs its current revision; a missing file needs none. */
    async checkRevision(expectedRevision) {
        const state = await this.readState();
        const current = state.status === 'absent' ? undefined : state.revision;
        if (current !== expectedRevision)
            throw conflict();
    }
}
function conflict() {
    return new SystemPromptOverrideError('SYSTEM_PROMPT_OVERRIDE_CONFLICT', 'The override file changed since it was read; reload it and try again.');
}
function isMissing(error) {
    return error?.code === 'ENOENT';
}
//# sourceMappingURL=service.js.map