/**
 * Proactive IM notification: pick the bot, resolve who receives it, pass the
 * delivery gate, then send the content and afterwards the files.
 *
 * Everything the tool layer already decided (workspace fence, regular file,
 * non-empty) is trusted here; this module owns what only the channel subsystem
 * knows: which bot is bound, who its owner is, which groups are allowed, what
 * the platform's size limits are, and the order content-then-files.
 */
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { deriveMediaKind, inferAssetMimeType } from '@mavis/shared';
import { imGatewayInboundClientName } from '../binding/storage/owner-store.js';
import { buildAccessControlKey } from '../access-control/access-control-store.js';
import { isCoordinatorAgentName } from '../ingress/coordinator-inbound.js';
import { resolveLocalRuntimeLocale } from '../delivery/receipt-locale.js';
import { classifyNotifyFailure } from './notify-failure.js';
import { assembleTelegramNotify, assembleWeChatNotify, buildNotifySourceLine, sanitizeFeishuNotifyMarkdown, } from './notify-format.js';
import { IM_NOTIFY_ERROR_CODES, ImNotifyPartialContentError, notifyContentTypeForPlatform, } from './notify-sender.js';
/**
 * A coordinator route admits only its verified Bot creator and never
 * bootstraps a first-DM owner row, so the owner store is not proof for it.
 * The send path and `listIMBots` decide this separately; only the wording below
 * is shared, so the two never drift apart in what the user reads.
 */
const COORDINATOR_CREATOR_UNKNOWN = 'This bot has no verified Bot creator on record. Finish Bot creation authorization for this Agent on Desktop, then try again.';
const NO_LIVE_CHANNEL = 'This bot has no live send channel right now.';
const OWNER_NOT_MESSAGED = 'The owner has not messaged this bot yet.';
const WECHAT_NEEDS_CONTEXT = 'WeChat needs the user to send a message first.';
const FEISHU_OWNER_NOT_OPEN_ID = 'The Feishu owner id is not an open_id, so the owner has to message the bot again.';
/**
 * Feishu header colours `content.color` accepts; re-checked host-side. Must stay
 * equal to `FEISHU_CARD_COLORS` in agent-tools (`local-im-notify-tools.ts`), which
 * is what the tool schema and the description offer; a focused test pins the two
 * together so they cannot drift.
 *
 * @internal Exported only for that focused test.
 */
export const FEISHU_CARD_COLORS = new Set([
    'blue',
    'wathet',
    'turquoise',
    'green',
    'yellow',
    'orange',
    'red',
    'carmine',
    'violet',
    'purple',
    'indigo',
    'grey',
]);
/**
 * Platform upload ceilings (official docs, read 2026-11-12). WeChat publishes
 * none, so its own error is the only limit there. QQ's are the ones
 * `@tencent-connect/qqbot-nodejs` enforces: 30 MB per image, 100 MB per
 * file or video.
 */
const PLATFORM_LIMITS = {
    feishu: { image: 10 * 1024 * 1024, file: 30 * 1024 * 1024 },
    telegram: { image: 10 * 1024 * 1024, file: 50 * 1024 * 1024 },
    wechat: undefined,
    qq: { image: 30 * 1024 * 1024, file: 100 * 1024 * 1024 },
};
const PLATFORM_LABEL = {
    feishu: 'Feishu',
    telegram: 'Telegram',
    wechat: 'WeChat',
    qq: 'QQ',
};
function failure(code, message, extra = {}) {
    return { ok: false, status: 'failed', code, message, ...extra };
}
function footerFlavorFor(platform) {
    if (platform === 'feishu')
        return 'feishu';
    if (platform === 'telegram')
        return 'telegram';
    return 'plain';
}
/**
 * The owner record can be keyed either by the binding's `clientName` or by the
 * imGateway inbound convention `${agent}:${platform}`; both have to be tried.
 */
