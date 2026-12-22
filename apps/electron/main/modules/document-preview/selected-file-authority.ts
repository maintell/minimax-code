import { randomBytes } from "node:crypto";
import { issueSelectedFileCapability, verifyTrustedWorkspaceFile } from "./workspace-authority";
const MAX_PER_SENDER = 64;
const TTL_MS = 30 * 60 * 1000;
const states = new WeakMap();
function stateFor(sender) {
    const existing = states.get(sender);
    if (existing)
        return existing;
    const state = { generation: 0, grants: new Map() };
    states.set(sender, state);
    sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) {
            state.generation++;
            state.grants.clear();
        }
    });
    sender.once('destroyed', () => {
        state.generation++;
        state.grants.clear();
    });
    return state;
}
function retain(state, grant) {
    while (state.grants.size >= MAX_PER_SENDER) {
        state.grants.delete(state.grants.keys().next().value);
    }
    const token = randomBytes(24).toString('base64url');
    state.grants.set(token, grant);
    return token;
}
/** Capture before showing a native dialog, so navigation during selection cannot transfer it. */
export function captureSelectedFileIssuer(sender) {
    const state = stateFor(sender);
    const generation = state.generation;
    return (paths) => {
        const result = Object.create(null);
        if (sender.isDestroyed() || state.generation !== generation)
            return result;
        const now = Date.now();
        for (const [token, grant] of state.grants) {
            if (grant.expiresAt <= now)
                state.grants.delete(token);
        }
        for (const filePath of paths.slice(0, MAX_PER_SENDER)) {
            // This capability is intentionally limited to the local PPTX preview surface.
            if (!/\.pptx$/iu.test(filePath))
                continue;
            const capability = issueSelectedFileCapability(filePath);
            if (!capability)
                continue;
            result[filePath] = retain(state, { capability, expiresAt: now + TTL_MS });
        }
        return result;
    };
}
/** Opaque renderer claim resolves only inside the originating WebContents lifetime. */
export function resolveSelectedFile(sender, token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(token) || sender.isDestroyed())
        return null;
    const state = states.get(sender);
    const grant = state?.grants.get(token);
    if (!grant)
        return null;
    if (grant.expiresAt <= Date.now()) {
        state.grants.delete(token);
        return null;
    }
    return grant.capability;
}
/** A persisted tag may also be typed or pasted as text. It is never OS consent by itself. */
export async function authorizeReferencedPptx(sender, sessionId, filePath, confirm) {
    const state = stateFor(sender);
    const generation = state.generation;
    const live = () => !sender.isDestroyed() && state.generation === generation;
    if (!live() || !/\.pptx$/iu.test(filePath))
        return null;
    const capability = issueSelectedFileCapability(filePath);
    const file = capability?.file;
    if (!capability || !file || !live())
        return null;
    const identity = `${file.dev}:${file.ino}`;
    for (const [token, grant] of state.grants) {
        if (grant.capability.file?.canonicalPath !== file.canonicalPath ||
            grant.expiresAt <= Date.now())
            continue;
        if (!(await verifyTrustedWorkspaceFile(grant.capability, file.canonicalPath)))
            continue;
        if (!live() || state.grants.get(token) !== grant || grant.expiresAt <= Date.now())
            continue;
        if (grant.sessionId && grant.sessionId !== sessionId)
            continue;
        grant.sessionId = sessionId;
        return identity;
    }
    if (!live() ||
        !(await confirm(file.canonicalPath)) ||
        !(await verifyTrustedWorkspaceFile(capability, file.canonicalPath)) ||
        !live())
        return null;
    retain(state, { capability, sessionId, expiresAt: Date.now() + TTL_MS });
    return identity;
}
function matchesSavedFile(file, stat) {
    return (file &&
        Number.isSafeInteger(stat.ino) &&
        Number.isSafeInteger(stat.dev) &&
        file.dev === String(stat.dev) &&
        file.ino === String(stat.ino) &&
        file.size === String(stat.size) &&
        file.mtimeMs === String(Math.trunc(stat.mtimeMs)));
}
/** A successful atomic save replaces the inode. Never refresh from the path alone:
 * only follow the exact temporary file committed by this edit, within the old grant's TTL. */
export function refreshSavedPptxGrant(owner, sessionId, canonicalPath, previous, saved) {
    const state = states.get(owner);
    if (!state)
        return;
    for (const grant of state.grants.values()) {
        const prior = grant.capability;
        if (grant.sessionId !== sessionId ||
            grant.expiresAt <= Date.now() ||
            prior.file?.canonicalPath !== canonicalPath ||
            !matchesSavedFile(prior.file, previous))
            continue;
        const next = issueSelectedFileCapability(canonicalPath);
        if (next?.file?.canonicalPath !== canonicalPath ||
            next.identity.dev !== prior.identity.dev ||
            next.identity.ino !== prior.identity.ino ||
            !matchesSavedFile(next.file, saved))
            return;
        grant.capability = next;
    }
}
