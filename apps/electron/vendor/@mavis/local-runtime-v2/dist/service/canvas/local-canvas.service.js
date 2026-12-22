import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { decodeSessionDeliverableCanvasReference, getCanvasAssetRelativePath, } from '@mavis/shared/asset-markup';
import { supportsCanvasImageAnnotation } from '@mavis/shared/media-asset-meta';
import { and, eq } from 'drizzle-orm';
import { canvasAssetReferences, canvasDocuments, canvasOperations, } from '../../infra/db/schema/canvas.js';
import { applyCanvasLayerMutation, cloneCanvasElement, cloneCanvasLayer, removeCanvasItem, requireFileNode, requireUnusedCanvasId, updateCanvasLayout, validateCanvasHierarchy, validateCanvasLayerMutation, validateCanvasLayout, } from './canvas-elements.js';
import { CanvasServiceError, } from './contracts.js';
import { canvasImageBackgroundOutputName, canvasImageEnhanceOutputName, canvasImageEnhanceResultMimeType, requireSupportedCanvasImage, } from './image-tools.js';
/** Asset projections a read checks at once; a document can hold hundreds of them. */
const PROJECTION_BATCH = 16;
export class LocalCanvasService {
    options;
    nowMs;
    sessionQueues = new Map();
    constructor(options) {
        this.options = options;
        this.nowMs = options.nowMs ?? Date.now;
    }
    async read(input) {
        const context = await this.resolveContext(input.sessionId);
        await ignoreFailure(this.sessionQueues.get(context.sessionId));
        const document = readDocument(this.options.db, context) ?? emptyDocument(context, this.nowMs());
        syncAssetReferencesIfNeeded(this.options.db, document);
        await ensureAssetProjections(context, document, this.options.assets);
        return document;
    }
    async prepareFiles(input) {
        if (input.targets.length === 0 || input.targets.length > 100) {
            throw new CanvasServiceError('INVALID_OPERATION', 'Canvas file target count is invalid');
        }
        const context = await this.resolveContext(input.sessionId);
        return this.enqueue(context.sessionId, async () => {
            const prepared = [];
            for (const target of input.targets) {
                prepared.push(await prepareCanvasFile(context, target, this.options.assets));
            }
            return prepared;
        });
    }
    async apply(input) {
        validateOperation(input.operation);
        const context = await this.resolveContext(input.sessionId);
        return this.enqueue(context.sessionId, async () => {
            const fingerprint = operationFingerprint(input.operation);
            try {
                const duplicate = applyResultFromReceipt(this.options.db, context, input.operation.operationId, fingerprint);
                if (duplicate)
                    return duplicate;
            }
            catch (error) {
                if (error instanceof CanvasServiceError)
                    throw error;
                throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas operation could not be read', {
                    cause: errorMessage(error),
                });
            }
            const operation = await validateFileReferences(context, input.operation, this.options.assets);
            return this.applySerialized(context, operation, fingerprint);
        });
    }
    async removeImageBackground(input) {
        return this.runImageTool(input, {
            tool: 'removeBackground',
            generatedBy: 'canvas-remove-background',
            saveFailedMessage: 'Background removal result could not be saved',
            output: ({ node }) => ({
                fileName: canvasImageBackgroundOutputName(node),
                mimeType: 'image/png',
            }),
        });
    }
    async enhanceImage(input) {
        return this.runImageTool(input, {
            tool: 'enhance',
            generatedBy: 'canvas-enhance-image',
            saveFailedMessage: 'Enhanced image could not be saved',
            output: ({ node, mimeType: sourceMimeType }, result) => {
                const mimeType = canvasImageEnhanceResultMimeType(result.mimeType, sourceMimeType);
                return { fileName: canvasImageEnhanceOutputName(node, mimeType), mimeType };
            },
        });
    }
    /**
     * Shared flow of the Canvas cloud image tools: resolve the node's file under the Session
     * queue, run the slow cloud call outside it (asset bytes are immutable, so a concurrent
     * remove_node cannot corrupt it), then register the result as a new Session asset back
     * under the queue. The original node and file stay untouched.
     */
    async runImageTool(input, spec) {
        const context = await this.resolveContext(input.sessionId);
        const source = await this.enqueue(context.sessionId, () => resolveImageSource(context, this.options, input.nodeId, spec.tool));
        const workDir = await mkdtemp(join(tmpdir(), 'mavis-canvas-image-'));
        try {
            const outputPath = join(workDir, 'result');
            const result = await this.options.imageTools[spec.tool]({
                sourcePath: source.path,
                fileName: source.fileName,
                mimeType: source.mimeType,
                outputPath,
                ...(input.signal ? { signal: input.signal } : {}),
            });
            const output = spec.output(source, result);
            const file = await this.enqueue(context.sessionId, async () => {
                let asset;
                try {
                    asset = await this.options.assets.importGenerated({
                        sessionId: context.sessionId,
                        path: outputPath,
                        fileName: output.fileName,
                        mimeType: output.mimeType,
                        generatedBy: spec.generatedBy,
                    });
                }
                catch (error) {
                    throw new CanvasServiceError('PERSISTENCE_FAILED', spec.saveFailedMessage, {
                        cause: errorMessage(error),
                    });
                }
                return materializePreparedCanvasFile(context.workspaceDir, asset.assetId, asset.assetId, asset);
            });
            return {
                file,
                ...(result.width !== undefined ? { width: result.width } : {}),
                ...(result.height !== undefined ? { height: result.height } : {}),
            };
        }
        finally {
            try {
                await rm(workDir, { recursive: true, force: true });
            }
            catch {
                // Temp cleanup is best-effort; the OS reclaims tmpdir on its own.
            }
        }
    }
    async deleteSession(sessionId) {
        await this.enqueue(sessionId, () => {
            try {
                this.options.db.transaction((transaction) => {
                    const db = transaction;
                    db.delete(canvasAssetReferences)
                        .where(eq(canvasAssetReferences.sessionId, sessionId))
                        .run();
                    db.delete(canvasOperations).where(eq(canvasOperations.sessionId, sessionId)).run();
                    db.delete(canvasDocuments).where(eq(canvasDocuments.sessionId, sessionId)).run();
                }, { behavior: 'immediate' });
            }
            catch (error) {
                throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas could not be deleted', {
                    cause: errorMessage(error),
                });
            }
        });
    }
    async resolveContext(sessionId) {
        const session = await this.options.sessions.get(sessionId);
        if (!session)
            throw new CanvasServiceError('SESSION_NOT_FOUND', 'Session not found');
        const configuredWorkspace = session.workspaceDir.trim();
        if (!configuredWorkspace) {
            throw new CanvasServiceError('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable');
        }
        let workspaceDir;
        try {
            workspaceDir = await realpath(resolve(configuredWorkspace));
        }
        catch (error) {
            throw new CanvasServiceError('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable', {
                cause: errorMessage(error),
            });
        }
        return {
            sessionId,
            workspaceDir,
            canvasId: `canvas_${createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`,
        };
    }
    async applySerialized(context, operation, fingerprint = operationFingerprint(operation)) {
        try {
            const transactionResult = this.options.db.transaction((transaction) => {
                const db = transaction;
                const duplicate = applyResultFromReceipt(db, context, operation.operationId, fingerprint);
                if (duplicate)
                    return duplicate;
                const current = readDocument(db, context) ?? emptyDocument(context, this.nowMs());
                const document = applyMutations(current, operation.mutations, this.nowMs());
                const applyResult = {
                    operationId: operation.operationId,
                    document,
                };
                writeDocument(db, document);
                if (operationChangesAssetReferences(operation))
                    writeAssetReferences(db, document);
                db.insert(canvasOperations)
                    .values({
                    sessionId: context.sessionId,
                    operationId: operation.operationId,
                    fingerprint,
                    appliedChangeSeq: document.changeSeq,
                    createdAtMs: document.updatedAtMs,
                })
                    .run();
                return applyResult;
            }, { behavior: 'immediate' });
            return transactionResult;
        }
        catch (error) {
            if (error instanceof CanvasServiceError)
                throw error;
            throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas operation could not be saved', {
                cause: errorMessage(error),
            });
        }
    }
    async enqueue(sessionId, operation) {
        const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
        const current = runAfter(previous, operation);
        const completion = ignoreFailure(current);
        this.sessionQueues.set(sessionId, completion);
        try {
            return await current;
        }
        finally {
            if (this.sessionQueues.get(sessionId) === completion)
                this.sessionQueues.delete(sessionId);
        }
    }
}
async function resolveImageSource(context, { db, assets }, nodeId, tool) {
    const node = readDocument(db, context)?.nodes.find((candidate) => candidate.id === nodeId);
    if (!node)
        throw new CanvasServiceError('NODE_NOT_FOUND', 'Canvas node not found');
    let path;
    if (node.file.assetId) {
        const asset = await assets.resolve({
            sessionId: context.sessionId,
            assetId: node.file.assetId,
        });
        if (!asset)
            throw invalidFileReference(node.file.assetId);
        path = await resolveCanonicalFile(asset.absolutePath, node.file.assetId);
    }
    else {
        const reference = node.file.relativePath;
        path = await resolveCanonicalFile(resolve(context.workspaceDir, reference), reference);
        if (!workspaceRelativePath(context.workspaceDir, path))
            throw invalidFileReference(reference);
    }
    const mimeType = requireSupportedCanvasImage(tool, node, (await stat(path)).size);
    return {
        node,
        path,
        fileName: node.file.fileName ?? basename(node.file.relativePath),
        mimeType,
    };
}
async function prepareCanvasFile(context, target, assets) {
    requireCanvasFileTargetId(target.id);
    if (target.kind === 'workspace') {
        return prepareWorkspaceCanvasFile(context.workspaceDir, target);
    }
    const asset = await resolveCanvasFileAsset(context.sessionId, target, assets);
    const sourceIdentity = getCanvasFileTargetIdentity(target);
    if (!asset)
        throw invalidFileReference(sourceIdentity);
    return materializePreparedCanvasFile(context.workspaceDir, target.id, sourceIdentity, asset);
}
function requireCanvasFileTargetId(value) {
    if (!value.trim()) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas file target id is required');
    }
}
async function prepareWorkspaceCanvasFile(workspaceDir, target) {
    const prepared = await validateWorkspaceFileReference(workspaceDir, {
        kind: 'add_file',
        nodeId: target.id,
        relativePath: target.relativePath,
        layout: { x: 0, y: 0, width: 1, height: 1, zIndex: 0 },
    });
    return { id: target.id, relativePath: prepared.relativePath };
}
async function resolveCanvasFileAsset(sessionId, target, assets) {
    switch (target.kind) {
        case 'asset':
            return assets.resolve({ sessionId, assetId: target.assetId });
        case 'session_deliverable':
            return assets.importDeliverable({ sessionId, path: target.sourcePath });
        case 'external_file':
            return assets.importExternal({ sessionId, path: target.sourcePath });
    }
}
function getCanvasFileTargetIdentity(target) {
    return target.kind === 'asset' ? target.assetId : target.sourcePath;
}
async function materializePreparedCanvasFile(workspaceDir, id, sourceIdentity, asset) {
    try {
        const relativePath = await materializeCanvasAsset(workspaceDir, asset, sourceIdentity);
        return {
            id,
            relativePath,
            assetId: asset.assetId,
            fileName: asset.fileName,
            mimeType: asset.mimeType,
            sizeBytes: asset.bytes,
            sha256: asset.sha256,
        };
    }
    catch (error) {
        if (error instanceof CanvasServiceError)
            throw error;
        throw invalidFileReference(sourceIdentity);
    }
}
function operationChangesAssetReferences(operation) {
    return operation.mutations.some((mutation) => mutation.kind === 'add_file' || mutation.kind === 'remove_node');
}
async function validateFileReferences(context, operation, assets) {
    const assetIds = new Set(operation.mutations.flatMap((mutation) => mutation.kind === 'add_file' && 'assetId' in mutation && mutation.assetId
        ? [mutation.assetId]
        : []));
    const resolved = assetIds.size > 0
        ? await assets.resolveMany({ sessionId: context.sessionId, assetIds: [...assetIds] })
        : new Map();
    const mutations = await Promise.all(operation.mutations.map((mutation) => validateFileReference(context, mutation, assets, resolved)));
    return { ...operation, mutations };
}
async function validateFileReference(context, mutation, assets, resolved) {
    if (mutation.kind !== 'add_file')
        return mutation;
    if ('assetId' in mutation && mutation.assetId) {
        const asset = resolved.get(mutation.assetId);
        if (!asset)
            throw invalidFileReference(mutation.assetId);
        return prepareAssetMutation(context, mutation, asset, mutation.assetId);
    }
    const requestPath = mutation.relativePath;
    if (requestPath === undefined)
        throw invalidFileReference(requestPath);
    const deliverablePath = decodeSessionDeliverableCanvasReference(requestPath);
    if (deliverablePath) {
        const asset = await assets.importDeliverable({
            sessionId: context.sessionId,
            path: deliverablePath,
        });
        if (!asset)
            throw invalidFileReference(requestPath);
        return prepareAssetMutation(context, mutation, asset, requestPath);
    }
    return validateWorkspaceFileReference(context.workspaceDir, mutation);
}
async function prepareAssetMutation(context, mutation, asset, reference) {
    return {
        kind: 'add_file',
        nodeId: mutation.nodeId,
        layout: mutation.layout,
        relativePath: await materializeCanvasAsset(context.workspaceDir, asset, reference),
        asset,
    };
}
async function validateWorkspaceFileReference(workspaceDir, mutation) {
    const requestPath = mutation.relativePath;
    if (requestPath === undefined || isAbsolute(requestPath))
        throw invalidFileReference(requestPath);
    if (requestPath.trim().length === 0)
        throw invalidFileReference(requestPath);
    const canonicalFile = await resolveCanonicalFile(resolve(workspaceDir, requestPath), requestPath);
    const relativePath = workspaceRelativePath(workspaceDir, canonicalFile);
    if (!relativePath)
        throw invalidFileReference(requestPath);
    return { kind: 'add_file', nodeId: mutation.nodeId, layout: mutation.layout, relativePath };
}
async function materializeCanvasAsset(workspaceDir, asset, reference) {
    const canonicalSource = await resolveCanonicalFile(asset.absolutePath, reference);
    const relativePath = getCanvasAssetRelativePath(asset.assetId, asset.fileName);
    try {
        return await materializeAssetProjection(workspaceDir, canonicalSource, {
            relativePath,
            expectedBytes: asset.bytes,
            reference,
        });
    }
    catch (error) {
        if (error instanceof CanvasServiceError)
            throw error;
        throw invalidFileReference(reference);
    }
}
async function resolveCanonicalFile(path, reference) {
    try {
        const canonicalFile = await realpath(path);
        if (!(await stat(canonicalFile)).isFile())
            throw invalidFileReference(reference);
        return canonicalFile;
    }
    catch (error) {
        if (error instanceof CanvasServiceError)
            throw error;
        throw invalidFileReference(reference);
    }
}
async function materializeAssetProjection(workspaceDir, canonicalSource, options) {
    const { expectedBytes, reference, relativePath } = options;
    const targetPath = resolve(workspaceDir, relativePath);
    const targetDirectory = dirname(targetPath);
    await mkdir(targetDirectory, { recursive: true });
    const canonicalTargetDirectory = await realpath(targetDirectory);
    if (!isWithinWorkspace(workspaceDir, canonicalTargetDirectory)) {
        throw invalidFileReference(reference);
    }
    const canonicalTargetPath = resolve(canonicalTargetDirectory, basename(targetPath));
    const existingRelativePath = await existingAssetProjection(workspaceDir, canonicalTargetPath, expectedBytes);
    if (existingRelativePath)
        return existingRelativePath;
    const tempPath = resolve(canonicalTargetDirectory, `.${randomUUID()}.canvas-import`);
    try {
        await replaceProjectedFile(canonicalSource, tempPath, canonicalTargetPath);
    }
    finally {
        await removeFileIfPresent(tempPath);
    }
    const materializedRelativePath = workspaceRelativePath(workspaceDir, await realpath(canonicalTargetPath));
    if (!materializedRelativePath)
        throw invalidFileReference(reference);
    return materializedRelativePath;
}
async function existingAssetProjection(workspaceDir, targetPath, expectedBytes) {
    try {
        const info = await lstat(targetPath);
        if (!info.isFile() || info.isSymbolicLink() || info.size !== expectedBytes)
            return undefined;
        return workspaceRelativePath(workspaceDir, await realpath(targetPath));
    }
    catch {
        return undefined;
    }
}
async function replaceProjectedFile(sourcePath, tempPath, targetPath) {
    // COPYFILE_FICLONE keeps the workspace projection on copy-on-write storage
    // where supported, without sharing a mutable inode with the immutable asset.
    await copyFile(sourcePath, tempPath, constants.COPYFILE_FICLONE);
    try {
        await rename(tempPath, targetPath);
    }
    catch {
        await rm(targetPath, { force: true });
        await rename(tempPath, targetPath);
    }
}
async function ensureAssetProjections(context, document, assets) {
    const assetIds = [
        ...new Set(document.nodes.flatMap((node) => (node.file.assetId ? [node.file.assetId] : []))),
    ];
    if (assetIds.length === 0)
        return;
    const resolved = await assets.resolveMany({ sessionId: context.sessionId, assetIds });
    const projections = assetIds.map((assetId) => {
        const asset = resolved.get(assetId);
        if (!asset)
            throw invalidFileReference(assetId);
        return { assetId, asset };
    });
    for (let start = 0; start < projections.length; start += PROJECTION_BATCH) {
        await Promise.all(projections
            .slice(start, start + PROJECTION_BATCH)
            .map(({ assetId, asset }) => materializeCanvasAsset(context.workspaceDir, asset, assetId)));
    }
}
async function removeFileIfPresent(path) {
    try {
        await rm(path, { force: true });
    }
    catch {
        // Best-effort cleanup for a temporary import path.
    }
}
function workspaceRelativePath(workspaceDir, candidate) {
    const relativePath = relative(workspaceDir, candidate);
    if (!relativePath)
        return undefined;
    if (isAbsolute(relativePath))
        return undefined;
    if (relativePath === '..')
        return undefined;
    if (relativePath.startsWith(`..${sep}`))
        return undefined;
    return relativePath.split(sep).join('/');
}
function isWithinWorkspace(workspaceDir, candidate) {
    const relativePath = relative(workspaceDir, candidate);
    if (isAbsolute(relativePath))
        return false;
    if (relativePath === '..')
        return false;
    return !relativePath.startsWith(`..${sep}`);
}
function applyMutations(current, mutations, updatedAtMs) {
    const draft = {
        nodes: current.nodes.map(cloneNode),
        elements: current.elements.map(cloneCanvasElement),
    };
    for (const mutation of mutations)
        applyMutation(draft, mutation);
    // Replacing an asset removes and re-adds the same node in one operation. Array order
    // breaks zIndex ties, so keep existing nodes in place and append only genuinely new ids.
    if (mutations.some((mutation) => mutation.kind === 'remove_node') &&
        mutations.some((mutation) => mutation.kind === 'add_file')) {
        const order = new Map(current.nodes.map(({ id }, index) => [id, index]));
        draft.nodes.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    }
    // Membership is checked once on the final state: UI history diffs remove, update and
    // add related layers in that order inside one operation.
    validateCanvasHierarchy(draft);
    return {
        ...current,
        changeSeq: current.changeSeq + 1,
        nodes: draft.nodes,
        elements: draft.elements,
        updatedAtMs,
    };
}
function applyMutation(draft, mutation) {
    switch (mutation.kind) {
        case 'add_file':
            requireUnusedCanvasId(draft, mutation.nodeId);
            draft.nodes.push(addedFileNode(mutation));
            return;
        case 'update_layout':
            updateCanvasLayout(draft, mutation.nodeId, mutation.layout);
            return;
        case 'remove_node':
            removeCanvasItem(draft, mutation.nodeId);
            return;
        case 'add_annotation':
        case 'update_annotation':
        case 'remove_annotation': {
            const node = requireFileNode(draft, mutation.nodeId, mutation.kind);
            draft.nodes[node.index] = annotatedNode(node.item, mutation);
            return;
        }
        default:
            applyCanvasLayerMutation(draft, mutation);
    }
}
function addedFileNode(mutation) {
    return {
        id: mutation.nodeId,
        type: 'file_ref',
        file: mutation.asset
            ? {
                relativePath: mutation.relativePath,
                assetId: mutation.asset.assetId,
                fileName: mutation.asset.fileName,
                mimeType: mutation.asset.mimeType,
                sizeBytes: mutation.asset.bytes,
                sha256: mutation.asset.sha256,
            }
            : { relativePath: mutation.relativePath },
        layout: { ...mutation.layout },
        annotations: [],
    };
}
function annotatedNode(node, mutation) {
    switch (mutation.kind) {
        case 'add_annotation':
            return appendAnnotation(node, mutation.annotation);
        case 'update_annotation':
            return updateAnnotation(node, mutation.annotation);
        case 'remove_annotation':
            return removeAnnotation(node, mutation.annotationId);
    }
}
function removeAnnotation(node, annotationId) {
    if (!node.annotations.some((annotation) => annotation.id === annotationId)) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation does not exist');
    }
    return {
        ...node,
        annotations: node.annotations.filter((annotation) => annotation.id !== annotationId),
    };
}
function appendAnnotation(node, annotation) {
    if (!supportsCanvasImageAnnotation(node.file.fileName ?? node.file.relativePath)) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotations are supported only for JPEG or PNG image nodes');
    }
    const identityExists = node.annotations.some((candidate) => candidate.id === annotation.id || candidate.number === annotation.number);
    if (identityExists) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
    }
    return {
        ...node,
        annotations: [...node.annotations, cloneAnnotation(annotation)],
    };
}
function updateAnnotation(node, annotation) {
    const annotationIndex = node.annotations.findIndex((candidate) => candidate.id === annotation.id);
    if (annotationIndex < 0) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation does not exist');
    }
    const numberConflict = node.annotations.some((candidate, index) => index !== annotationIndex && candidate.number === annotation.number);
    if (numberConflict) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
    }
    const annotations = node.annotations.map((candidate, index) => index === annotationIndex ? cloneAnnotation(annotation) : candidate);
    return { ...node, annotations };
}
function validateOperation(operation) {
    if (operation.schemaVersion !== 1 ||
        operation.operationId.trim().length === 0 ||
        operation.mutations.length === 0) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas operation is invalid');
    }
    for (const mutation of operation.mutations) {
        validateMutation(mutation);
    }
}
function validateMutation(mutation) {
    if (mutation.nodeId.trim().length === 0) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas mutation node identity is invalid');
    }
    switch (mutation.kind) {
        case 'add_file':
            validateAddFileIdentity(mutation);
            validateCanvasLayout(mutation.layout, false);
            return;
        case 'update_layout':
            // The target decides on apply whether an empty size is valid (lines, pens, groups).
            validateCanvasLayout(mutation.layout, true);
            return;
        case 'add_annotation':
        case 'update_annotation':
            validateAnnotation(mutation.annotation);
            return;
        case 'remove_annotation':
            if (mutation.annotationId.trim().length === 0) {
                throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
            }
            return;
        case 'remove_node':
            return;
        default:
            validateCanvasLayerMutation(mutation);
    }
}
function validateAddFileIdentity(mutation) {
    const hasRelativePath = 'relativePath' in mutation &&
        typeof mutation.relativePath === 'string' &&
        mutation.relativePath.trim().length > 0;
    const hasAssetId = 'assetId' in mutation &&
        typeof mutation.assetId === 'string' &&
        mutation.assetId.trim().length > 0;
    if (hasRelativePath === hasAssetId) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas add_file requires exactly one file identity');
    }
}
function validateAnnotation(annotation) {
    if (!isValidAnnotationMetadata(annotation) || !isValidNormalizedRect(annotation.normalizedRect)) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation is invalid');
    }
}
function isValidAnnotationMetadata(annotation) {
    return (annotation.id.trim().length > 0 &&
        Number.isSafeInteger(annotation.number) &&
        annotation.number > 0 &&
        (annotation.action === 'comment' || annotation.action === 'erase') &&
        annotation.comment.trim().length > 0 &&
        Number.isSafeInteger(annotation.createdAtMs) &&
        annotation.createdAtMs >= 0);
}
function isValidNormalizedRect(rect) {
    return ([rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
        rect.x >= 0 &&
        rect.y >= 0 &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.x + rect.width <= 1 &&
        rect.y + rect.height <= 1);
}
function readDocument(db, context) {
    const row = db
        .select({ documentJson: canvasDocuments.documentJson })
        .from(canvasDocuments)
        .where(eq(canvasDocuments.sessionId, context.sessionId))
        .get();
    return row ? parseDocument(row.documentJson, context) : undefined;
}
function readOperation(db, sessionId, operationId) {
    return db
        .select({
        fingerprint: canvasOperations.fingerprint,
        appliedChangeSeq: canvasOperations.appliedChangeSeq,
    })
        .from(canvasOperations)
        .where(and(eq(canvasOperations.sessionId, sessionId), eq(canvasOperations.operationId, operationId)))
        .get();
}
function applyResultFromReceipt(db, context, operationId, fingerprint) {
    const receipt = readOperation(db, context.sessionId, operationId);
    if (!receipt)
        return undefined;
    if (receipt.fingerprint !== fingerprint) {
        throw new CanvasServiceError('OPERATION_ID_REUSED', 'operationId was already used for a different operation');
    }
    const document = readDocument(db, context);
    if (!document ||
        !Number.isSafeInteger(receipt.appliedChangeSeq) ||
        receipt.appliedChangeSeq <= 0 ||
        document.changeSeq < receipt.appliedChangeSeq) {
        throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas operation receipt is inconsistent with the current document', {
            operationId,
            appliedChangeSeq: receipt.appliedChangeSeq,
            currentChangeSeq: document?.changeSeq,
        });
    }
    return { operationId, document };
}
function writeDocument(db, document) {
    db.insert(canvasDocuments)
        .values({
        sessionId: document.sessionId,
        canvasId: document.canvasId,
        documentJson: JSON.stringify(document),
        changeSeq: document.changeSeq,
        updatedAtMs: document.updatedAtMs,
    })
        .onConflictDoUpdate({
        target: canvasDocuments.sessionId,
        set: {
            documentJson: JSON.stringify(document),
            changeSeq: document.changeSeq,
            updatedAtMs: document.updatedAtMs,
        },
    })
        .run();
}
function syncAssetReferencesIfNeeded(db, document) {
    const expected = document.nodes.flatMap((node) => node.file.assetId ? [{ nodeId: node.id, assetId: node.file.assetId }] : []);
    const current = db
        .select({ nodeId: canvasAssetReferences.nodeId, assetId: canvasAssetReferences.assetId })
        .from(canvasAssetReferences)
        .where(eq(canvasAssetReferences.sessionId, document.sessionId))
        .all();
    if (current.length === expected.length &&
        current.every((row) => expected.some((candidate) => candidate.nodeId === row.nodeId && candidate.assetId === row.assetId))) {
        return;
    }
    db.transaction((transaction) => writeAssetReferences(transaction, document), {
        behavior: 'immediate',
    });
}
function writeAssetReferences(db, document) {
    db.delete(canvasAssetReferences)
        .where(eq(canvasAssetReferences.sessionId, document.sessionId))
        .run();
    const references = document.nodes.flatMap((node) => node.file.assetId
        ? [
            {
                sessionId: document.sessionId,
                nodeId: node.id,
                assetId: node.file.assetId,
                createdAtMs: document.updatedAtMs,
            },
        ]
        : []);
    if (references.length > 0)
        db.insert(canvasAssetReferences).values(references).run();
}
function emptyDocument(context, updatedAtMs) {
    return {
        schemaVersion: 1,
        canvasId: context.canvasId,
        sessionId: context.sessionId,
        changeSeq: 0,
        nodes: [],
        elements: [],
        updatedAtMs,
    };
}
function parseDocument(raw, context) {
    const document = JSON.parse(raw);
    if (!isStoredDocument(document, context)) {
        throw new Error('Stored Canvas document is invalid');
    }
    return {
        ...document,
        nodes: document.nodes.map((node) => ({
            ...node,
            annotations: Array.isArray(node.annotations) ? node.annotations.map(cloneAnnotation) : [],
        })),
        elements: (document.elements ?? []).map(cloneCanvasElement),
    };
}
function isStoredDocument(document, context) {
    return (document.schemaVersion === 1 &&
        document.canvasId === context.canvasId &&
        document.sessionId === context.sessionId &&
        Number.isSafeInteger(document.changeSeq) &&
        Array.isArray(document.nodes) &&
        (document.elements === undefined || Array.isArray(document.elements)));
}
function operationFingerprint(operation) {
    return createHash('sha256').update(JSON.stringify(operation)).digest('hex');
}
function cloneNode(node) {
    return {
        ...node,
        file: { ...node.file },
        layout: { ...node.layout },
        annotations: node.annotations.map(cloneAnnotation),
        ...(node.layer ? { layer: cloneCanvasLayer(node.layer) } : {}),
    };
}
function cloneAnnotation(annotation) {
    return {
        ...annotation,
        normalizedRect: { ...annotation.normalizedRect },
    };
}
function invalidFileReference(relativePath) {
    return new CanvasServiceError('INVALID_FILE_REFERENCE', 'File reference is outside the workspace or unavailable', {
        relativePath: relativePath ?? '',
    });
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
async function runAfter(previous, operation) {
    await ignoreFailure(previous);
    return operation();
}
async function ignoreFailure(promise) {
    try {
        await promise;
    }
    catch {
        // One failed operation must not poison later operations in the same Session Canvas.
    }
}
//# sourceMappingURL=local-canvas.service.js.map