async function resolveOwner(deps, clientName, agentName, platform) {
    const direct = await deps.getOwner(clientName);
    if (direct || platform === 'qq')
        return direct;
    return deps.getOwner(imGatewayInboundClientName(agentName, platform));
}
function isFeishuOpenId(value) {
    return value.startsWith('ou_');
}
async function safeBotName(sender) {
    if (!sender)
        return undefined;
    try {
        return await sender.botName();
    }
    catch {
        return undefined;
    }
}
/** The verified creator proof, or undefined when the platform recorded none. */
async function readVerifiedCreator(sender) {
    try {
        return await sender.verifiedCreator();
    }
    catch {
        // Identity storage failures cannot authorize a recipient.
        return undefined;
    }
}
async function safeGroupName(sender, groupId) {
    if (!sender)
        return undefined;
    try {
        return await sender.groupName(groupId);
    }
    catch {
        return undefined;
    }
}
/** Whether a coordinator route can reach its verified creator right now. */
/** A refused platform context, as a not-sendable answer for the list. */
function contextBlockedSendability(sender, receiveId) {
    const block = sender?.contextBlock?.(receiveId);
    return block ? { sendable: false, reason: block.reason, ownerId: receiveId } : undefined;
}
async function coordinatorSendability(platform, sender) {
    if (!sender)
        return { sendable: false, reason: NO_LIVE_CHANNEL };
    const creator = await readVerifiedCreator(sender);
    // QQ has no separate creator authorization to finish: losing the paired
    // account means the binding is gone, which reads the same as no channel.
    if (!creator) {
        return {
            sendable: false,
            reason: platform === 'qq' ? NO_LIVE_CHANNEL : COORDINATOR_CREATOR_UNKNOWN,
        };
    }
    const creatorBlock = contextBlockedSendability(sender, creator.receiveId);
    if (creatorBlock)
        return creatorBlock;
    if (platform === 'wechat' && !sender.hasPrivateContext(creator.receiveId)) {
        return { sendable: false, reason: WECHAT_NEEDS_CONTEXT, ownerId: creator.receiveId };
    }
    return { sendable: true, ownerId: creator.receiveId };
}
async function privateSendability(deps, view, sender) {
    if (view.state !== 'bound' || !view.binding) {
        return { sendable: false, reason: 'Not bound yet.' };
    }
    const platform = view.connection.channel;
    // A coordinator Agent's inbound gate only admits the verified Bot creator, so
    // that same proof decides who a private notification may reach. The owner
    // store is never consulted here: a coordinator DM writes no owner row.
    // QQ writes no owner row for any Agent — the paired account is fixed in the
    // binding — so it takes this path whatever Agent owns the connection.
    if (platform === 'qq' || isCoordinatorAgentName(view.connection.agentName)) {
        return coordinatorSendability(platform, sender);
    }
    return await ownerStoreSendability(deps, view, sender);
}
/** The ordinary-Agent half: the recorded owner decides who a private send reaches. */
async function ownerStoreSendability(deps, view, sender) {
    const platform = view.connection.channel;
    if (!view.binding)
        return { sendable: false, reason: 'Not bound yet.' };
    const owner = await resolveOwner(deps, view.binding.clientName, view.connection.agentName, platform);
    if (!owner?.ownerSenderId)
        return { sendable: false, reason: OWNER_NOT_MESSAGED };
    const ownerId = owner.ownerSenderId;
    if (platform === 'feishu' && !isFeishuOpenId(ownerId)) {
        return { sendable: false, reason: FEISHU_OWNER_NOT_OPEN_ID, ownerId };
    }
    const block = contextBlockedSendability(sender, ownerId);
    if (block)
        return block;
    if (!sender)
        return { sendable: false, reason: NO_LIVE_CHANNEL, ownerId };
    if (platform === 'wechat' && !sender.hasPrivateContext(ownerId)) {
        return { sendable: false, reason: WECHAT_NEEDS_CONTEXT, ownerId };
    }
    return { sendable: true, ownerId };
}
const matchesAgentRequest = (candidate, requested) => candidate === requested || candidate.toLowerCase() === requested.toLowerCase();
async function selectBotsForScope(deps, views, scope) {
    if (scope.scope === 'all')
        return [...views];
    if (scope.scope === 'current') {
        const agentName = scope.agentName?.trim();
        if (agentName)
            return views.filter((view) => view.connection.agentName === agentName);
        const sessionAgent = scope.sessionId
            ? (await deps.getSessionById(scope.sessionId))?.agentName?.trim()
            : undefined;
        // Fail closed: without an Agent we cannot tell whose bots these are.
        return sessionAgent ? views.filter((view) => view.connection.agentName === sessionAgent) : [];
    }
    const requested = scope.agent.trim();
    if (!requested)
        return [];
    // One display-name lookup per distinct Agent, shared across the views it owns.
    const displayNames = new Map();
    const selected = await Promise.all(views.map(async (view) => {
        const agentName = view.connection.agentName;
        if (matchesAgentRequest(agentName, requested))
            return view;
        if (!scope.resolveAgentDisplayName)
            return undefined;
        let pending = displayNames.get(agentName);
        if (!pending) {
            pending = scope.resolveAgentDisplayName(agentName);
            displayNames.set(agentName, pending);
        }
        const displayName = (await pending)?.trim();
        return displayName && matchesAgentRequest(displayName, requested) ? view : undefined;
    }));
    return selected.filter((view) => view !== undefined);
}
/**
 * One entry per bound connection in scope. Unbound and already-unbound drafts are
 * skipped: a proactive notification cannot go out through them, so offering them
 * only invites a send that fails. Every lookup here can be a platform round-trip
 * and none depends on another, so bots and a bot's groups resolve concurrently;
 * `Promise.all` keeps the caller's order.
 *
 * The scope defaults to every Agent so focused callers that only want the raw
 * projection stay simple; the host adapter always states one explicitly.
 */
