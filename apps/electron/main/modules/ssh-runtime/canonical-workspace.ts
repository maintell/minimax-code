import { buildRemoteWorkspaceProbeCommand, parseWorkspaceProbeOutput } from "./workspace-probe";
/**
 * Records the physical path (`pwd -P`) of each SSH project's folder once its host is connected.
 *
 * A project registered through a symbolic link keeps the link as its folder, but the host files
 * some sessions under the physical path — a fork worktree is created next to the real
 * repository. The sidebar accepts both paths for the project. A project is asked once per
 * successful answer; a failed or unreachable host simply leaves it for the next connection, and
 * the sidebar then behaves as before.
 */
export class SshCanonicalWorkspaceResolver {
    constructor(deps) {
        this.deps = deps;
        this.running = new Map();
    }
    /** Resolve every unresolved project on `host`; one pass per host at a time. */
    resolveHost(host) {
        const current = this.running.get(host);
        if (current)
            return current;
        // Best effort: a failure only leaves the projects for the next connection.
        const pass = this.resolve(host)
            .catch(() => undefined)
            .finally(() => this.running.delete(host));
        this.running.set(host, pass);
        return pass;
    }
    async resolve(host) {
        const pending = this.deps.projects.unresolvedWorkspaces(host);
        if (pending.length === 0)
            return;
        const connection = this.deps.connectionOf(host);
        if (!connection)
            return;
        const revision = this.deps.identityRevision(host);
        let changed = false;
        for (const project of pending) {
            let canonical;
            try {
                const { stdout } = await this.deps.run(connection, buildRemoteWorkspaceProbeCommand(project.workspaceDir));
                const probe = parseWorkspaceProbeOutput(stdout);
                canonical = probe.status === 'ready' ? probe.workspaceDir : undefined;
            }
            catch {
                canonical = undefined;
            }
            // The answer must come from the machine the project lives on.
            if (this.deps.identityRevision(host) !== revision)
                return;
            if (!canonical)
                continue;
            if (this.deps.projects.setCanonicalWorkspaceDir(project.id, project.workspaceDir, canonical))
                changed = true;
        }
        if (changed)
            this.deps.onChanged();
    }
}

