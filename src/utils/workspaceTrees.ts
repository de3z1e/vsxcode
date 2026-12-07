// No vscode import: the extension runs this in plain Node under scripts/language-support-check.js.
import * as fs from 'fs';
import * as path from 'path';
import { workspaceKey } from './coreDataCodegen';

/** A tree is removed once no window has written its marker for this long. */
export const UNUSED_TREE_MS = 30 * 24 * 60 * 60 * 1000;
const MARKER_FILE = 'workspace.json';
const GONE_SUFFIX = '.gone';

export interface UnusedTreesOptions {
    /** The folders that hold one tree per workspace. */
    bases: readonly string[];
    /** The key of the window's own workspace, whose trees are never taken. */
    ownKey: string;
    log: (message: string) => void;
}

// As in buildServer/server.ts, which a window in package mode must not load.
function isRunning(processId: number): boolean {
    try {
        process.kill(processId, 0);
        return true;
    } catch (error) {
        // EPERM: it runs as someone else. Only "no such process" says it is gone.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Whether no window has used the tree for `UNUSED_TREE_MS`: its marker is that old, names the workspace the tree is
 * keyed for, and the process that wrote it is gone (a window open all that time keeps its trees). Throws for a tree
 * without a readable marker, which is not one to judge.
 */
async function isUnused(tree: string, name: string, now: number): Promise<boolean> {
    const markerPath = path.join(tree, MARKER_FILE);
    const { mtimeMs } = await fs.promises.stat(markerPath);
    if (now - mtimeMs <= UNUSED_TREE_MS) {
        return false;
    }
    const marker = JSON.parse(await fs.promises.readFile(markerPath, 'utf8')) as { workspacePath?: unknown; pid?: unknown } | null;
    const workspacePath = marker?.workspacePath;
    if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath) || workspaceKey(workspacePath) !== name) {
        return false;
    }
    const writer = marker?.pid;
    return !(typeof writer === 'number' && Number.isInteger(writer) && writer > 0 && isRunning(writer));
}

/**
 * Between the look at a tree's marker and its rename, a window that starts on that workspace can have written the
 * marker anew: then the tree is its own again. It gets its name back, or, where the window has made a folder of that
 * name meanwhile, the marker goes into that one and the old tree is deleted.
 */
async function writtenAnew(tree: string, gone: string, now: number): Promise<boolean> {
    const { mtimeMs } = await fs.promises.stat(path.join(gone, MARKER_FILE));
    if (now - mtimeMs > UNUSED_TREE_MS) {
        return false;
    }
    try {
        await fs.promises.rename(gone, tree);
    } catch {
        await fs.promises.copyFile(path.join(gone, MARKER_FILE), path.join(tree, MARKER_FILE)).catch(() => undefined);
        await fs.promises.rm(gone, { recursive: true, force: true });
    }
    return true;
}

/** A `.gone` folder's name: the key of the tree it was and, where it says one, the process of the pass that made it. */
function goneOf(name: string): { key: string; pid?: number } {
    const withPid = /^(.+)\.(\d+)\.gone$/.exec(name);
    if (withPid) {
        const pid = Number(withPid[2]);
        // `process.kill(0, 0)` signals the process group: a pid that is no positive integer names no pass.
        return Number.isSafeInteger(pid) && pid > 0 ? { key: withPid[1], pid } : { key: withPid[1] };
    }
    return { key: name.slice(0, -GONE_SUFFIX.length) };
}

/** A `.gone` folder another pass left: kept while that pass runs, else deleted when unused or given back when in use. */
async function sweepGone(base: string, name: string, now: number): Promise<void> {
    const { key, pid } = goneOf(name);
    if (pid !== undefined && isRunning(pid)) {
        return;
    }
    const folder = path.join(base, name);
    let unused: boolean;
    try {
        unused = await isUnused(folder, key, now);
    } catch {
        // No marker to judge it by: a leftover.
        unused = true;
    }
    if (unused) {
        await fs.promises.rm(folder, { recursive: true, force: true });
        return;
    }
    try {
        await fs.promises.rename(folder, path.join(base, key));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // A window has made the key's tree meanwhile: unlike `writtenAnew`, no marker copy, which would overwrite its pid.
        if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {
            await fs.promises.rm(folder, { recursive: true, force: true });
        }
    }
}

/**
 * Removes the trees of workspaces no window has opened for 30 days, and gives their names. The workspace's
 * folder itself is never looked at: asking about a folder this editor was never let into can raise a privacy prompt,
 * and one on an unreachable share can wait for its timeout. A tree is renamed away (`<key>.<pid>.gone`, the pass's own
 * process) before it is deleted, so a window that starts on its workspace meanwhile makes a new one; a rename another
 * pass left is judged once that pass's process has ended (`sweepGone`).
 */
export async function removeUnusedWorkspaceTrees({ bases, ownKey, log }: UnusedTreesOptions): Promise<string[]> {
    const now = Date.now();
    const removed: string[] = [];
    for (const base of bases) {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(base, { withFileTypes: true });
        } catch {
            continue;
        }
        const folders = entries.filter((entry) => entry.isDirectory());
        for (const { name } of folders.filter((entry) => entry.name.endsWith(GONE_SUFFIX))) {
            await sweepGone(base, name, now).catch(() => undefined);
        }
        for (const { name } of folders) {
            if (name.endsWith(GONE_SUFFIX) || name === ownKey) {
                continue;
            }
            const tree = path.join(base, name);
            try {
                if (!(await isUnused(tree, name, now))) {
                    continue;
                }
                // With this process in its name: another window's sweep leaves it alone while this pass is under way.
                const gone = `${tree}.${process.pid}${GONE_SUFFIX}`;
                await fs.promises.rename(tree, gone);
                if (await writtenAnew(tree, gone, now)) {
                    continue;
                }
                removed.push(name);
                await fs.promises.rm(gone, { recursive: true, force: true });
            } catch {
                // No marker to judge it by, or another window's pass was quicker: this tree's turn ends.
            }
        }
    }
    if (removed.length > 0) {
        const uniqueRemoved = [...new Set(removed)];
        log(`[workspace-trees] removed ${removed.length} unused tree(s) for ${uniqueRemoved.length} workspace(s) no window has opened for 30 days: ${uniqueRemoved.join(', ')}`);
    }
    return removed;
}