/** The group-policy facts a bot view carries; WeChat has no group conversations here. */
function groupPolicyFacts(platform, allowed, clientName) {
    if (platform !== 'feishu' && platform !== 'telegram')
        return {};
    return {
        group_policy: groupPolicyOf(allowed),
        ...(clientName ? { access_control_key: buildAccessControlKey(platform, clientName) } : {}),
    };
}
function groupPolicyOf(allowed) {
    if (allowed === 'ALL')
        return 'all';
    return allowed.length === 0 ? 'disabled' : 'allowlist';
}
export async function listImNotifyBots(deps, scope = { scope: 'all' }) {
    const bound = (await deps.listConnectionViews()).filter((view) => view.state === 'bound' && Boolean(view.binding));
    const views = await selectBotsForScope(deps, bound, scope);
    return await Promise.all(views.map(async (view) => {
        const platform = view.connection.channel;
        const sender = view.binding ? deps.findSender(view.binding.clientName) : undefined;
        const [privateState, allowed, botName] = await Promise.all([
            privateSendability(deps, view, sender),
            view.binding
                ? deps.getAllowedGroups(platform, view.binding.clientName)
                : Promise.resolve([]),
            safeBotName(sender),
        ]);
        // `ALL` lists no groups: a proactive notification has no allow list to
        // check a target against, so there is nothing to offer.
        const groups = Array.isArray(allowed)
            ? await Promise.all(allowed.map(async (groupId) => {
                const name = await safeGroupName(sender, groupId);
                return { group_id: groupId, ...(name ? { name } : {}) };
            }))
            : [];
        // WeChat has no group conversations on this transport, so it carries neither field.
        const groupFacts = groupPolicyFacts(platform, allowed, view.binding?.clientName);
        return {
            bot_id: view.connection.connectionId,
            platform,
            content_type: notifyContentTypeForPlatform(platform),
            ...(botName ? { bot_name: botName } : {}),
            agent: view.connection.agentName,
            private: {
                sendable: privateState.sendable,
                ...(privateState.reason ? { reason: privateState.reason } : {}),
            },
            groups,
            ...groupFacts,
        };
    }));
}
function buildMediaRef(file) {
    const name = file.name?.trim() || basename(file.path);
    const mimeType = inferAssetMimeType({ path: file.path, name });
    const kind = deriveMediaKind({ name, path: file.path, ...(mimeType ? { mimeType } : {}) });
    return {
        path: file.path,
        kind,
        name,
        nameSource: file.name?.trim() ? 'explicit' : 'path',
        ...(mimeType ? { mimeType } : {}),
    };
}
async function fileSize(path) {
    try {
        const stats = await stat(path);
        return stats.isFile() ? stats.size : undefined;
    }
    catch {
        return undefined;
    }
}
/** 1. Pick the bot: the named connection, or the Agent's only bound one. */
function selectConnection(views, input) {
    if (input.bot) {
        const found = views.find((candidate) => candidate.connection.connectionId === input.bot);
        return found
            ? { view: found }
            : {
                failure: failure(IM_NOTIFY_ERROR_CODES.botNotFound, `No bot with id ${input.bot} is bound on this device.`),
            };
    }
    const bound = views.filter((candidate) => candidate.connection.agentName === input.agentName && candidate.state === 'bound');
    const [only] = bound;
    if (!only) {
        return {
            failure: failure(IM_NOTIFY_ERROR_CODES.botNone, 'The current Agent has no bound bot. Call listIMBots with agent: "all" to see bots bound to other Agents, or ask the user to bind one in settings.'),
        };
    }
    if (bound.length > 1) {
        return {
            failure: failure(IM_NOTIFY_ERROR_CODES.botAmbiguous, `The current Agent has ${bound.length} bound bots, so pass bot to choose one.`),
        };
    }
    return { view: only };
}
/** 2. The declared content type has to match the platform. */
function checkContent(platform, botId, content) {
    const expected = notifyContentTypeForPlatform(platform);
    if (content.type !== expected) {
        return failure(IM_NOTIFY_ERROR_CODES.contentTypeMismatch, `This bot is on ${PLATFORM_LABEL[platform]}, so content.type must be ${expected}.`, { bot_id: botId, platform });
    }
    if (content.type === 'feishu_card' &&
        content.color !== undefined &&
        !FEISHU_CARD_COLORS.has(content.color)) {
        return failure(IM_NOTIFY_ERROR_CODES.contentInvalid, 'content.color is not an allowed value.', {
            bot_id: botId,
            platform,
        });
    }
    return undefined;
}
/**
 * A coordinator route's private recipient is its verified Bot creator: the same
 * identity its inbound gate admits, and the only one it can prove.
 */
