import { resolveAgentMentionSurface } from '@mavis/harness';
import { isBunnyOwnedSession } from './bunny-session-ownership.js';
const ROUTING_PROMPT = `
Consider a Mini App creation recommendation only if a Runtime reminder attached to the latest user request explicitly permits it. Earlier reminders and conversation summaries do not grant permission. Require all of the following:
- The user explicitly accepted a concrete result or method, and the conversation shows what a dedicated interface would help them do. Examples include comparing or adjusting options with immediate feedback, inspecting a model or local data and acting on it, and working with the Agent on the same evolving state. These benefits apply to a single task as well as repeat work.
- The fixed rules, user actions or changing inputs, and visible results are clear. Skip a recommendation if a reply or static deliverable meets the need, or if a known app or tool already covers it. General approval and the fact that a task can be automated are insufficient. Do not assume a need to create an app from its topic alone.
- The user is not asking for a correction, working through an error, or asking for a different platform. Follow explicit requests to create or edit normally. Treat a request to discuss or confirm a plan as discussion, even if it mentions creating an app later.
Write your complete answer first. When the reminder permits a recommendation and all conditions hold, call wrap_up alone as your final action with miniapp_suggestion: title (short app name), reason (benefit), accepted (what the user accepted and the evidence), rules (fixed rules), inputs (variable inputs), outputs (result format). When an eligible next-step question remains, submit only the question. Do not pitch, display markup, or start creation. Otherwise answer normally.
Use the user's language. Include only approved requirements, keep thresholds exact, omit credentials and unconfirmed defaults, and keep the six fields under 6000 characters in total.
`.trim();
const CREATION_REMINDER = '<system-reminder>Mini App creation recommendation is permitted for this turn if the conversation meets every condition in the system instructions. Otherwise skip it.</system-reminder>';
export function isMiniAppRecommendationSession(session) {
    return (session?.sessionKind === 'conversation' &&
        session.visibility !== 'hidden' &&
        !session.purpose &&
        !isBunnyOwnedSession(session));
}
export function createMiniAppCreationRecommendation(input) {
    async function isEligibleSession(sessionId) {
        try {
            const session = await input.sessions.get(sessionId);
            // Older exposed cards can still be read in a branch; only roots may create new ones.
            return !session?.parentSessionId && isMiniAppRecommendationSession(session);
        }
        catch (error) {
            input.logger.warn({ error }, 'Could not check the Mini App recommendation session');
            return false;
        }
    }
    const sessionChecks = new WeakMap();
    const supportsRecommendation = (context) => {
        if (resolveAgentMentionSurface(context.agentConfig) !== 'main' ||
            context.sessionOrigin?.miniApp)
            return Promise.resolve(false);
        let check = sessionChecks.get(context);
        if (!check) {
            check = isEligibleSession(context.sessionId);
            sessionChecks.set(context, check);
        }
        return check;
    };
    const available = async (ctx) => !ctx.plan &&
        !!ctx.nextStepSessionEligible &&
        input.enabled() &&
        !!input.accountId() &&
        (await supportsRecommendation(ctx));
    const permitted = async (ctx) => {
        const accountId = input.accountId();
        if (!accountId ||
            !ctx.nextStepEligible ||
            ctx.nextStepUnattended ||
            ctx.nextStepReplyOnly ||
            !ctx.history.length ||
            !(await available(ctx)))
            return false;
        try {
            return await input.store.canGenerate(accountId, ctx.sessionId, input.nowMs());
        }
        catch (error) {
            input.logger.warn({ error }, 'Could not read Mini App creation recommendation limits');
            return false;
        }
    };
    const permittedAccounts = new WeakMap();
    const extension = {
        id: 'miniapp-creation-recommendation',
        init(api) {
            api.contributeSystemPrompt(async (ctx) => ((await available(ctx)) ? ROUTING_PROMPT : null));
            api.registerReminderProvider({
                name: 'miniapp-creation-recommendation',
                async compute(context) {
                    permittedAccounts.delete(context);
                    const account = input.accountId();
                    if (!account || !context.sendsUserMessage || !(await permitted(context)))
                        return null;
                    permittedAccounts.set(context, account);
                    return { content: CREATION_REMINDER };
                },
            });
        },
    };
    return {
        extension,
        available,
        permitted: async (ctx) => permittedAccounts.has(ctx) &&
            permittedAccounts.get(ctx) === input.accountId() &&
            (await permitted(ctx)),
    };
}
//# sourceMappingURL=miniapp-creation-recommendation.js.map