import * as vscode from 'vscode';
import * as path from 'path';

import { PROJECT_FILE_NAMES, findProjectBundle } from '../utils/projectFile';
import {
    canonicalPath,
    createBatchScheduler,
    createOperationScheduler,
    isFilteredFolder,
    isFilteredPath
} from './pbxprojSync';
import {
    LOG_PREFIX,
    emptyIdentities,
    hasRecordedFolder,
    identityOf,
    isSwiftPath,
    queueLogged,
    reconcileSwiftFiles,
    recordProjectIdentities,
    refreshIdentitiesAt,
    removeMissingSwiftEntries,
    syncBatch
} from './swiftFileSyncCore';

export type { KeptEntries, StaleSwiftEntry, SwiftReconcileResult, SwiftRepairOptions } from './swiftFileSyncCore';
export { reconcileSwiftFiles, removeMissingSwiftEntries };

export function createSwiftFileWatcher(
    rootPath: string,
    log: (message: string) => void
): vscode.Disposable[] {
    // Each job resolves the definition file when it runs, so a format switch needs no restart.
    const bundle = findProjectBundle(rootPath);
    if (!bundle) {
        log(`${LOG_PREFIX} No xcodeproj found, skipping Swift file watcher`);
        return [];
    }

    const root = canonicalPath(rootPath);
    const identities = emptyIdentities();
    queueLogged(log, () => recordProjectIdentities(root, bundle, identities));

    const watcher = vscode.workspace.createFileSystemWatcher('**/*.swift');
    const batches = createBatchScheduler(root, log, LOG_PREFIX, (paths) => syncBatch(root, bundle, paths, log, identities));
    // A batch decides each path from disk, so the event kind isn't kept.
    const queue = (uri: vscode.Uri): void => batches.add(canonicalPath(uri.fsPath));
    const onCreate = watcher.onDidCreate(queue);
    const onDelete = watcher.onDidDelete(queue);
    // An edit in place keeps the inode; only a replace folded into a change needs its identity taken again.
    const onChange = watcher.onDidChange((uri) => refreshIdentitiesAt(identities.files, canonicalPath(uri.fsPath)));

    // Folder renames and moves arrive as one delete and one create of the folder, with nothing for its contents.
    const folderWatcher = vscode.workspace.createFileSystemWatcher('**/*');
    const folderCandidate = (uri: vscode.Uri): string | undefined => {
        const folder = canonicalPath(uri.fsPath);
        return isSwiftPath(folder) || isFilteredFolder(root, folder) ? undefined : folder;
    };
    const onFolderCreate = folderWatcher.onDidCreate((uri) => {
        const folder = folderCandidate(uri);
        if (folder !== undefined && identityOf(folder, true)) { batches.add(folder); }
    });
    const onFolderDelete = folderWatcher.onDidDelete((uri) => {
        const folder = folderCandidate(uri);
        if (folder !== undefined && hasRecordedFolder(identities, folder)) { batches.add(folder); }
    });

    // Renames made in the editor pair exactly and run at once; the watcher's events for them arrive later and find nothing to do.
    const onRename = vscode.workspace.onDidRenameFiles((event) => {
        const reported = event.files
            .map(({ oldUri, newUri }) => ({ from: canonicalPath(oldUri.fsPath), to: canonicalPath(newUri.fsPath) }))
            .filter(({ from, to }) => {
                if (isSwiftPath(from) && isSwiftPath(to)) { return !isFilteredPath(root, from) && !isFilteredPath(root, to); }
                if (!isSwiftPath(from) && !isSwiftPath(to)) { return !isFilteredFolder(root, from) && !isFilteredFolder(root, to); }
                return false;
            });
        if (reported.length === 0) { return; }
        // A letter-case rename maps both paths to one on-disk path, which the batch's case rules handle without a pair.
        const renames = reported.filter(({ from, to }) => from !== to);
        const paths = reported.flatMap(({ from, to }) => [from, to]);
        queueLogged(log, () => syncBatch(root, bundle, paths, log, identities, renames));
    });

    // Entries registered from outside (Xcode, git) get their identities shortly after the project file changes, in either
    // format; a switch between them (a create and a delete) re-records from whichever file then resolves.
    const definitionFiles = new Set(Object.values(PROJECT_FILE_NAMES).map((name) => canonicalPath(path.join(bundle, name))));
    const records = createOperationScheduler(log, LOG_PREFIX);
    const onProjectEvent = (uri: vscode.Uri): void => {
        if (definitionFiles.has(canonicalPath(uri.fsPath))) {
            records.schedule(bundle, () => recordProjectIdentities(root, bundle, identities));
        }
    };
    const projectWatchers = ['**/*.pbxproj', '**/*.xcproj'].map((glob) => vscode.workspace.createFileSystemWatcher(glob));
    const projectListeners = projectWatchers.flatMap((projectWatcher) => [
        projectWatcher.onDidChange(onProjectEvent), projectWatcher.onDidCreate(onProjectEvent), projectWatcher.onDidDelete(onProjectEvent)
    ]);

    log(`${LOG_PREFIX} Swift file watcher active`);
    return [
        watcher, onCreate, onDelete, onChange, folderWatcher, onFolderCreate, onFolderDelete, onRename, batches,
        ...projectWatchers, ...projectListeners, records
    ];
}