async function coordinatorPrivateRecipient(sender, extra) {
    const creator = await readVerifiedCreator(sender);
    if (!creator) {
        return {
            failure: failure(IM_NOTIFY_ERROR_CODES.ownerUnknown, 
            // Same wording as `coordinatorSendability`, so list and send agree.
            extra.platform === 'qq' ? NO_LIVE_CHANNEL : COORDINATOR_CREATOR_UNKNOWN, extra),
        };
    }
    return {
        recipient: {
            receiveId: creator.receiveId,
            receiveIdType: creator.receiveIdType,
            senderId: creator.receiveId,
            isPrivate: true,
            ...(creator.gateChatId ? { gateChatId: creator.gateChatId } : {}),
        },
    };
}
/** An ordinary Agent's private recipient is the owner recorded on its first DM. */
async function ownerStorePrivateRecipient(deps, view, binding, extra) {
    const platform = view.connection.channel;
    const owner = await resolveOwner(deps, binding.clientName, view.connection.agentName, platform);
    if (!owner?.ownerSenderId) {
        return { failure: failure(IM_NOTIFY_ERROR_CODES.ownerUnknown, OWNER_NOT_MESSAGED, extra) };
    }
    if (platform === 'feishu' && !isFeishuOpenId(owner.ownerSenderId)) {
        return {
            failure: failure(IM_NOTIFY_ERROR_CODES.ownerUnknown, FEISHU_OWNER_NOT_OPEN_ID, extra),
        };
    }
    return {
        recipient: {
            receiveId: owner.ownerSenderId,
            receiveIdType: platform === 'feishu' ? 'open_id' : 'chat_id',
            senderId: owner.ownerSenderId,
            isPrivate: true,
        },
    };
}
/** 3. Resolve who receives it: the verified creator or recorded owner, or an allowed group. */
async function resolveRecipient(input) {
    const { deps, view, binding, sender, requestedTarget } = input;
    const platform = view.connection.channel;
    const extra = {
        bot_id: view.connection.connectionId,
        platform,
        target: requestedTarget,
    };
    if (requestedTarget !== 'private') {
        if (platform === 'wechat' || platform === 'qq') {
            return {
                failure: failure(IM_NOTIFY_ERROR_CODES.groupNotAllowed, `${PLATFORM_LABEL[platform]} does not support group notifications.`, extra),
            };
        }
        const allowed = await deps.getAllowedGroups(platform, binding.clientName);
        const key = buildAccessControlKey(platform, binding.clientName);
        if (allowed === 'ALL') {
            return {
                failure: failure(IM_NOTIFY_ERROR_CODES.groupNotAllowed, `This bot's group_policy is "all", and a proactive notification only goes to an explicit group allowlist. Confirm with the user via ask_user before setting accessControl["${key}"].allowedGroups in <activeDataDir>/access-control.yaml to an explicit group id array written as quoted strings (for example "-5174547534"), reloaded automatically on save; never read bot credentials to bypass this gate.`, extra),
            };
        }
        if (!allowed.includes(requestedTarget)) {
            return {
                failure: failure(IM_NOTIFY_ERROR_CODES.groupNotAllowed, `This group is not in the bot's allow list (accessControl["${key}"].allowedGroups in <activeDataDir>/access-control.yaml; reloaded automatically on save). Confirm with the user via ask_user before adding the group id there as a quoted string (for example "-5174547534"), and never read bot credentials or probe local ports to bypass this gate.`, extra),
            };
        }
        return {
            recipient: {
                receiveId: requestedTarget,
                receiveIdType: 'chat_id',
                senderId: '',
                isPrivate: false,
            },
        };
    }
    // A coordinator Agent's inbound gate admits only the verified Bot creator, and
    // its DMs never write an owner row, so the owner store is not proof for it.
    // QQ writes no owner row for any Agent, so the paired account is the proof.
    return platform === 'qq' || isCoordinatorAgentName(view.connection.agentName)
        ? coordinatorPrivateRecipient(sender, extra)
        : ownerStorePrivateRecipient(deps, view, binding, extra);
}
/**
 * Feishu judges its creator gate on the chat id, not the open_id we send to, so
 * a verified creator carries its own gate chat; otherwise the sender answers.
 */
