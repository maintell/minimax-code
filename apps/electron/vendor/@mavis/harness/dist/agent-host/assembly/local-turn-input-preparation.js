import { peerSessionEnvelope } from './payload/peer-session-envelope.js';
import { detectReferencedOfficialHostCapabilityPlugins, findTrustedHostCapabilityPlugin, } from './local-turn-plugin-capabilities.js';
import { createCanonicalAgentHostSteeringInput, createCanonicalAgentHostUserInput, isUserAuthoredSource, } from '../canonical-user-input.js';
import { createBackgroundTaskHostMetadata } from '../history/background/host-metadata.js';
import { assertAgentHostCapabilityAvailable } from '../empty-dependencies.js';
import { messagesCarrySessionId } from '../compaction/session-identity.js';
import { escapeXmlAttribute } from '../xml-attribute.js';
import { prepareLocalInlineMedia, } from '../preparation/inline-media.js';
import { projectLocalAgentReferencesForModel, } from '../preparation/agent-prompt-surface.js';
import { buildSpaceReferenceAttachmentBody, isNativeAssetNodeId, } from '../preparation/system-prompt/prompt-blocks.js';
import { buildSlashSkillReminder, modelCapabilities, optionalReminderBlock, } from '../preparation/system-prompt/reminder-blocks.js';
import { buildResumedTasksReminder, } from '../history/background/resumed-task-reminder.js';
/**
 * V2-owned projection from admitted input facts into runner-ready message
 * metadata. Concrete storage/reminder owners supply raw facts; this class owns
 * FIFO attachment mapping, capability selection, reminder order and caller
 * classification.
 */
