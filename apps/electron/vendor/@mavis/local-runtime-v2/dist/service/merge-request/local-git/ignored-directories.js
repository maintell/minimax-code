/**
 * A worktree's ignored directories, such as node_modules and build output, set
 * aside before `git worktree remove`. git deletes every ignored file itself
 * while the merge dialog waits: a worktree with one node_modules of 230 000
 * files took about 20 s. A rename within one volume takes a moment whatever the
 * directory holds, so the directories move into the repository's git directory
 * first and a separate process deletes them once the worktree is gone.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { runGit } from './git-command.js';
/** Under the repository's git directory, which git and the user leave alone. */
const TRASH_DIR = 'mcode-trash';
/** A batch this old belongs to a run that stopped before deleting it. */
const LEFT_BEHIND_MS = 60 * 60_000;
/** `<Unix ms>-<id>`: the time tells a batch left behind from one a running removal just moved. */
const BATCH_NAME = /^(\d+)-[0-9a-f-]+$/u;
/** Run by the runtime's own executable as Node.js: deletes every batch named after it. */
const DELETE_SCRIPT = "const { rmSync } = require('node:fs');" +
    'for (const name of process.argv.slice(1)) rmSync(name, { recursive: true, force: true, maxRetries: 3 });';
const NOTHING_MOVED = {
    restore: async () => undefined,
    discard: async () => undefined,
};
/**
 * Moves the worktree's wholly ignored directories aside. git checks what is
 * left exactly as before: moving ignored content changes neither `git status`
 * nor what `git worktree remove` refuses. A directory that cannot move stays
 * for git to delete: one in use on Windows, or every one when the git directory
 * is on another volume, where a rename would have to copy.
 */
export async function setIgnoredDirectoriesAside(git, worktree, mainCheckout, nowMs) {
    const [listed, gitDir] = await Promise.all([
        // --directory names a wholly ignored directory once instead of every file in it.
        runGit(git, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], worktree),
        runGit(git, ['rev-parse', '--git-common-dir'], mainCheckout),
    ]);
    if (listed.code !== 0 || gitDir.code !== 0)
        return NOTHING_MOVED;
    // A trailing slash marks a directory; single ignored files are few and left to git.
    const directories = listed.stdout.split('\0').filter((path) => path.endsWith('/'));
    if (directories.length === 0)
        return NOTHING_MOVED;
    const trash = join(resolve(mainCheckout, gitDir.stdout.trim()), TRASH_DIR);
    const batch = join(trash, `${String(nowMs)}-${randomUUID()}`);
    try {
        await mkdir(batch, { recursive: true });
    }
    catch {
        return NOTHING_MOVED;
    }
    const moved = [];
    for (const [index, path] of directories.entries()) {
        const from = join(worktree, path.slice(0, -1));
        const to = join(batch, String(index));
        try {
            await rename(from, to);
            moved.push({ from, to });
        }
        catch (error) {
            // Another volume: every other rename fails the same way.
            if (errorCode(error) === 'EXDEV')
                break;
        }
    }
    if (moved.length === 0) {
        await removeIfEmpty(batch, trash);
        return NOTHING_MOVED;
    }
    return {
        async restore() {
            for (const { from, to } of [...moved].reverse()) {
                // What cannot go back stays in the batch and is deleted once it is left behind.
                await quietly(() => rename(to, from));
            }
            await removeIfEmpty(batch, trash);
        },
        async discard() {
            await deleteBatches(trash, [basename(batch), ...(await leftBehind(trash, nowMs))]);
        },
    };
}
async function leftBehind(trash, nowMs) {
    let names;
    try {
        names = await readdir(trash);
    }
    catch {
        return [];
    }
    return names.filter((name) => {
        const match = BATCH_NAME.exec(name);
        return match !== null && nowMs - Number(match[1]) > LEFT_BEHIND_MS;
    });
}
/**
 * Deletes in a process of its own, as Bazel's `clean --expunge_async` does: the
 * runtime's own file reads do not queue behind hundreds of thousands of
 * deletions, and the deletion goes on when the app quits first.
 */
async function deleteBatches(trash, names) {
    try {
        await runDeletion(trash, names);
    }
    catch {
        // Without a process of its own the runtime deletes them itself.
        await Promise.all(names.map((name) => quietly(() => rm(join(trash, name), { recursive: true, force: true, maxRetries: 3 }))));
    }
    await quietly(() => rmdir(trash));
}
function runDeletion(cwd, names) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, ['-e', DELETE_SCRIPT, ...names], {
            cwd,
            // An Electron binary runs the script as plain Node.js; Node.js ignores the variable.
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        });
        child.once('error', reject);
        child.once('exit', (code) => {
            if (code === 0)
                resolvePromise();
            else
                reject(new Error(`The deletion process exited with ${String(code)}`));
        });
        child.unref();
    });
}
/** Drops the batch and the trash once nothing is left in them. */
async function removeIfEmpty(batch, trash) {
    await quietly(() => rmdir(batch));
    await quietly(() => rmdir(trash));
}
/** File system work whose failure leaves what is there for a later run. */
async function quietly(work) {
    try {
        await work();
    }
    catch {
        // Nothing to report: the next removal deletes what is left behind.
    }
}
function errorCode(error) {
    return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}
//# sourceMappingURL=ignored-directories.js.map