async function resolveGateChatId(sender, recipient) {
    if (recipient.gateChatId)
        return recipient.gateChatId;
    try {
        return (await sender.deliveryChatId()) ?? recipient.receiveId;
    }
    catch {
        return recipient.receiveId;
    }
}
function tooLargeOutcome(path, platform) {
    return {
        path,
        status: 'skipped',
        code: IM_NOTIFY_ERROR_CODES.fileTooLarge,
        message: `Over the ${PLATFORM_LABEL[platform]} file size limit.`,
    };
}
/**
 * Apply the platform ceilings. An image over the image ceiling but within the
 * file ceiling is downgraded to a file; anything over the file ceiling is
 * skipped.
 */
function applySizeLimits(ref, size, limits, platform) {
    if (!limits)
        return undefined;
    if (size > limits.file)
        return tooLargeOutcome(ref.path, platform);
    if (ref.kind === 'image' && size > limits.image)
        ref.kind = 'file';
    return undefined;
}
const CANCELLED_FILE_MESSAGE = 'This round was stopped, so this file was not sent.';
/** One file the platform refused, classified when it said something actionable. */
function failedFileOutcome(path, error, platform, signal) {
    const classified = signal?.aborted
        ? undefined
        : classifyNotifyFailure({ error, platform, sentChunks: 0 });
    return {
        path,
        status: 'failed',
        code: classified?.code ?? IM_NOTIFY_ERROR_CODES.sendFailed,
        message: classified?.message ?? (error instanceof Error ? error.message : String(error)),
    };
}
function cancelledOutcome(path) {
    return {
        path,
        status: 'skipped',
        code: IM_NOTIFY_ERROR_CODES.cancelled,
        message: CANCELLED_FILE_MESSAGE,
    };
}
/** 8. Each file on its own, each with its own outcome. */
async function sendFiles(target, files, signal) {
    const { sender, platform, recipient } = target;
    const limits = PLATFORM_LIMITS[platform];
    const outcomes = [];
    for (const file of files) {
        // A stopped round sends nothing more; what already went out keeps its result.
        if (signal?.aborted) {
            outcomes.push(cancelledOutcome(file.path));
            continue;
        }
        // An earlier file may have cost the chat its WeChat context; the rest must
        // not read, encrypt and upload only to be refused.
        const blocked = checkPlatformContext(target);
        if (blocked) {
            outcomes.push({
                path: file.path,
                status: 'skipped',
                code: blocked.code,
                message: blocked.message,
            });
            continue;
        }
        const size = await fileSize(file.path);
        if (size === undefined) {
            outcomes.push({
                path: file.path,
                status: 'skipped',
                code: IM_NOTIFY_ERROR_CODES.fileNotFound,
                message: 'The file does not exist or is not a regular file.',
            });
            continue;
        }
        const ref = buildMediaRef(file);
        const oversize = applySizeLimits(ref, size, limits, platform);
        if (oversize) {
            outcomes.push(oversize);
            continue;
        }
        try {
            await sender.sendNotifyMedia({
                receiveId: recipient.receiveId,
                receiveIdType: recipient.receiveIdType,
                ref,
            });
            outcomes.push({ path: file.path, status: 'sent' });
        }
        catch (error) {
            outcomes.push(failedFileOutcome(file.path, error, platform, signal));
        }
    }
    return outcomes;
}
function targetExtra(target) {
    return { bot_id: target.botId, platform: target.platform, target: target.requestedTarget };
}
function readRequestedTarget(target) {
    return target?.trim() || 'private';
}
function readLocale(deps) {
    return deps.locale?.() ?? resolveLocalRuntimeLocale();
}
/** The bound physical binding plus its live platform send edge. */
function resolveSendEdge(deps, view) {
    const binding = view.binding;
    if (view.state !== 'bound' || !binding) {
        return { failure: failure(IM_NOTIFY_ERROR_CODES.botNotBound, 'This bot is not bound yet.') };
    }
    const sender = deps.findSender(binding.clientName);
    if (!sender) {
        return {
            failure: failure(IM_NOTIFY_ERROR_CODES.sendFailed, NO_LIVE_CHANNEL, {
                bot_id: view.connection.connectionId,
                platform: view.connection.channel,
            }),
        };
    }
    return { binding, sender };
}
/** WeChat can only reply inside a context a recent user message established. */
function checkPlatformContext(target) {
    if (target.platform !== 'wechat')
        return undefined;
    // A token iLink refused is not the same as never having had one.
    const block = target.sender.contextBlock?.(target.recipient.receiveId);
    if (block)
        return failure(block.code, block.message, targetExtra(target));
    if (target.sender.hasPrivateContext(target.recipient.receiveId))
        return undefined;
    return failure(IM_NOTIFY_ERROR_CODES.wechatContextMissing, WECHAT_NEEDS_CONTEXT, targetExtra(target));
}
/**
 * 5. The delivery gate, asked about the bot route alone.
 *
 * A notification may go out from any conversation, Bunny's included, through any
 * bound bot, so the sending session is deliberately not passed: the gate then
 * judges only the bot route, and a non-coordinator route is admitted. What stays
 * is the creator proof on Bunny's own bot route (Feishu and WeChat verify it;
 * Telegram has none to verify), so nobody can notify as Bunny without it.
 * Product decision (2026-11-25): a Bunny conversation may use another Agent's bot.
 */
