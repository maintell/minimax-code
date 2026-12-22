import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { replaceFileAtomically } from '../../../infra/file/jsonl.js';
import { git } from '../../workspace/index.js';
import { SPACE_ARTIFACTS_DIR } from '../../session-system/index.js';
import { ASSIGNMENT_ERROR, executionLocationText, worktreeSubPathMissing, } from '../../coordinator-text/index.js';
import { assignmentEntryName, assignmentLink } from '../task-input.js';
/**
 * The registered Project a Session belongs to, as a directory: the Project its creator named
 * (`projectWorkspaceDir`, written when the task runs in a directory inside it), else the
 * repository a worktree was made from, else the execution directory itself. A task running in
 * a directory inside a Project is shown, and scoped, as that Project and never as the
 * directory's own name.
 */
export function projectDirectoryOf(session) {
    return session.projectWorkspaceDir ?? session.runLocation?.parentRepoDir ?? session.workspaceDir;
}
export function executionLocationLabel(session) {
    if (session.isDefaultWorkspace)
        return executionLocationText({ worktree: false });
    return executionLocationText({
        project: path.basename(projectDirectoryOf(session)),
        worktree: session.runLocation?.mode.includes('worktree') === true,
    });
}
/** The record service's default name, chosen here so a failed create knows where it went. */
function newAssignmentWorktreeBranch(nowMs) {
    const date = new Date(nowMs);
    const pad = (value) => String(value).padStart(2, '0');
    const stamp = `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
    return `feat/auto-${stamp}-${randomBytes(4).toString('hex')}`;
}
/**
 * Creates `dir` and returns the directories that did not exist before, outermost first.
 * @internal Exported only for focused tests.
 */
export async function claimDirectory(dir) {
    const first = await mkdir(dir, { recursive: true });
    if (first === undefined)
        return [];
    const created = [];
    for (let current = path.resolve(dir);; current = path.dirname(current)) {
        created.unshift(current);
        if (current === path.resolve(first) || current === path.dirname(current))
            break;
    }
    return created;
}
/**
 * Atomically writes a new file the call owns, e.g. a project task's `.link.json` pointer, and
 * returns what it created. A file already at `file` is left alone and not claimed. A failed
 * write gives back the (still empty) directories it created before throwing.
 * @internal Exported only for focused tests.
 */
export async function claimFile(file, contents) {
    const createdDirs = await claimDirectory(path.dirname(file));
    if (await exists(file))
        return { createdDirs };
    try {
        await replaceFileAtomically(file, contents);
    }
    catch (error) {
        await removeCreatedDirectories(createdDirs, { warn: () => undefined });
        throw error;
    }
    return { createdDirs, createdFiles: [file] };
}
/**
 * Both claims together: a failed create gives back what either put on disk.
 * @internal Exported only for focused tests.
 */
export function mergeClaims(left, right) {
    return {
        ...left,
        createdDirs: [...left.createdDirs, ...right.createdDirs],
        createdFiles: [...(left.createdFiles ?? []), ...(right.createdFiles ?? [])],
    };
}
/**
 * Records the worktree the record service will create under `repoDir`, mirroring
 * its layout (`<realpath(repo)>/.worktrees/<branch with / as ->`). An already
 * present target or branch means the create will fail on its own and is not ours.
 * @internal Exported only for focused tests.
 */
export async function claimWorktree(repoDir, branch) {
    const repo = await realpath(repoDir);
    const parent = path.join(repo, '.worktrees');
    const dir = path.join(parent, branch.replaceAll('/', '-'));
    if (await exists(dir))
        return { createdDirs: [] };
    const branchExists = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo)).code === 0;
    return {
        createdDirs: (await exists(parent)) ? [] : [parent],
        worktree: { repoDir: repo, dir, branch, ownsBranch: !branchExists },
    };
}
/**
 * Best-effort undo of a failed create. Never forces: `git worktree remove`
 * without `--force` refuses a worktree holding changes or untracked files, and
 * a directory is removed only when empty. Failures are logged, not thrown, so
 * the original create error reaches the caller.
 */
export async function releaseExecutionLocation(claim, logger) {
    const keptWorktree = claim.worktree ? await releaseWorktree(claim.worktree, logger) : false;
    const keptDir = keptWorktree ? claim.worktree?.dir : undefined;
    for (const file of claim.createdFiles ?? [])
        await removeCreatedFile(file, logger);
    await removeCreatedDirectories(claim.createdDirs.filter((dir) => !keptDir?.startsWith(`${dir}${path.sep}`)), logger);
}
/**
 * Removes the directories one call created, as listed by {@link claimDirectory}
 * (outermost first), innermost first. Only an empty directory is removed: one
 * that now holds anything is kept and logged. Never throws.
 * @internal Exported only for focused tests.
 */
export async function removeCreatedDirectories(createdDirs, logger) {
    for (const dir of [...createdDirs].reverse())
        await removeEmptyDirectory(dir, logger);
}
/** Returns whether the worktree directory had to be kept. */
async function releaseWorktree(worktree, logger) {
    let kept = false;
    if (await exists(worktree.dir)) {
        const removed = await git(['worktree', 'remove', worktree.dir], worktree.repoDir);
        if (removed.code !== 0) {
            // Not a registered worktree (e.g. `worktree add` failed half way): only an empty one goes.
            kept = !(await removeEmptyDirectory(worktree.dir, logger, removed.stderr.trim()));
        }
    }
    if (kept || !worktree.ownsBranch)
        return kept;
    const deleted = await git(['branch', '-D', worktree.branch], worktree.repoDir);
    const missing = /not found/i.test(deleted.stderr);
    if (deleted.code !== 0 && !missing)
        logger.warn({ event: 'assignment_rollback_branch_kept', branch: worktree.branch, error: deleted.stderr }, 'Could not delete the branch created for a failed assignment');
    return kept;
}
async function removeEmptyDirectory(dir, logger, reason) {
    try {
        if ((await readdir(dir)).length > 0) {
            logger.warn({ event: 'assignment_rollback_dir_kept', dir, ...(reason ? { reason } : {}) }, 'Kept a directory created for a failed assignment because it is not empty');
            return false;
        }
        await rmdir(dir);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return true;
        logger.warn({ event: 'assignment_rollback_dir_kept', dir, error: String(error) }, 'Could not remove a directory created for a failed assignment');
        return false;
    }
}
async function removeCreatedFile(file, logger) {
    try {
        await unlink(file);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return;
        logger.warn({ event: 'assignment_rollback_file_kept', file, error: String(error) }, 'Could not remove a file created for a failed assignment');
    }
}
async function exists(target) {
    try {
        await stat(target);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Candidates so broad that containing a directory says nothing about the user's
 * intent: the filesystem root and the home directory match only themselves.
 * @internal Exported only for focused tests.
 */
export function broadRoots() {
    return [path.parse(process.cwd()).root, os.homedir()];
}
/**
 * The candidate that is `target` or contains it, the deepest when several do.
 * `target` must be an existing directory. Both sides are compared after `..`
 * and symlinks are resolved, so a path that only looks inside a project but
 * resolves elsewhere does not match. A directory inside a project runs at its
 * resolved path, so a symlink cannot be retargeted after this check.
 */
export async function containingProject(candidates, target, exactOnly = broadRoots()) {
    const real = await existingDirectory(path.resolve(target));
    if (!real)
        return undefined;
    const key = normalizeCase(real);
    const broad = new Set(await Promise.all(exactOnly.map(canonicalDirectory)));
    const resolved = await Promise.all(candidates.map(canonicalDirectory));
    let best;
    resolved.forEach((root, index) => {
        const match = containment(root, key);
        if (!match || (!match.exact && broad.has(root)))
            return;
        if (!best || match.depth > best.depth)
            best = { index, ...match };
    });
    const projectDir = best ? candidates[best.index] : undefined;
    if (!best || !projectDir)
        return undefined;
    // An exact candidate keeps its registered spelling.
    return {
        projectDir,
        projectName: path.basename(projectDir),
        directory: best.exact ? projectDir : real,
    };
}
/**
 * The Runtime's own working directory as the Project a task that names none runs in,
 * so a coordinator started in a repository dispatches into that repository instead of
 * an empty space directory. `undefined` leaves the task in its space's `artifacts/`:
 *
 * - no working directory, or one that is not an existing directory;
 * - a directory inside `internal`, which the Runtime owns rather than works in — a host
 *   that passes no working directory resolves `<dataDir>/workspace` and lands here;
 * - a root too broad to say anything about intent (the filesystem root, the home
 *   directory), the same exclusion `containingProject` applies.
 *
 * Both sides are compared after symlinks are resolved, so a link that only looks
 * outside `internal` does not slip through. The resolved path is what the task runs
 * in, so the directory cannot be retargeted after this check.
 */
export async function defaultProjectOf(directory, internal) {
    if (!directory?.trim())
        return undefined;
    const real = await existingDirectory(directory);
    if (!real)
        return undefined;
    const key = normalizeCase(real);
    const broad = await Promise.all(broadRoots().map(canonicalDirectory));
    if (broad.includes(key))
        return undefined;
    const owned = await Promise.all((internal ?? []).map(canonicalDirectory));
    if (owned.some((root) => containment(root, key) !== undefined))
        return undefined;
    return { projectDir: real, projectName: path.basename(real), directory: real };
}
/**
 * The repository a directory belongs to, as a worktree is made at its root:
 * `root` is the top level, `subPath` the directory relative to it ('' at the root).
 */
async function repositoryOf(directory) {
    const result = await git(['rev-parse', '--show-toplevel', '--show-prefix'], directory);
    if (result.code !== 0)
        return undefined;
    const [root = '', prefix = ''] = result.stdout.split(/\r?\n/);
    if (!root.trim())
        return undefined;
    return { root: root.trim(), subPath: prefix.trim().replace(/[\\/]+$/, '') };
}
/**
 * Where a project task starts. A worktree is always made at the repository
 * root, even for a directory inside it; `subPath` is then where the task runs
 * inside the new worktree. Outside git, or without a worktree, it runs in place.
 * `claim` records the worktree and branch the create will make, computed from
 * the same repository root the record service gets as `workspaceDir`, so a
 * failed create removes exactly them and never a sub directory.
 * @internal Exported only for focused tests.
 */
export async function projectStart(directory, worktree, nowMs) {
    const repository = worktree ? await repositoryOf(directory) : undefined;
    if (!repository) {
        if (worktree)
            throw new Error('A worktree requires a Git project');
        return { workspaceDir: directory, claim: { createdDirs: [] } };
    }
    // At the root keep the given spelling; inside, the worktree goes at the repository root.
    const workspaceDir = repository.subPath ? repository.root : directory;
    // Name the branch here so a failed create knows which worktree and branch it made.
    const newWorktreeBranch = newAssignmentWorktreeBranch(nowMs);
    return {
        workspaceDir,
        runLocation: { mode: 'new-worktree', newWorktreeBranch },
        ...(repository.subPath ? { subPath: repository.subPath } : {}),
        claim: await claimWorktree(workspaceDir, newWorktreeBranch),
    };
}
export async function isDirectory(directory) {
    return (await existingDirectory(directory)) !== undefined;
}
async function existingDirectory(directory) {
    try {
        const real = await realpath(directory);
        return (await stat(real)).isDirectory() ? real : undefined;
    }
    catch {
        return undefined;
    }
}
async function canonicalDirectory(directory) {
    try {
        return normalizeCase(await realpath(directory));
    }
    catch {
        return normalizeCase(path.resolve(directory));
    }
}
/** Whether `target` is `root` or below it, and how deep `root` is. */
function containment(root, target) {
    const relative = path.relative(root, target);
    const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    if (outside)
        return undefined;
    return { depth: root.split(path.sep).filter(Boolean).length, exact: relative === '' };
}
export function normalizeProjectDir(directory) {
    return normalizeCase(path.resolve(directory));
}
/**
 * Priority among case-variant rows sharing one folded Windows comparison key:
 * visible active projects with conversations (2) beat visible empty ones (1),
 * which beat hidden/removed ones (0). Within the same tier, `listPage` order wins.
 */
export function workspaceProjectRank(project) {
    if (project.hidden)
        return 0;
    if (project.sessionCount === 0)
        return 1;
    return 2;
}
/**
 * The approval scope of a recorded project root. A task Session records its root as
 * registered, capitals included, while its create was approved under the folded key, so a
 * root that is a candidate is asked about by that key again; any other root, including one
 * a Session recorded before as the key itself, is kept as it is.
 */
export function approvalKeyOf(projectRoot, candidates) {
    const key = normalizeProjectDir(projectRoot);
    return key !== projectRoot && candidates.includes(key) ? key : projectRoot;
}
/**
 * Candidates keyed for comparison: registered workspace projects ranked by visibility and
 * activity, then the absolute directories linked to spaces. A registered project's spelling
 * wins over a linked one for the same folder; a match at a project root runs as registered
 * (`registeredTarget`).
 */
function registeredProjectDirs(registered, linked) {
    const dirs = new Map();
    for (const row of registered) {
        const { workspaceDir } = row;
        if (!workspaceDir)
            continue;
        const key = normalizeProjectDir(workspaceDir);
        const rank = workspaceProjectRank(row);
        const resolved = path.resolve(workspaceDir);
        const current = dirs.get(key);
        if (!current || rank > current.rank) {
            dirs.set(key, {
                workspaceDir,
                rank,
                exactDirs: new Map([[resolved, workspaceDir]]),
            });
        }
        else if (rank === current.rank && !current.exactDirs.has(resolved)) {
            current.exactDirs.set(resolved, workspaceDir);
        }
    }
    for (const workspaceDir of linked.filter((dir) => path.isAbsolute(dir))) {
        const key = normalizeProjectDir(workspaceDir);
        if (!dirs.has(key)) {
            dirs.set(key, {
                workspaceDir,
                rank: -1,
                exactDirs: new Map([[path.resolve(workspaceDir), workspaceDir]]),
            });
        }
    }
    return dirs;
}
/**
 * An assignment match in the registered spelling: a project root runs in the directory as
 * registered (`registeredDirectory`), and `projectRoot` names the project as registered
 * for the task Session to record, so it joins that project instead of a folded copy.
 */
function registeredTarget(registered, target, reference) {
    const corrected = registeredDirectory(registered, target, reference);
    const key = normalizeProjectDir(target.projectDir);
    const root = normalizeProjectDir(corrected.directory) === key
        ? corrected.directory
        : registered.get(key)?.workspaceDir;
    return root && root !== target.projectDir ? { ...corrected, projectRoot: root } : corrected;
}
/**
 * A match reports the comparison key as the directory of a project root, so a root whose
 * registered directory differs from its key, as a Windows path with capitals does, is put
 * back: a session running in the folded key would open a second project for the same
 * folder. `projectDir` stays the key that matching, de-duplication and the saved approvals
 * use. A directory inside a project keeps the one it resolved to, and a directory no
 * candidate claims is left as it is.
 */
export function registeredDirectory(registered, target, reference) {
    const key = normalizeProjectDir(target.projectDir);
    if (normalizeProjectDir(target.directory) !== key)
        return target;
    const project = registered.get(key);
    if (!project)
        return target;
    const exact = reference && path.isAbsolute(reference)
        ? project.exactDirs?.get(path.resolve(reference))
        : undefined;
    return { ...target, directory: exact ?? project.workspaceDir };
}
/**
 * A name matches exactly one candidate's directory name; it never reaches inside a project.
 * @internal Exported for focused unit tests.
 */
export function projectByName(dirs, name) {
    const wanted = normalizeCase(name);
    const matches = dirs.filter((dir) => normalizeCase(path.basename(dir)) === wanted);
    const projectDir = matches.length === 1 ? matches[0] : undefined;
    return projectDir
        ? { projectDir, projectName: path.basename(projectDir), directory: projectDir }
        : undefined;
}
function normalizeCase(directory) {
    return process.platform === 'win32' ? directory.toLowerCase() : directory;
}
/** Lists every registered workspace project across pages, including hidden or empty ones. */
export async function listWorkspaceProjects(repository) {
    const projects = [];
    let cursor;
    do {
        const page = await repository.listPage({
            includeHiddenProjects: true,
            includeEmptyProjects: true,
            limit: 200,
            ...(cursor ? { cursor } : {}),
        });
        projects.push(...page.projects.filter((item) => item.projectKind === 'workspace' && item.workspaceDir));
        cursor = page.hasMore ? page.nextCursor : undefined;
        if (page.hasMore && !cursor)
            throw new Error('Project pagination is missing its continuation cursor');
    } while (cursor);
    return projects;
}
/** Registered workspace projects combined with projects linked to task spaces. */
export async function collectRegisteredProjectDirs(options) {
    const linked = (await options.worklines.list()).flatMap((item) => item.projects ?? []);
    const registered = await listWorkspaceProjects(options.projects);
    return registeredProjectDirs(registered, linked);
}
/** Resolves an explicit `project` path or directory name against registered and linked projects. */
export async function resolveRegisteredProjectTarget(options, project) {
    const registered = await collectRegisteredProjectDirs(options);
    const dirs = [...registered.keys()];
    const target = path.isAbsolute(project)
        ? await containingProject(dirs, project)
        : projectByName(dirs, project);
    if (!target) {
        throw Object.assign(new Error(path.isAbsolute(project)
            ? ASSIGNMENT_ERROR.projectPathNotFound
            : ASSIGNMENT_ERROR.projectNotMatched), {
            code: 'ASSIGNMENT_PROJECT_NOT_FOUND',
            candidates: dirs.map((dir) => ({ name: path.basename(dir), path: dir })),
        });
    }
    return registeredTarget(registered, target, project);
}
export async function resolveTaskExecutionLocation(params) {
    const { input, spaceDir, sessionId, project, nowMs } = params;
    if (!project && input.worktree === true)
        throw new Error('A worktree requires a Git project');
    const taskEntry = path.join(spaceDir, SPACE_ARTIFACTS_DIR, assignmentEntryName(sessionId, input.title));
    if (!project) {
        const claim = { createdDirs: await claimDirectory(taskEntry) };
        return {
            project,
            workspaceDir: taskEntry,
            runLocation: undefined,
            subPath: undefined,
            claim,
        };
    }
    const start = await projectStart(project.directory, input.worktree === true, nowMs());
    const link = await claimFile(`${taskEntry}.link.json`, assignmentLink({
        sessionId,
        title: input.title,
        path: project.directory,
        runLocation: start.runLocation?.mode ?? 'current',
        createdAtMs: nowMs(),
    }));
    return { project, ...start, claim: mergeClaims(start.claim, link) };
}
export async function enterTaskSubPath(sessions, session, subPath) {
    if (!subPath)
        return { session };
    const dir = path.join(session.workspaceDir, subPath);
    if (!(await isDirectory(dir)))
        return { session, hint: worktreeSubPathMissing(subPath) };
    const updated = await sessions.update(session.sessionId, { workspaceDir: dir });
    if (!updated)
        throw new Error('Assignment target was deleted');
    return { session: updated };
}
//# sourceMappingURL=execution-location.js.map