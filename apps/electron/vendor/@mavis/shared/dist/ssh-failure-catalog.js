/**
 * The single mapping from an SSH failure code to what the user can do about it.
 *
 * Rule: once SSH itself has connected (the failure happened on the remote MCode side), every
 * code must offer at least one action that can change the outcome, because install/update and
 * service restart only need SSH and a shell. Codes that fail before SSH connects point the user
 * at their network, credentials or connection settings instead.
 *
 * Both the connection settings UI and the coverage test read this table; add a row here
 * whenever Main starts emitting a new code.
 */
const entry = (cause, actions, afterSsh, options = {}) => ({ cause, actions, afterSsh, ...options });
export const SSH_FAILURE_CATALOG = {
    // Before or during SSH: the user's side.
    ssh_host_unreachable: entry('network', ['reconnect'], false),
    host_unreachable: entry('network', ['reconnect'], false),
    unreachable: entry('network', ['reconnect'], false),
    ssh_command_timeout: entry('network', ['reconnect'], false),
    command_timeout: entry('network', ['reconnect'], false),
    host_connection_timeout: entry('network', ['reconnect'], false),
    runtime_connection_lost: entry('network', ['reconnect'], false),
    ssh_command_failed: entry('network', ['reconnect', 'show_details'], false),
    ssh_not_found: entry('ssh_client', ['show_details'], false),
    ssh_algorithm_unsupported: entry('ssh_client', ['show_details', 'edit_connection'], false),
    ssh_connection_rejected: entry('connection_settings', ['edit_connection', 'reconnect'], false),
    ssh_auth_failed: entry('authentication', ['edit_connection'], false),
    auth_failed: entry('authentication', ['edit_connection'], false),
    credential_unavailable: entry('authentication', ['edit_connection'], false),
    credential_storage_unavailable: entry('authentication', ['show_details'], false),
    ssh_host_key_untrusted: entry('host_key', ['show_details', 'edit_connection'], false),
    host_key_untrusted: entry('host_key', ['show_details', 'edit_connection'], false),
    host_not_configured: entry('connection_settings', ['edit_connection'], false),
    connection_not_found: entry('connection_settings', ['edit_connection'], false),
    identity_file_not_found: entry('connection_settings', ['edit_connection'], false),
    invalid_input: entry('connection_settings', ['edit_connection'], false),
    // After SSH connected: always fixable over SSH.
    remote_mcode_not_found: entry('mcode_missing', ['install'], true),
    cli_missing: entry('mcode_missing', ['install'], true),
    remote_mcode_incompatible: entry('mcode_outdated', ['update'], true),
    cli_incompatible: entry('mcode_outdated', ['update'], true),
    cli_version_mismatch: entry('mcode_outdated', ['update'], true),
    protocol_mismatch: entry('mcode_outdated', ['update'], true),
    app_server_protocol_mismatch: entry('mcode_outdated', ['update'], true),
    remote_protocol_newer: entry('desktop_outdated', ['update_desktop'], true),
    remote_mcode_profile_mismatch: entry('mcode_profile', ['restart_service', 'update'], true),
    profile_mismatch: entry('mcode_profile', ['restart_service', 'update'], true),
    remote_mcode_start_failed: entry('mcode_start', ['update', 'restart_service', 'show_details'], true),
    cli_start_failed: entry('mcode_start', ['update', 'restart_service', 'show_details'], true),
    // The server package's launcher reports its Node runtime missing or unloadable. Reinstalling
    // the package onto its private runtime fixes it, so Main repairs it once, then offers update.
    remote_mcode_runtime_unusable: entry('mcode_runtime', ['update', 'show_details'], true, {
        autoRepairOnce: true,
    }),
    app_server_initialize_timeout: entry('mcode_start', ['restart_service', 'reconnect'], true),
    app_server_protocol_error: entry('mcode_start', ['restart_service', 'update'], true),
    existing_install_unsupported: entry('mcode_unmanaged_install', ['show_details'], true),
    installer_unavailable: entry('installer', ['install', 'show_details'], true),
    install_failed: entry('installer', ['install', 'show_details'], true),
    ssh_channel_invalid: entry('transport', ['restart_service', 'reconnect'], true),
    channel_invalid: entry('transport', ['restart_service', 'reconnect'], true),
    // Not a failure yet: the link stays up while the host is busy, so only offer a restart.
    // A busy host may be running tasks; waiting is the fix, and a real wedge fails on its own.
    host_slow: entry('mcode_slow', ['show_details'], true),
    ssh_cancelled: entry('cancelled', [], false),
    cancelled: entry('cancelled', [], false),
};
/** Compile-time check: a new setup code without a row above fails here, naming the code. */
const everySetupCodeIsCatalogued = true;
void everySetupCodeIsCatalogued;
/** Unknown codes after SSH connected still get a way forward. */
const UNKNOWN_AFTER_SSH = entry('mcode_start', ['restart_service', 'update', 'show_details'], true);
const UNKNOWN_BEFORE_SSH = entry('network', ['reconnect', 'show_details'], false);
/**
 * `sshVerified` comes from the failure details: SSH reached the host's shell. A code that is
 * usually a network failure (for example a timeout) then still gets the over-SSH repairs, so
 * a connectable host is never left without a way forward.
 */
export function sshFailureEntry(code, sshVerified) {
    const known = SSH_FAILURE_CATALOG[code];
    if (!known)
        return sshVerified ? UNKNOWN_AFTER_SSH : UNKNOWN_BEFORE_SSH;
    // Codes that already describe a remote-side failure carry their own complete actions.
    if (!sshVerified ||
        known.afterSsh ||
        known.cause === 'cancelled' ||
        known.actions.some((action) => SSH_ACTIONS_NEEDING_SSH.has(action)))
        return known;
    return {
        ...known,
        actions: [...known.actions, 'restart_service', 'update'],
        afterSsh: true,
    };
}
/** Whether Main may run one unattended server-package repair for this failure code. */
export function sshFailureAutoRepairsOnce(code) {
    return (SSH_FAILURE_CATALOG[code]?.autoRepairOnce === true);
}
/** Actions that require the remote side to be reachable over SSH. */
export const SSH_ACTIONS_NEEDING_SSH = new Set([
    'install',
    'update',
    'restart_service',
]);
//# sourceMappingURL=ssh-failure-catalog.js.map