async function passesDeliveryGate(target) {
    const ctx = {
        platform: target.platform,
        chatType: target.recipient.isPrivate ? 'p2p' : 'group',
        chatId: await resolveGateChatId(target.sender, target.recipient),
        senderId: target.recipient.senderId,
        clientName: target.binding.clientName,
    };
    return target.deps.canDeliver(ctx);
}
/** 6. The host-appended source line. */
function buildFooter(target, session, input, locale) {
    const sourceAgentName = session?.agentName ?? input.agentName;
    return buildNotifySourceLine({
        ...(input.coordinator === undefined ? {} : { coordinator: input.coordinator }),
        ...(sourceAgentName ? { agentName: sourceAgentName } : {}),
        ...(session?.title !== undefined ? { sessionTitle: session.title } : {}),
        // No reply hint for a group, or when a reply already lands in this session.
        replyHint: target.recipient.isPrivate && target.binding.currentSessionId !== target.sessionId,
        flavor: footerFlavorFor(target.platform),
        locale,
    });
}
/** 7. Content first. Empty on success, otherwise why the body did not fully go out. */
async function sendContent(target, body, signal) {
    try {
        await target.sender.sendNotifyContent({
            receiveId: target.recipient.receiveId,
            receiveIdType: target.recipient.receiveIdType,
            content: normalizeContent(body.content),
            footer: body.footer,
            locale: body.locale,
        });
        return {};
    }
    catch (error) {
        // A round the user stopped is cancelled, never a platform timeout.
        const classify = (sentChunks) => signal?.aborted
            ? undefined
            : classifyNotifyFailure({ error, platform: target.platform, sentChunks });
        if (error instanceof ImNotifyPartialContentError) {
            const classified = classify(error.sentChunks);
            return {
                error: classified?.message ??
                    `Only ${error.sentChunks} message(s) of the body went out before the platform refused it: ${error.message}`,
                sentChunks: error.sentChunks,
                ...(classified ? { code: classified.code } : {}),
            };
        }
        const classified = classify(0);
        return {
            error: classified?.message ??
                `Sending the body failed: ${error instanceof Error ? error.message : String(error)}`,
            ...(classified ? { code: classified.code } : {}),
        };
    }
}
/**
 * The outcome for a body that did not fully go out, or `undefined` when it did.
 * The first messages may already be in front of the user, so the caller learns how
 * many landed instead of resending the whole body.
 */
