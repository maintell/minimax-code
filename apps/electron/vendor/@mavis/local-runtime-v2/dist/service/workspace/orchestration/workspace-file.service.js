import { WorkspaceFileSearchService } from './workspace-file-search.service.js';
import { DEFAULT_MAX_INLINE_FILE_BYTES, getFileSystemGitInfo, listFileSystemDirectories, listWorkspaceFileTree, previewWorkspaceFile, readWorkspaceFile, resolveWorkspaceFileWritePath, saveWorkspaceFile, searchWorkspaceFiles, WorkspaceFileError, WorkspaceFileUploads, } from '../operations/filesystem/files.js';
import { WorkspaceFileWatcher } from '../operations/filesystem/file-watch.js';
export class WorkspaceFileServiceImpl {
    options;
    searches = new WorkspaceFileSearchService();
    maxInlineFileBytes;
    pendingSaves = new Map();
    watcher = new WorkspaceFileWatcher();
    uploads = new WorkspaceFileUploads({
        admitTarget: (target) => this.admitChunkedTarget(target),
    });
    closing;
    saveInterceptor;
    interceptedPath;
    bindSaveInterceptor(interceptor, managesPath) {
        this.saveInterceptor = interceptor;
        this.interceptedPath = managesPath;
    }
    watchFiles(targets) {
        return this.watcher.open(targets);
    }
    constructor(options = {}) {
        this.options = options;
        const maxInlineFileBytes = options.maxInlineFileBytes;
        this.maxInlineFileBytes =
            Number.isSafeInteger(maxInlineFileBytes) && maxInlineFileBytes > 0
                ? maxInlineFileBytes
                : DEFAULT_MAX_INLINE_FILE_BYTES;
    }
    streamSearch(...args) {
        return this.searches.search(...args);
    }
    stopSearch(searchId) {
        this.searches.stop(searchId);
    }
    listFileTree(input) {
        return listWorkspaceFileTree(input);
    }
    readFile(workspace, filePath, options) {
        return readWorkspaceFile(workspace, filePath, options, this.maxInlineFileBytes);
    }
    async saveFile(input) {
        const save = () => this.saveFileInOrder(input);
        return this.options.runFileMutation
            ? this.options.runFileMutation(input.workspace, save)
            : save();
    }
    beginUpload(input) {
        return this.uploads.begin(input);
    }
    appendUpload(input) {
        return this.uploads.append(input);
    }
    /**
     * Ordered with whole-file saves of the same target, under the same mutation guard; every
     * attempt, including a retry after an incomplete commit, takes the guard.
     */
    async commitUpload(input) {
        const { target, workspace } = this.uploads.ownerOf(input.uploadId);
        const commit = () => this.inTargetOrder(target, () => this.uploads.commit(input));
        return this.options.runFileMutation
            ? this.options.runFileMutation(workspace, commit)
            : commit();
    }
    abortUpload(input) {
        return this.uploads.abort(input);
    }
    /**
     * Files the save interceptor owns (Bunny memory: validated text, written under its lock) are
     * saved whole only, so the interceptor sees the full content. Without a path predicate an
     * interceptor owns every path.
     */
    async admitChunkedTarget(target) {
        if (!this.saveInterceptor)
            return;
        if (this.interceptedPath && !(await this.interceptedPath(target)))
            return;
        throw new WorkspaceFileError('CHUNKED_UPLOAD_UNSUPPORTED', 'This file cannot be saved in chunks; save the whole file instead');
    }
    async saveFileInOrder(input) {
        const target = await resolveWorkspaceFileWritePath(input.workspace, input.filePath);
        const save = () => saveWorkspaceFile(input);
        return this.inTargetOrder(target, () => this.saveInterceptor
            ? this.saveInterceptor(target, input.content ?? Buffer.from(input.contentBase64 ?? '', 'base64').toString('utf8'), save)
            : save());
    }
    async inTargetOrder(target, write) {
        const previous = this.pendingSaves.get(target) ?? Promise.resolve();
        const saving = (async () => {
            try {
                await previous;
            }
            catch {
                // A rejected save must not block later writes to this file.
            }
            return write();
        })();
        this.pendingSaves.set(target, saving);
        try {
            return await saving;
        }
        finally {
            if (this.pendingSaves.get(target) === saving)
                this.pendingSaves.delete(target);
        }
    }
    searchFiles(workspace, query, limit, includeDirectories) {
        return searchWorkspaceFiles(workspace, query, limit, includeDirectories);
    }
    previewFile(filePath) {
        return previewWorkspaceFile(filePath, this.maxInlineFileBytes);
    }
    listFsDirs(input) {
        return listFileSystemDirectories(input);
    }
    getFsGitInfo(path) {
        return getFileSystemGitInfo(path);
    }
    /** Settles once uploads stopped, in-flight begins and commits ended, and temporary files went. */
    close() {
        this.searches.close();
        this.watcher.close();
        // Never rejects: each pending upload only removes its own temporary file.
        this.closing ??= this.uploads.dispose();
        return this.closing;
    }
}
//# sourceMappingURL=workspace-file.service.js.map