export class LocalTurnInputPreparer {
    options;
    constructor(options) {
        this.options = options;
        assertAgentHostCapabilityAvailable('background-reminder-facts', typeof options.reminders?.buildBackground === 'function');
        assertAgentHostCapabilityAvailable('background-task-read-confirmation', typeof options.reminders?.confirmBackgroundTaskReads === 'function');
        assertAgentHostCapabilityAvailable('system-reminder-facts', typeof options.reminders?.buildSystem === 'function');
    }
    async prepare(input) {
        const projectAgentReferences = this.createAgentReferenceProjector(input.preparation.agentConfig);
        const { batchInputs, canonicalUserInput, promptText, promptTexts, genuineUserQueryText, genuineUserQueryTexts, } = await this.prepareInitialPromptBatch(input, projectAgentReferences);
        const attachments = await this.prepareAttachments({
            lease: input.lease,
            messages: canonicalUserInput.messages,
            messageIndexOffset: 0,
        });
        const capabilities = modelCapabilities(input.preparation.agentConfig);
        const selectedMedia = await prepareLocalInlineMedia(inlineMediaCandidates(attachments), capabilities, this.options.getImageEncoding?.(), this.options.inlineMediaFs ?? this.options.fs);
        const system = validateSystemReminder(await this.options.reminders.buildSystem(systemReminderInput(input, promptText)));
        const systemBlock = optionalReminderBlock('system', system.content);
        system.finalizeTelemetry?.({
            content: systemBlock,
            ...(system.diagnostic !== undefined ? { diagnostic: system.diagnostic } : {}),
        });
        const attachmentBlock = buildAttachmentReminder(attachments, selectedMedia.inlinedKeys, capabilities, selectedMedia);
        const skillBlock = buildSlashSkillReminder(canonicalUserInput, input.preparation.agentConfig);
        const resumed = await this.prepareResumedTasksReminder(input);
        const channelContext = canonicalUserInput.messages.find((message) => message.channelContext)?.channelContext;
        const agentKind = await this.classifyAgentKind(input.session);
        const coordinator = input.receiverIsCoordinator === true;
        return {
            ...(batchInputs
                ? {
                    initialBatchMessages: batchInputs.map((member, index) => {
                        const keys = new Set(attachments.flatMap((entry) => entry.messageIndex === index && entry.prepared
                            ? [attachmentKey(entry.messageIndex, entry.prepared)]
                            : []));
                        const inline = selectedMedia.items
                            .filter((item) => keys.has(item.key))
                            .map((item) => item.attachment);
                        return {
                            text: peerSessionEnvelope(member.messages, promptTexts[index], coordinator),
                            ...(inline.length > 0 ? { attachments: inline } : {}),
                            ...backgroundTaskOrigin(member.messages),
                        };
                    }),
                    initialBatchGenuineUserQueryTexts: genuineUserQueryTexts,
                }
                : {}),
            // The executor sends initialBatchMessages and drops this joined prompt
            // whenever a batch exists, so wrapping it would label text nobody reads.
            promptText: batchInputs
                ? promptText
                : peerSessionEnvelope(canonicalUserInput.messages, promptText, coordinator),
            genuineUserQueryText,
            userMessage: {
                ...(selectedMedia.attachments.length > 0 ? { attachments: selectedMedia.attachments } : {}),
                ...backgroundTaskOrigin(canonicalUserInput.messages),
            },
            caller: mapCaller(input.provenance.source, channelContext),
            ...(agentKind ? { agentKind } : {}),
            browserAssets: toBrowserAssets(attachments),
            reminderBlocks: [systemBlock, attachmentBlock, skillBlock, resumed.block].filter((block) => Boolean(block)),
            ...(resumed.taskIds.length > 0 ? { resumedTaskReminderIds: resumed.taskIds } : {}),
            loadBackgroundReminder: async () => validateBackgroundReminder(await this.options.reminders.buildBackground({ session: input.session })),
            ...(channelContext ? { channelContext } : {}),
            ...(system.diagnostic !== undefined ? { systemReminderDiagnostic: system.diagnostic } : {}),
        };
    }
    /** This Turn's resumed-task reminder block and the rounds it announced. */
    async prepareResumedTasksReminder(input) {
        return buildResumedTasksReminder({
            build: this.options.reminders.buildResumedTasks,
            session: input.session,
            ...(input.executionMode ? { executionMode: input.executionMode } : {}),
            ...(this.options.logger ? { logger: this.options.logger } : {}),
        });
    }
    /** The host's `agentKind` classification; never fails the Turn. */
    async classifyAgentKind(session) {
        const resolveAgentKind = this.options.resolveAgentKind;
        if (!resolveAgentKind)
            return undefined;
        try {
            return await resolveAgentKind(session);
        }
        catch {
            return undefined;
        }
    }
    async prepareInitialPromptBatch(input, projectAgentReferences) {
        const batchInputs = input.immediateSendBatch?.members.map((member) => createCanonicalAgentHostUserInput({
            input: member.input,
            genuineUserQueryText: member.genuineUserQueryText,
            provenance: member.provenance,
        }));
        const canonicalUserInputs = batchInputs ?? [input.canonicalUserInput];
        const rawGenuineUserQueryTexts = input.immediateSendBatch
            ? input.immediateSendBatch.members.map((member) => member.genuineUserQueryText)
            : [input.genuineUserQueryText];
        const promptTexts = [];
        const genuineUserQueryTexts = [];
        for (const [index, canonicalUserInput] of canonicalUserInputs.entries()) {
            const projected = await this.projectCanonicalUserInput({
                canonicalUserInput,
                genuineUserQueryText: rawGenuineUserQueryTexts[index] ?? '',
                provenance: input.immediateSendBatch
                    ? (input.immediateSendBatch.members[index]?.provenance ?? input.provenance)
                    : input.provenance,
                projectAgentReferences,
            });
            promptTexts.push(await this.materializePrompt({ ...input, canonicalUserInput }, projected.content));
            genuineUserQueryTexts.push(projected.genuineUserQueryText);
        }
        const promptText = promptTexts.join('\n\n');
        return {
            batchInputs,
            canonicalUserInput: batchInputs
                ? { text: promptText, messages: batchInputs.flatMap((member) => member.messages) }
                : input.canonicalUserInput,
            promptText,
            promptTexts,
            genuineUserQueryText: genuineUserQueryTexts[0] ?? '',
            genuineUserQueryTexts,
        };
    }
    async materializePrompt(input, content) {
        const materializePrompt = this.options.materializePrompt;
        if (!materializePrompt)
            return content;
        const promptText = await materializePrompt({
            content,
            workspaceDir: input.session.workspaceDir,
            signal: input.lease.signal,
        });
        if (typeof promptText !== 'string') {
            throw new TypeError('Prompt materializer returned an invalid v2 prompt.');
        }
        return promptText;
    }
    isComputerUsePluginReferenced(message, capabilities) {
        const plugin = findTrustedHostCapabilityPlugin({
            capabilities,
            capability: 'computer-use',
            pluginId: this.options.computerUsePluginId,
        });
        return (plugin !== undefined &&
            detectReferencedOfficialHostCapabilityPlugins({
                capabilities,
                capability: 'computer-use',
                userInput: message,
            }).includes(plugin.name));
    }
    async prepareSteering(input) {
        const projectAgentReferences = this.createAgentReferenceProjector(input.preparation.agentConfig);
        const canonical = createCanonicalAgentHostSteeringInput({
            input: input.message,
            provenance: input.provenance,
        });
        const attachments = await this.prepareAttachments({
            lease: input.lease,
            messages: canonical.messages,
            messageIndexOffset: input.messageIndexOffset,
        });
        const capabilities = modelCapabilities(input.preparation.agentConfig);
        const selectedMedia = await prepareLocalInlineMedia(inlineMediaCandidates(attachments), capabilities, this.options.getImageEncoding?.(), this.options.inlineMediaFs ?? this.options.fs);
        const reminderBlocks = [
            buildAttachmentReminder(attachments, selectedMedia.inlinedKeys, capabilities, selectedMedia),
            buildSlashSkillReminder(canonical, input.preparation.agentConfig),
        ].filter((block) => Boolean(block));
        const projected = await this.projectCanonicalUserInput({
            canonicalUserInput: canonical,
            genuineUserQueryText: input.genuineUserQueryText,
            provenance: input.provenance,
            projectAgentReferences,
        });
        // Persist only after accepted input preparation succeeds; the frozen tool set stays unchanged.
        if (input.computerUseAvailable === true &&
            input.message.computerUse?.enable === true &&
            input.provenance.source === 'api' &&
            !canonical.messages.some((message) => message.origin || message.channelContext) &&
            this.isComputerUsePluginReferenced(input.message, input.desktopCapabilities)) {
            await this.options.persistComputerUseSelection?.({
                sessionId: input.lease.sessionId,
            });
        }
        return {
            userMessage: {
                text: peerSessionEnvelope(canonical.messages, [...reminderBlocks, projected.content].filter(Boolean).join('\n\n'), input.receiverIsCoordinator === true),
                ...(selectedMedia.attachments.length > 0 ? { attachments: selectedMedia.attachments } : {}),
                ...backgroundTaskOrigin(canonical.messages),
            },
            genuineUserQueryText: projected.genuineUserQueryText,
            browserAssets: toBrowserAssets(attachments),
        };
    }
    async projectCanonicalUserInput(input) {
        const projectAgentReferences = input.projectAgentReferences;
        if (!projectAgentReferences || !isUserAuthoredSource(input.provenance.source)) {
            return {
                content: input.canonicalUserInput.text,
                genuineUserQueryText: input.genuineUserQueryText,
            };
        }
        const projectedMessages = await Promise.all(input.canonicalUserInput.messages.map(async (message, index) => {
            if (!shouldProjectUserMessage(message, index, input.genuineUserQueryText))
                return message;
            const text = await projectAgentReferences(message.text);
            return text === message.text ? message : { ...message, text };
        }));
        const matchingMessageIndex = input.canonicalUserInput.messages.findIndex((message) => message.text === input.genuineUserQueryText);
        const matchingMessage = input.canonicalUserInput.messages[matchingMessageIndex];
        const shouldKeepGenuineUserQueryText = input.genuineUserQueryText.length === 0 ||
            (matchingMessage &&
                !shouldProjectUserMessage(matchingMessage, matchingMessageIndex, input.genuineUserQueryText)) ||
            (!matchingMessage && input.canonicalUserInput.messages[0]?.origin);
        let genuineUserQueryText = input.genuineUserQueryText;
        if (!shouldKeepGenuineUserQueryText) {
            if (matchingMessage) {
                genuineUserQueryText = projectedMessages[matchingMessageIndex].text;
            }
            else {
                genuineUserQueryText = await projectAgentReferences(input.genuineUserQueryText);
            }
        }
        const [primary, ...queuedMessages] = projectedMessages;
        const canonical = createCanonicalAgentHostSteeringInput({
            input: {
                ...primary,
                ...(queuedMessages.length > 0 ? { queuedMessages } : {}),
            },
            provenance: input.provenance,
        });
        return { content: canonical.text, genuineUserQueryText };
    }
    createAgentReferenceProjector(agentConfig) {
        const projection = this.options.agentReferenceProjection;
        if (!projection)
            return undefined;
        // This projector belongs to one prepared turn. Its resolver cache covers
        // current input without holding authorization decisions after the turn ends.
        const resolutions = new Map();
        const resolveAgentReference = (requestRef) => {
            const cached = resolutions.get(requestRef);
            if (cached)
                return cached;
            const resolution = resolveProjectedAgentReference(projection, requestRef);
            resolutions.set(requestRef, resolution);
            return resolution;
        };
        return async (content) => await projectLocalAgentReferencesForModel({
            content,
            agentConfig,
            projection: { ...projection, resolveAgentReference },
        });
    }
    async prepareAttachments(input) {
        const raw = input.messages.flatMap((message, messageIndex) => (message.attachments ?? []).map((attachment, attachmentIndex) => ({
            attachment,
            attachmentIndex,
            messageIndex: input.messageIndexOffset + messageIndex,
        })));
        if (raw.every((entry) => isNonMaterializedAttachment(entry.attachment)))
            return raw;
        const assets = this.options.assets;
        assertAgentHostCapabilityAvailable('attachment-materializer', typeof assets?.materialize === 'function');
        if (!assets) {
            throw new TypeError('Attachment materializer is unavailable.');
        }
        return Promise.all(raw.map(async (entry) => isNonMaterializedAttachment(entry.attachment)
            ? entry
            : {
                ...entry,
                prepared: validatePreparedAttachment(await assets.materialize({
                    sessionId: input.lease.sessionId,
                    turnId: input.lease.turnId,
                    messageIndex: entry.messageIndex,
                    attachmentIndex: entry.attachmentIndex,
                    attachment: entry.attachment,
                })),
            }));
    }
}
function shouldProjectUserMessage(message, index, genuineUserQueryText) {
    if (message.origin)
        return false;
    return index > 0 || genuineUserQueryText.length > 0;
}
async function resolveProjectedAgentReference(projection, requestRef) {
    return await projection.resolveAgentReference(requestRef);
}
function toBrowserAssets(attachments) {
    return attachments.flatMap(({ prepared }) => prepared
        ? [{ filePath: prepared.filePath, fileName: prepared.fileName, mimeType: prepared.mimeType }]
        : []);
}
/**
 * A native Drive asset is never materialized, even when a caller still sends a
 * local source: the agent only gets its asset reference line and downloads it
 * by node id. A legacy `cs_` item is an ordinary attachment.
 */