function contentFailureOutcome(target, result) {
    if (!result.error)
        return undefined;
    const delivered = result.sentChunks ?? 0;
    return failure(result.code ?? IM_NOTIFY_ERROR_CODES.sendFailed, result.error, {
        ...targetExtra(target),
        content: delivered > 0 ? 'partial' : 'failed',
        ...(delivered > 0 ? { content_sent_messages: delivered } : {}),
    });
}
function aggregate(target, files) {
    const allSent = files.every((file) => file.status === 'sent');
    return {
        ok: allSent,
        status: allSent ? 'sent' : 'partial',
        ...targetExtra(target),
        content: 'sent',
        ...(files.length > 0 ? { files } : {}),
    };
}
export async function sendImNotification(deps, input) {
    const views = await deps.listConnectionViews();
    const selected = selectConnection(views, input);
    if ('failure' in selected)
        return selected.failure;
    const view = selected.view;
    const edge = resolveSendEdge(deps, view);
    if ('failure' in edge)
        return edge.failure;
    const platform = view.connection.channel;
    const botId = view.connection.connectionId;
    const contentFailure = checkContent(platform, botId, input.content);
    if (contentFailure)
        return contentFailure;
    const requestedTarget = readRequestedTarget(input.target);
    const resolved = await resolveRecipient({
        deps,
        view,
        binding: edge.binding,
        sender: edge.sender,
        requestedTarget,
    });
    if ('failure' in resolved)
        return resolved.failure;
    const target = {
        deps,
        sender: edge.sender,
        binding: edge.binding,
        recipient: resolved.recipient,
        platform,
        sessionId: input.sessionId,
        botId,
        requestedTarget,
    };
    const contextFailure = checkPlatformContext(target);
    if (contextFailure)
        return contextFailure;
    if (!(await passesDeliveryGate(target))) {
        return failure(IM_NOTIFY_ERROR_CODES.deliveryDenied, 'The delivery gate refused this recipient.', targetExtra(target));
    }
    const locale = readLocale(deps);
    const footer = buildFooter(target, await deps.getSessionById(input.sessionId), input, locale);
    // A round the user already stopped sends nothing at all, body included.
    if (input.signal?.aborted) {
        return failure(IM_NOTIFY_ERROR_CODES.cancelled, 'This round was stopped before anything was sent.', targetExtra(target));
    }
    // Content first; a content failure ends the call and no file is sent.
    const bodyFailure = contentFailureOutcome(target, await sendContent(target, { content: input.content, footer, locale }, input.signal));
    if (bodyFailure)
        return bodyFailure;
    return aggregate(target, await sendFiles(target, input.files, input.signal));
}
/** Platform-specific trimming the senders rely on. */
function normalizeContent(content) {
    if (content.type === 'feishu_card') {
        return {
            ...content,
            ...(content.markdown ? { markdown: sanitizeFeishuNotifyMarkdown(content.markdown) } : {}),
        };
    }
    return content;
}
/** @internal exported for the focused unit suite. */
export const __testing = {
    assembleTelegramNotify,
    assembleWeChatNotify,
    PLATFORM_LIMITS,
};
//# sourceMappingURL=owner-notify.js.map