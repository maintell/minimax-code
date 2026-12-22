import { isRemoteAssignment, } from '../../session-system/index.js';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from '../../peer-runtime/index.js';
import { followUpOrigin } from '../state/origin-routing.js';
import { taskAttachmentPaths, turnUserAttachmentPaths } from '../../../infra/conversation/dispatch-attachments.js';
import { executionLocationLabel } from '../orchestration/execution-location.js';
import { remoteProjectApprovalKey } from './remote-path.js';
export async function remoteApprovalKeyForSession({ tasks, remote }, sessionId) {
    const existing = await tasks.get(sessionId);
    if (!isRemoteAssignment(existing) || !remote)
        return undefined;
    const view = remote.facts.readCachedView(sessionId, existing);
    return remoteProjectApprovalKey(existing.executorRuntimeId, view?.workspaceDir || '/');
}
export function requireRemoteCoordinator(remote) {
    if (!remote) {
        throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNSUPPORTED_HOST, 'SSH assignments are only available inside the Electron Desktop host.');
    }
    return remote;
}
export async function requireRemoteSessionView(remote, sessionId, assignment) {
    const view = await remote?.facts.getSessionView(sessionId, assignment);
    if (!view || view.archived)
        throw new Error(`Session is missing or archived: ${sessionId}`);
    return view;
}
export async function finishRemoteTakeover(remote, original, reserved, closeLedger) {
    try {
        await remote.closeRemoteBeforeLedger(original.sessionId, original.assignment, 'taken_over');
        await closeLedger();
    }
    catch (error) {
        await reserved.fail();
        throw error;
    }
}
export function buildFollowUpAssignment(base, current, originChannel) {
    if (!current)
        return { ...base, ...followUpOrigin(originChannel, undefined) };
    return {
        ...base,
        ...carriedTaskFields(current),
        ...followUpOrigin(originChannel, current),
        ...carriedRemoteFields(current),
    };
}
function carriedTaskFields(current) {
    return {
        ...(current.goal ? { goal: current.goal } : {}),
        ...(current.doneWhen ? { doneWhen: current.doneWhen } : {}),
        ...(current.userWords ? { userWords: current.userWords } : {}),
        ...(current.reviewOf ? { reviewOf: { ...current.reviewOf } } : {}),
        ...(current.completion ? { completion: current.completion } : {}),
        ...(current.requestId
            ? {
                requestId: current.requestId,
                requestAssignerSessionId: current.requestAssignerSessionId,
            }
            : {}),
    };
}
function carriedRemoteFields(current) {
    return {
        ...(current.executorRuntimeId ? { executorRuntimeId: current.executorRuntimeId } : {}),
        ...(current.executorId ? { executorId: current.executorId } : {}),
        ...(current.dispatchState ? { dispatchState: current.dispatchState } : {}),
        ...(current.executorViewJson !== undefined
            ? { executorViewJson: current.executorViewJson }
            : {}),
    };
}
function extractRemoteAttachmentRef(att) {
    if (!att || typeof att !== 'object')
        return undefined;
    const remoteRt = Reflect.get(att, 'remote_runtime_id') ?? Reflect.get(att, 'remoteRuntimeId');
    const rawPath = Reflect.get(att, 'file_path') ??
        Reflect.get(att, 'filePath') ??
        Reflect.get(att, 'desktop_path');
    if (typeof rawPath !== 'string' || !rawPath.trim())
        return undefined;
    const raw = rawPath.trim();
    const formatted = typeof remoteRt === 'string' && remoteRt.startsWith('ssh-project:')
        ? `${remoteRt}:${raw}`
        : raw;
    return { formatted, raw };
}
function extractUserTurnAttachments(msg) {
    if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'role') !== 'user')
        return [];
    const atts = Reflect.get(msg, 'attachments');
    if (!Array.isArray(atts))
        return [];
    return atts.flatMap((att) => {
        const parsed = extractRemoteAttachmentRef(att);
        return parsed ? [parsed] : [];
    });
}
export async function remoteDispatchAttachments(facts, { attachments, callerSessionId, callerTurnId }) {
    if (attachments !== undefined) {
        return {
            attachments: attachments.map((path) => path.trim()).filter(Boolean),
            userAttached: await turnUserAttachmentPaths(callerTurnId, (turnId) => facts.messages(callerSessionId, turnId)),
        };
    }
    const inherited = await collectRemoteTurnAttachmentPaths(facts, callerSessionId, callerTurnId);
    return { attachments: inherited, userAttached: new Set(inherited) };
}
async function collectRemoteTurnAttachmentPaths(facts, callerSessionId, callerTurnId) {
    const localFiles = await taskAttachmentPaths(undefined, callerTurnId, (turnId) => facts.messages(callerSessionId, turnId));
    if (!callerTurnId)
        return [...localFiles];
    const seen = new Set(localFiles);
    const combined = [...localFiles];
    try {
        const messages = await facts.messages(callerSessionId, callerTurnId);
        for (const ref of messages.flatMap(extractUserTurnAttachments)) {
            if (!seen.has(ref.formatted) && !seen.has(ref.raw)) {
                seen.add(ref.formatted);
                combined.push(ref.formatted);
            }
        }
    }
    catch {
        // Best-effort turn attachment extraction.
    }
    return combined;
}
function resolveRemoteConnectionState(identityChanged, runtime) {
    if (identityChanged)
        return 'identity_changed';
    if (!runtime)
        return undefined;
    if (!runtime.connected)
        return runtime.state ?? 'disconnected';
    return runtime.features.includes('assignment.executor.v1') ? 'connected' : 'outdated';
}
function optionalRemoteGitFields(meta) {
    return {
        ...(meta?.gitBranch ? { gitBranch: meta.gitBranch } : {}),
        ...(meta?.gitAheadCount !== undefined ? { gitAheadCount: meta.gitAheadCount } : {}),
        ...(meta?.gitDirtyCount !== undefined ? { gitDirtyCount: meta.gitDirtyCount } : {}),
    };
}
export function computeRemoteStatusFields(remote, session, assignment) {
    if (!isRemoteAssignment(assignment) || !assignment?.executorRuntimeId) {
        return { projectName: executionLocationLabel(session) };
    }
    const meta = remote?.facts.readCachedView(session.sessionId, assignment);
    const runtime = remote?.facts.getRuntimeMeta(assignment.executorRuntimeId);
    const host = meta?.host ?? runtime?.hostDisplayName ?? runtime?.host;
    const connectionState = resolveRemoteConnectionState(meta?.identityChanged, runtime);
    return {
        projectName: meta?.projectName ?? executionLocationLabel(session),
        executorRuntimeId: assignment.executorRuntimeId,
        ...(host ? { host } : {}),
        ...(connectionState ? { connectionState } : {}),
        ...optionalRemoteGitFields(meta),
    };
}
//# sourceMappingURL=remote-assignment-helpers.js.map