function isUnavailableAttachment(attachment) {
    return (Boolean(attachment.error?.trim()) && !attachment.filePath?.trim() && !attachment.dataUrl?.trim());
}
function isReferenceOnlyAttachment(attachment) {
    return !isUnavailableAttachment(attachment) && isNativeAssetNodeId(attachment.driveNodeId);
}
function isNonMaterializedAttachment(attachment) {
    return isReferenceOnlyAttachment(attachment) || isUnavailableAttachment(attachment);
}
/** Align batch accounting with the v1 hosted attachment classifier before materialization. */
const SUPPORTED_NATIVE_IMAGE_PATH = /\.(?:jpe?g|png|gif|webp)$/iu;
function isImageAttachment(attachment) {
    if (attachment.type === 'image')
        return true;
    if (attachment.mimeType?.trim().toLowerCase().startsWith('image/'))
        return true;
    if (/^data:image\/[^,;]*[;,]/i.test(attachment.dataUrl ?? ''))
        return true;
    return [attachment.fileName, attachment.filePath].some((value) => SUPPORTED_NATIVE_IMAGE_PATH.test(value ?? ''));
}
function validateBackgroundReminder(value) {
    if (!value ||
        !Array.isArray(value.tasks) ||
        !Number.isSafeInteger(value.undeliveredTotal) ||
        value.undeliveredTotal < 0 ||
        !Number.isSafeInteger(value.terminalTotal) ||
        value.terminalTotal < value.undeliveredTotal ||
        value.tasks.length > 5 ||
        value.tasks.length > value.undeliveredTotal ||
        value.tasks.some((task) => !task ||
            typeof task.taskId !== 'string' ||
            !task.taskId ||
            !['succeeded', 'failed', 'canceled', 'lost'].includes(task.status) ||
            (task.endedAtMs !== undefined && !Number.isFinite(task.endedAtMs)))) {
        throw new TypeError('Background reminder owner returned invalid v2 facts.');
    }
    return value;
}
function backgroundTaskOrigin(messages) {
    const origins = messages.flatMap((message) => message.origin?.kind === 'background-task-terminal' ? [message.origin] : []);
    if (origins.length === 0)
        return {};
    const observedCounts = origins.flatMap((origin) => origin.observedTerminalCount === undefined ? [] : [origin.observedTerminalCount]);
    return {
        hostMetadata: createBackgroundTaskHostMetadata({
            kind: 'background-task-terminal',
            taskIds: [
                ...new Set(origins.flatMap((origin) => origin.taskIds.filter((taskId) => taskId.length > 0))),
            ],
            ...(observedCounts.length > 0 ? { observedTerminalCount: Math.max(...observedCounts) } : {}),
        }),
    };
}
/** Turn facts the system reminder owner needs; optional facts are omitted, not undefined. */
function systemReminderInput(input, promptText) {
    return {
        session: input.session,
        agent: input.agent,
        agentConfig: input.preparation.agentConfig,
        promptText,
        turnId: input.lease.turnId,
        ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
        ...(input.history && messagesCarrySessionId(input.history, input.session.sessionId)
            ? { sessionIdInContext: true }
            : {}),
    };
}
function validateSystemReminder(value) {
    if (!value || typeof value.content !== 'string') {
        throw new TypeError('System reminder owner returned invalid v2 facts.');
    }
    return value;
}
function validatePreparedAttachment(attachment) {
    if (!hasValidPreparedAttachmentFields(attachment)) {
        throw new TypeError('Attachment materializer returned an invalid v2 attachment fact.');
    }
    if (!hasValidInlineMedia(attachment.inlineMedia)) {
        throw new TypeError('Attachment materializer returned invalid v2 media facts.');
    }
    return attachment;
}
function hasValidPreparedAttachmentFields(attachment) {
    return (Boolean(attachment) &&
        ['image', 'video', 'text', 'file'].includes(attachment.kind) &&
        typeof attachment.filePath === 'string' &&
        Boolean(attachment.filePath) &&
        typeof attachment.fileName === 'string' &&
        Boolean(attachment.fileName) &&
        typeof attachment.mimeType === 'string');
}
function hasValidInlineMedia(media) {
    if (!media)
        return true;
    return (typeof media.id === 'string' &&
        Boolean(media.id) &&
        Number.isFinite(media.sizeBytes) &&
        media.sizeBytes >= 0 &&
        (media.data === undefined || typeof media.data === 'string'));
}
function buildAttachmentReminder(entries, inlinedKeys, capabilities, mediaNotes = {}) {
    if (entries.length === 0)
        return '';
    // 内联序号按清单里 inline="true" 的条目顺序从 1 开始，与模型收到的媒体顺序一致。一次发多条消息
    // (immediate-send batch)时，发给模型前会按消息顺序合并成一条，所以序号不分消息、连续编号。
    const context = {
        inlinedKeys,
        capabilities,
        dimensionNotes: mediaNotes.dimensionNotes ?? new Map(),
        rejectedReasons: mediaNotes.rejectedReasons ?? new Map(),
        inlineCount: 0,
    };
    const lines = entries.map((entry) => renderAttachmentElement(entry, context));
    return [
        '<system-reminder>',
        ...attachmentReminderLeadLines(entries),
        ...lines,
        '</system-reminder>',
    ].join('\n');
}
function renderAttachmentElement(entry, context) {
    if (entry.prepared)
        return preparedAttachmentElement(entry, entry.prepared, context);
    if (isUnavailableAttachment(entry.attachment))
        return unavailableAttachmentElement(entry);
    return referenceOnlyAttachmentElement(entry);
}
function attachmentReminderLeadLines(entries) {
    if (entries.some((entry) => entry.prepared)) {
        return [
            'The user provided local attachments for this turn. Use the exact file paths below and do not guess filenames.',
            'Attachments marked inline="true" are also attached to this message as media, in the order listed.',
        ];
    }
    if (entries.some((entry) => isReferenceOnlyAttachment(entry.attachment))) {
        return [
            'The user provided Space items for this turn. They have no local copies; do not guess file paths.',
        ];
    }
    return [
        'The user provided attachments for this turn that have no local workspace copies; do not guess file paths.',
    ];
}
function unavailableAttachmentElement(entry) {
    const { attachment } = entry;
    const mimeType = (attachment.mimeType ?? '').trim();
    const kind = teardownAttachmentKind(attachment, mimeType);
    const mime = mimeType ? ` mime="${escapeXmlAttribute(mimeType)}"` : '';
    return [
        `<attachment name="${escapeXmlAttribute(attachment.fileName?.trim() || 'attachment')}"${mime} message_index="${entry.messageIndex + 1}" kind="${kind}" inline="false" status="unavailable">`,
        ...unavailableAttachmentLines(attachment, mimeType, kind),
        '</attachment>',
    ].join('\n');
}
function unavailableAttachmentLines(attachment, mimeType, kind) {
    if (attachment.error?.trim() === 'space_fallback') {
        if (isNativeAssetNodeId(attachment.driveNodeId)) {
            const ref = buildSpaceReferenceAttachmentBody({
                folder: false,
                mimeType,
                image: kind === 'image',
                driveNodeId: attachment.driveNodeId,
                drivePath: attachment.drivePath,
                sizeBytes: attachment.sizeBytes,
            });
            return [
                ...ref.lines.slice(0, -1),
                "This attachment was not pre-downloaded into the workspace, but it was saved to the user's Space. Do not guess or fabricate its contents. Load the space skill and use space_download with its node_id to download it into the workspace when its contents are needed.",
            ];
        }
        return [
            "This attachment was not pre-downloaded into the workspace, but it was saved to the user's Space. Do not guess or fabricate its contents. Load the space skill, use space_search with this attachment's file name to locate it in Space, and download it into the workspace with space_download when its contents are needed.",
        ];
    }
    return [
        'This attachment was not retrieved properly and has no local or Space copy. Do not guess or fabricate its contents. Let the user know that the attachment was not received properly and suggest uploading it again.',
    ];
}
function preparedAttachmentElement(entry, prepared, context) {
    const key = attachmentKey(entry.messageIndex, prepared);
    const inlined = context.inlinedKeys.has(key);
    if (inlined)
        context.inlineCount += 1;
    const inline = inlined ? 'true' : 'false';
    const dimensionNote = context.dimensionNotes.get(key);
    const rejectedReason = inlined ? undefined : context.rejectedReasons.get(key);
    const inlineIndex = inlined ? context.inlineCount : undefined;
    return [
        `<attachment name="${escapeXmlAttribute(prepared.fileName)}" mime="${escapeXmlAttribute(prepared.mimeType)}" path="${escapeXmlAttribute(prepared.filePath)}" message_index="${entry.messageIndex + 1}" kind="${prepared.kind}" inline="${inline}">`,
        rejectedReason === undefined
            ? attachmentWorkflowInstruction(prepared.kind, inlineIndex, context.capabilities)
            : rejectedMediaInstruction(prepared.kind, rejectedReason),
        ...(dimensionNote ? [dimensionNote] : []),
        '</attachment>',
    ].join('\n');
}
/** No `path` attribute: the Space item has no local copy, only its Space reference. */
function referenceOnlyAttachmentElement(entry) {
    const { attachment } = entry;
    const mimeType = (attachment.mimeType ?? '').trim();
    const fileKind = teardownAttachmentKind(attachment, mimeType);
    const body = buildSpaceReferenceAttachmentBody({
        folder: attachment.type === 'folder',
        mimeType,
        image: fileKind === 'image',
        driveNodeId: attachment.driveNodeId,
        drivePath: attachment.drivePath,
        sizeBytes: attachment.sizeBytes,
    });
    const mime = mimeType ? ` mime="${escapeXmlAttribute(mimeType)}"` : '';
    const kind = body.folder ? 'folder' : fileKind;
    return [
        `<attachment name="${escapeXmlAttribute(attachment.fileName?.trim() || 'attachment')}"${mime} message_index="${entry.messageIndex + 1}" kind="${kind}" inline="false">`,
        ...body.lines,
        '</attachment>',
    ].join('\n');
}
/**
 * Media the model provider would reject on its own (see
 * `prepareLocalInlineMedia`): the read tool cannot show it as it is either,
 * so the agent is pointed at a corrected copy or a new file.
 */
