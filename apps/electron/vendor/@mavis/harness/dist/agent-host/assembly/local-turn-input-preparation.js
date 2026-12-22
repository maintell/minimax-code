import { peerSessionEnvelope } from './payload/peer-session-envelope.js';
import { attachmentKey, buildAttachmentReminder, inlineMediaCandidates, isNonMaterializedAttachment, prepareSteeringTeardownCanonicalInput, toBrowserAssets, validatePreparedAttachment, } from './payload/local-turn-attachments.js';
import { detectReferencedOfficialHostCapabilityPlugins, findTrustedHostCapabilityPlugin, } from './local-turn-plugin-capabilities.js';
import { createCanonicalAgentHostSteeringInput, createCanonicalAgentHostUserInput, isUserAuthoredSource, } from '../canonical-user-input.js';
import { createBackgroundTaskHostMetadata } from '../history/background/host-metadata.js';
import { assertAgentHostCapabilityAvailable } from '../empty-dependencies.js';
import { messagesCarrySessionId } from '../compaction/session-identity.js';
import { prepareLocalInlineMedia, resolveInlineMediaCapabilities, } from '../preparation/inline-media.js';
import { projectLocalAgentReferencesForModel, } from '../preparation/agent-prompt-surface.js';
import { buildSlashSkillReminder, modelCapabilities, optionalReminderBlock, } from '../preparation/system-prompt/reminder-blocks.js';
import { isLegacyInlinedStartWindow } from '../execution/model-hooks/static-first-user-message.js';
import { buildResumedTasksReminder, } from '../history/background/resumed-task-reminder.js';
export { prepareSteeringTeardownCanonicalInput };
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
        const inlineCapabilities = resolveInlineMediaCapabilities(capabilities, input.preparation.llm);
        const selectedMedia = await prepareLocalInlineMedia(inlineMediaCandidates(attachments), inlineCapabilities, this.options.getImageEncoding?.(), this.options.inlineMediaFs ?? this.options.fs);
        const channelContext = canonicalUserInput.messages.find((message) => message.channelContext)?.channelContext;
        const system = settleSystemReminderBlocks(validateSystemReminder(await this.options.reminders.buildSystem(systemReminderInput(input, promptText, channelContext?.platform))), isLegacyInlinedStartWindow(input.history));
        const attachmentBlock = buildAttachmentReminder(attachments, selectedMedia.inlinedKeys, capabilities, selectedMedia);
        const skillBlock = buildSlashSkillReminder(canonicalUserInput, input.preparation.agentConfig);
        const resumed = await this.prepareResumedTasksReminder(input);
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
            ...system.staticField,
            reminderBlocks: [system.systemBlock, attachmentBlock, skillBlock, resumed.block].filter((block) => Boolean(block)),
            ...(resumed.taskIds.length > 0 ? { resumedTaskReminderIds: resumed.taskIds } : {}),
            loadBackgroundReminder: createBackgroundReminderLoader(this.options.reminders, input.session),
            ...(channelContext ? { channelContext } : {}),
            ...system.diagnosticField,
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
        const inlineCapabilities = resolveInlineMediaCapabilities(capabilities, input.preparation.llm);
        const selectedMedia = await prepareLocalInlineMedia(inlineMediaCandidates(attachments), inlineCapabilities, this.options.getImageEncoding?.(), this.options.inlineMediaFs ?? this.options.fs);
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
function systemReminderInput(input, promptText, channelPlatform) {
    return {
        session: input.session,
        agent: input.agent,
        agentConfig: input.preparation.agentConfig,
        promptText,
        turnId: input.lease.turnId,
        ...(channelPlatform ? { channelPlatform } : {}),
        ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
        ...(input.history && messagesCarrySessionId(input.history, input.session.sessionId)
            ? { sessionIdInContext: true }
            : {}),
    };
}
function mergeReminderEnvelopes(first, second) {
    const strip = (block) => block
        .trim()
        .replace(/^<system-reminder>\s*/u, '')
        .replace(/\s*<\/system-reminder>$/u, '')
        .trim();
    const bodies = [strip(first), strip(second)].filter(Boolean);
    return bodies.length > 0 ? `<system-reminder>\n${bodies.join('\n\n')}\n</system-reminder>` : '';
}
function settleSystemReminderBlocks(system, legacyInlinedWindow = false) {
    const staticSystemBlock = optionalReminderBlock('static-system', system.staticContent ?? '');
    const systemBlock = optionalReminderBlock('system', system.content);
    system.finalizeTelemetry?.({
        content: [staticSystemBlock, systemBlock].filter(Boolean).join('\n\n'),
        ...(system.diagnostic !== undefined ? { diagnostic: system.diagnostic } : {}),
    });
    if (legacyInlinedWindow && staticSystemBlock) {
        return {
            systemBlock: mergeReminderEnvelopes(staticSystemBlock, systemBlock),
            staticField: {},
            diagnosticField: system.diagnostic !== undefined ? { systemReminderDiagnostic: system.diagnostic } : {},
        };
    }
    return {
        systemBlock,
        staticField: staticSystemBlock ? { staticReminderBlocks: [staticSystemBlock] } : {},
        diagnosticField: system.diagnostic !== undefined ? { systemReminderDiagnostic: system.diagnostic } : {},
    };
}
function validateSystemReminder(value) {
    if (!value || typeof value.content !== 'string') {
        throw new TypeError('System reminder owner returned invalid v2 facts.');
    }
    return value;
}
function createBackgroundReminderLoader(reminders, session) {
    return async () => validateBackgroundReminder(await reminders.buildBackground({ session }));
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