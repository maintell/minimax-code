import { toConversationCommittedMessage, } from '../../service/session-system/index.js';
import { createTaskChildUserResume, readTaskChildOwnerOccupancy, } from '../../service/team/index.js';
/**
 * The one place the user-resume service meets runtime composition. Everything
 * it needs already exists on the owners this layer receives, so nothing new is
 * exported from the services themselves. Both entries that can open a round
 * build their port here, so they make the same decision from the same facts.
 */
export function createRuntimeTaskChildResume(input) {
    const taskHost = () => {
        try {
            return input.taskHost();
        }
        catch {
            // The task host binds after services compose; until then nothing resumes.
            return undefined;
        }
    };
    return {
        prepare: async ({ childSessionId, requestedTurnId }) => {
            const host = taskHost();
            if (!host)
                return { kind: 'skip' };
            const resume = createTaskChildUserResume({
                host,
                listTurnMessages: async ({ sessionId, turnId }) => (await input.messages.listTurn(sessionId, turnId)).map(toConversationCommittedMessage),
                hasActiveTurn: async (sessionId) => (await input.inspection()?.activeTurn(sessionId)) !== undefined,
                readLatestTurnActivity: async (sessionId) => await input.inspection()?.latestTurnActivity?.(sessionId),
                isSessionDeleting: input.isSessionDeleting,
            });
            try {
                return await resume.prepare({
                    childSessionId,
                    ...(requestedTurnId ? { requestedTurnId } : {}),
                });
            }
            catch (error) {
                // Every entry asks for this decision before it does anything else, and
                // none of them read these facts before this feature existed. An
                // unreadable task list or Turn inspection therefore degrades to today's
                // behavior — an ordinary round — instead of failing the user's send.
                host.matrixLogger?.warn(
                // The decision runs before admission, so the entry's own Turn id is
                // the only one that can exist yet; `pre-admission` marks the rest.
                { sessionId: childSessionId, turnId: requestedTurnId ?? 'pre-admission' }, `task child resume decision failed; continuing without an appended round: ${error instanceof Error ? error.message : String(error)}`);
                return { kind: 'skip' };
            }
        },
        readConcurrencyOccupancy: async ({ childSessionId }) => {
            const host = taskHost();
            if (!host)
                return undefined;
            return await readTaskChildOwnerOccupancy(host, childSessionId);
        },
    };
}
//# sourceMappingURL=task-child-resume-composition.js.map