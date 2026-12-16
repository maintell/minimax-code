import { posix, win32 } from 'node:path';
import { isHttpUrl, sameArtifactPath } from '@mavis/shared/asset-markup';
import { readAssignmentAssets } from '../../service/assignment/index.js';
import { isAssignedByBunny } from '../../service/session-system/index.js';
/**
 * The deliverables of the tasks Bunny closed as done in a report Turn, for the chat the Turn
 * answers in: the desktop lists a closing reply's deliverables under it (A1), so the chat gets
 * the same files. Only a closure Bunny recorded in this Turn counts; a task the runtime closes
 * on its own (a review passed without a conclusion, marked `automatic`) sends nothing, whether
 * or not that closure is written before this reply reads the task.
 *
 * A file goes out only when the task itself delivered it (it is in the task's deliver-assets
 * index) and it resolves inside the task's workspace; a name Bunny gave that the task never
 * delivered, a path outside the workspace and a link stay on the desktop.
 * @internal Exported only for focused tests.
 */
export function createBunnyClosedTaskFiles(ports) {
    return async ({ taskIds, since }) => {
        const files = new Map();
        for (const taskId of taskIds) {
            for (const file of await closedTaskFiles(ports, taskId, since))
                files.set(file.path, file);
        }
        return [...files.values()];
    };
}
/** The production reader over the session system's stores and the delivered-file index. */
export function bunnyClosedTaskFilesFor(sessionSystem, db) {
    return createBunnyClosedTaskFiles({
        tasks: sessionSystem.repositories.assignmentTasks,
        sessions: sessionSystem.repositories.sessions,
        assets: async (sessionId, turnId) => readAssignmentAssets(db, sessionId, turnId),
    });
}
async function closedTaskFiles(ports, taskId, since) {
    const assignment = await ports.tasks.get(taskId);
    if (!assignment || !isAssignedByBunny(assignment))
        return [];
    const completion = assignment.completion;
    if (completion?.state !== 'completed' || !completion.deliverables?.length)
        return [];
    if (completion.automatic === true)
        return [];
    if (since !== undefined && completion.at < since)
        return [];
    const workspaceDir = (await ports.sessions.get(taskId))?.workspaceDir;
    if (!workspaceDir)
        return [];
    const indexed = (await ports.assets(taskId)).map((asset) => asset.path);
    return completion.deliverables.flatMap((entry) => {
        const path = indexed.find((candidate) => sameArtifactPath(candidate, entry));
        const file = path === undefined ? undefined : insideWorkspace(path, workspaceDir);
        return file ? [{ path: file, workspaceDir }] : [];
    });
}
/**
 * The absolute path of a delivered file inside the workspace, or nothing. A workspace on a
 * Windows drive or share resolves with Windows rules, so a drive path such as `C:/ws/a.html` is a
 * file there, not a link.
 */
function insideWorkspace(path, workspaceDir) {
    if (isHttpUrl(path) || /^[a-z][a-z0-9+.-]+:\/\//iu.test(path))
        return undefined;
    const paths = /^(?:[a-z]:[\\/]|\\\\)/iu.test(workspaceDir) ? win32 : posix;
    const file = paths.resolve(workspaceDir, path);
    const relative = paths.relative(paths.resolve(workspaceDir), file);
    if (!relative || paths.isAbsolute(relative))
        return undefined;
    if (relative === '..' || relative.startsWith(`..${paths.sep}`))
        return undefined;
    return file;
}
//# sourceMappingURL=bunny-closed-task-files.js.map