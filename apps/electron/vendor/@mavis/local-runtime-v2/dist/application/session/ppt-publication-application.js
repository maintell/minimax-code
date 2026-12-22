/** Desktop receives a read-only projection; publication stays bound to the current Agent task. */
export class PptPreviewApplication {
    preview;
    proposals;
    messages;
    constructor(preview, proposals, messages) {
        this.preview = preview;
        this.proposals = proposals;
        this.messages = messages;
    }
    async hasUserFileReference(sessionId, filePath) {
        const messages = this.messages;
        if (!messages?.hasCommittedUserText || !/\.pptx$/iu.test(filePath))
            return false;
        // Match the exact serialized tag, never an arbitrary path mentioned in prose.
        const escaped = filePath
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;');
        if (await messages.hasCommittedUserText(sessionId, `<filepath>${escaped}</filepath>`))
            return true;
        // Windows resolves forward-slash references with native separators. A POSIX backslash is literal.
        if (!/^(?:[a-z]:\\|\\\\)/iu.test(filePath))
            return false;
        return messages.hasCommittedUserText(sessionId, `<filepath>${escaped.replaceAll('\\', '/')}</filepath>`);
    }
    proposeEdits(input, signal) {
        if (!this.proposals)
            throw new Error('unsupported_edit');
        return this.proposals.propose(input, signal);
    }
    async listArtifacts(sessionId) {
        const result = (await this.preview.execute(sessionId, {
            action: 'list',
            schema: 'minimax.ppt-preview.list.v1',
        }));
        return result.artifacts;
    }
}
//# sourceMappingURL=ppt-publication-application.js.map