function rejectedMediaInstruction(kind, reason) {
    if (kind === 'image') {
        return `This image is not provided inline because the model provider would reject it: ${reason}. Reading this file is refused for the same reason. If its contents are needed, save a copy inside the workspace that is cropped, padded or scaled to fit and read that, or ask the user for a new file.`;
    }
    return `This video is not provided inline because the model provider would reject it: ${reason}. Reading this file as it is will not show its contents either. If they are needed, make a corrected copy inside the workspace and read that, or ask the user for a new file.`;
}
function attachmentWorkflowInstruction(kind, inlineIndex, capabilities) {
    if (inlineIndex !== undefined) {
        const position = `This media attachment is also provided inline as media item ${inlineIndex} of this message.`;
        return kind === 'image'
            ? `${position} The inline copy may be resized or re-encoded; the file at path is the original.`
            : position;
    }
    if (kind === 'image' && capabilities?.support_image !== true) {
        return 'The current model cannot read this image inline. Do not use the read tool to infer its visual contents. If images_understand is available, pass the exact path to it; otherwise explain the limitation and ask the user to switch to a multimodal model or provide a text description.';
    }
    if (kind === 'video' && capabilities?.support_video !== true) {
        return 'The current model cannot read this video inline. Do not use the read tool to infer its visual contents. If videos_understand is available, pass the exact path to it; otherwise explain the limitation and ask the user to switch to a multimodal model or provide a text description.';
    }
    // 模型支持图片但没内联：超限、超数量、格式不支持、无法解码都用同一句。
    if (kind === 'image') {
        return "This image is not provided inline because it exceeds this model's inline media limits or its format is not supported. To view it, use the read tool on the exact path first. If read rejects it as too large or in an unsupported format, save a compressed or converted copy inside the workspace and read that copy.";
    }
    return 'Use the exact local path with an appropriate file/tool workflow when its contents are needed.';
}
function inlineMediaCandidates(entries) {
    return entries.flatMap((entry) => {
        const prepared = entry.prepared;
        const media = prepared?.inlineMedia;
        return prepared && media
            ? [
                {
                    key: attachmentKey(entry.messageIndex, prepared),
                    id: `${entry.messageIndex}:${entry.attachmentIndex}:${media.id}`,
                    mime: media.mime ?? prepared.mimeType,
                    sizeBytes: media.sizeBytes,
                    filePath: prepared.filePath,
                    ...(media.data ? { data: media.data } : {}),
                },
            ]
            : [];
    });
}
function attachmentKey(messageIndex, attachment) {
    return `${messageIndex}:${attachment.filePath}`;
}
/** Inline image payloads a steering message already carries as data URLs. */
const TEARDOWN_INLINE_IMAGE_DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/iu;
/**
 * Teardown has no resolved model, so the reminder must not claim the current
 * model cannot read media; non-inlined media keeps the generic path workflow.
 */
