import { miniAppPermissionId, miniAppPermissionVerdict, } from '@mavis/shared/miniapp-surface';
import { cancelledWhileWaiting, markPendingGrants, pendingGrantsOf, } from '../../grant/index.js';
import { normalizeGatewayError, permissionWireError, } from './host-connector-errors.js';
/**
 * The `connector:<provider>` grants as one session applies them. A denied provider is hidden
 * from `list` but its refs stay valid: calls with them are refused until it is allowed again.
 * A provider not chosen yet stays listed (discovery never waits); calling it needs an allow.
 */
export function createConnectorGrantView(grants, { pluginId, providers }) {
    let providersByRef = new Map();
    const stateOf = (provider) => grants?.judge(pluginId, miniAppPermissionId('connector', provider)) ?? 'allow';
    return {
        /** Records which provider each listed ref belongs to; returns the tools not denied. */
        visible(tools) {
            providersByRef = new Map(tools.map(({ toolRef, provider }) => [toolRef, provider]));
            return tools.filter(({ provider }) => stateOf(provider) !== 'deny');
        },
        /** The grant a call with this ref needs; absent for a ref never listed. */
        permission(toolRef) {
            const provider = providersByRef.get(toolRef);
            return provider === undefined ? undefined : miniAppPermissionId('connector', provider);
        },
        verdict(toolRef) {
            const provider = providersByRef.get(toolRef);
            return provider === undefined
                ? null
                : miniAppPermissionVerdict({
                    declared: providers.includes(provider),
                    state: stateOf(provider),
                });
        },
    };
}
/**
 * Judges the call's grant, waiting while the user has not chosen and can be asked; `undefined`
 * admits it. A wait the child itself cancelled reports the cancel; any other unanswered wait (no
 * open page, generation ended, account changed) is APPROVAL_REQUIRED. Neither was dispatched.
 */
export async function connectorGrantRefusal(input) {
    const { grants, grantWaits, toolRef, signal } = input;
    const permission = grants.permission(toolRef);
    const attempt = async () => {
        const verdict = grants.verdict(toolRef);
        if (verdict === 'APPROVAL_REQUIRED' && permission) {
            throw markPendingGrants(new Error('Connector grant not chosen yet'), [permission]);
        }
        return verdict;
    };
    let verdict;
    try {
        verdict = grantWaits
            ? await grantWaits.run({
                pluginId: input.identity.pluginId,
                processGeneration: input.identity.processGeneration,
                origin: 'process',
                signal,
                onWaiting: input.onWaiting,
            }, attempt)
            : await attempt();
    }
    catch (error) {
        // Only the refusal judged above is answered here. Any other failure (the grant store could
        // not be read) leaves as it did before, and fails the channel like any dispatch failure.
        if (pendingGrantsOf(error) === undefined)
            throw error;
        return cancelledWhileWaiting(error, signal, input.admissionGate() === 'open')
            ? normalizeGatewayError(signal.reason)
            : permissionWireError('APPROVAL_REQUIRED');
    }
    return verdict ? permissionWireError(verdict) : undefined;
}
//# sourceMappingURL=host-connector-grants.js.map