const TEARDOWN_ATTACHMENT_CAPABILITIES = {
    support_image: true,
    support_video: true,
};
/**
 * Decision v5 fall-to-session projection: renders one admitted-but-unconsumed
 * steering message into the canonical user input the teardown commit appends,
 * without a running Turn. It reuses the consumption path's canonical text
 * conversion (quoted-message rendering) and attachment-reminder format; the
 * Turn-bound materializer (file reads, transcode, capability-driven inline
 * selection) is unavailable here, so inline content degrades to the data-URL
 * images the message already carries while every attachment keeps its exact
 * path reference for the next model request. Never throws: a shape the strict
 * canonical capture rejects degrades to the raw message text.
 */
export function prepareSteeringTeardownCanonicalInput(input) {
    const canonical = teardownCanonicalInput(input);
    const entries = [];
    const inlinedKeys = new Set();
    const inline = [];
    canonical.messages.forEach((message, messageIndex) => {
        (message.attachments ?? []).forEach((attachment, attachmentIndex) => {
            if (isNonMaterializedAttachment(attachment)) {
                entries.push({ attachment, attachmentIndex, messageIndex });
                return;
            }
            const prepared = teardownPreparedAttachment(attachment);
            if (!prepared)
                return;
            const image = teardownInlineImage(attachment);
            if (image) {
                inline.push(image);
                inlinedKeys.add(attachmentKey(messageIndex, prepared));
            }
            entries.push({ attachment, attachmentIndex, messageIndex, prepared });
        });
    });
    const reminder = buildAttachmentReminder(entries, inlinedKeys, TEARDOWN_ATTACHMENT_CAPABILITIES);
    return {
        text: peerSessionEnvelope(canonical.messages, [reminder, canonical.text].filter(Boolean).join('\n\n'), input.receiverIsCoordinator === true),
        attachments: inline,
    };
}
function teardownCanonicalInput(input) {
    try {
        return createCanonicalAgentHostSteeringInput({
            input: input.message,
            provenance: input.provenance,
        });
    }
    catch {
        // Robustness: a shape the strict canonical capture rejects must not lose
        // the user's words on the teardown lane.
        return {
            text: typeof input.message?.text === 'string' ? input.message.text : '',
            messages: [],
        };
    }
}
/**
 * node:path is off-limits for the orchestration core (dependency-cruiser
 * agent-host-orchestration-core-self-contained), so derive the display name
 * with a plain string split; unexpected shapes fall back to the raw path.
 */
function teardownAttachmentBaseName(filePath) {
    return filePath.split(/[\\/]/).pop() ?? filePath;
}
function teardownPreparedAttachment(attachment) {
    const filePath = (attachment.filePath ?? '').trim();
    const dataUrl = (attachment.dataUrl ?? '').trim();
    if (!filePath && !dataUrl && !attachment.assetId)
        return undefined;
    const mimeType = (attachment.mimeType ?? '').trim();
    return {
        filePath,
        fileName: attachment.fileName?.trim() || teardownAttachmentBaseName(filePath) || 'attachment',
        mimeType,
        kind: teardownAttachmentKind(attachment, mimeType),
    };
}
function teardownAttachmentKind(attachment, mimeType) {
    if (isImageAttachment(attachment))
        return 'image';
    if (mimeType.toLowerCase().startsWith('video/'))
        return 'video';
    return 'file';
}
function teardownInlineImage(attachment) {
    const match = TEARDOWN_INLINE_IMAGE_DATA_URL.exec((attachment.dataUrl ?? '').trim());
    if (!match)
        return undefined;
    const data = match[2].replace(/\s+/gu, '');
    if (!data)
        return undefined;
    return { type: 'image', data, mimeType: match[1].toLowerCase() };
}
function mapCaller(source, channelContext) {
    if (source === 'cron')
        return 'cron';
    if (source === 'team')
        return 'team';
    if (channelContext || source.startsWith('channel:'))
        return 'channel_feishu';
    return 'chat';
}
//# sourceMappingURL=local-turn-input-preparation.js.map