import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fsp } from 'fs';

import { versionGroupBaseName } from '../parsers/versionGroups';
import { removeDataModelFromPbxproj } from '../writers/projectEdit';
import { buildTargetMappings, createOperationScheduler, findMappingForFile } from './pbxprojSync';
import { findProjectBundle, projectFileForJob, writeProjectFile } from '../utils/projectFile';
import {
    DATA_MODEL_EXTENSION,
    LOG_PREFIX,
    bundlesLeftToXcode,
    findVersionGroupForBundle,
    indexVersionGroups,
    keptBecause,
    modelPlace,
    pathExists,
    readDataModelBundle,
    reconcileDataModels,
    registerBundle,
    walkDataModelBundles
} from './dataModelSyncCore';

export type { DataModelBundle, DataModelReconcileOptions, DataModelReconcileResult } from './dataModelSyncCore';
export { readDataModelBundle, reconcileDataModels };

export function createDataModelWatcher(
    rootPath: string,
    log: (message: string) => void,
    onSynced?: () => void
): vscode.Disposable[] {
    // Each job resolves the definition file when it runs, so a format switch needs no restart.
    const projectBundle = findProjectBundle(rootPath);
    if (!projectBundle) {
        log(`${LOG_PREFIX} No xcodeproj found, skipping Core Data model watcher`);
        return [];
    }

    /** Sync one bundle from disk state rather than the event kind, since a rename or atomic replace may have landed either way by the time the debounce fires. Returns whether the project tracks the bundle. */
    const syncBundle = async (bundlePath: string): Promise<boolean> => {
        const bundleName = path.basename(bundlePath);
        const project = projectFileForJob(projectBundle, log, LOG_PREFIX);
        if (!project) { return false; }
        const pbxContents = await fsp.readFile(project.path, 'utf8');
        const mappings = buildTargetMappings(rootPath, pbxContents, project.path);
        const mapping = findMappingForFile(bundlePath, mappings);

        if (!await pathExists(bundlePath)) {
            const index = indexVersionGroups(rootPath, pbxContents);
            const versionGroup = findVersionGroupForBundle(index, bundlePath);
            // Not registered, or ambiguous by name — leave the project alone.
            if (!versionGroup) { return mapping !== null; }

            // The deleted bundle may be another of the model's name; one of its name elsewhere is a move the create event re-homes.
            const modelName = versionGroupBaseName(versionGroup) ?? bundleName;
            const place = modelPlace(pbxContents, rootPath, versionGroup.id);
            if (place !== undefined && await pathExists(place)) {
                log(`${LOG_PREFIX} ${modelName} is still where the project places it, keeping registration`);
                return true;
            }
            const kept = keptBecause(rootPath, modelName, place, place === undefined ? [] : await walkDataModelBundles(rootPath));
            if (kept) {
                log(`${LOG_PREFIX} ${modelName} left registered: ${kept}`);
                return true;
            }

            const result = removeDataModelFromPbxproj(pbxContents, versionGroup.id, log);
            if (!result) { return true; }
            if (await writeProjectFile(project.bundle, project.format, result, log)) {
                log(`${LOG_PREFIX} Removed ${bundleName} from ${path.basename(project.path)}`);
            }
            return true;
        }

        if (!mapping) {
            return false; // Not in a known target directory
        }

        // Xcode compiles what lies in a synchronized folder through the folder; true still regenerates Package.swift.
        if (bundlesLeftToXcode(pbxContents, rootPath, mappings)(bundlePath)) {
            log(`${LOG_PREFIX} ${bundleName} is in a synchronized folder, which Xcode manages; skipping`);
            return true;
        }

        const outcome = await registerBundle(rootPath, pbxContents, bundlePath, mapping, log, true);
        if (outcome.result !== 'unchanged' && await writeProjectFile(project.bundle, project.format, outcome.pbxContents, log)) {
            for (const note of outcome.notes) { log(note); }
        }
        return true;
    };

    // The glob matches the bundle directory itself — the unit Xcode tracks — not the files inside it.
    const watcher = vscode.workspace.createFileSystemWatcher(`**/*${DATA_MODEL_EXTENSION}`);
    const scheduler = createOperationScheduler(log, LOG_PREFIX);

    const handleBundleEvent = (uri: vscode.Uri): void => {
        const bundlePath = uri.fsPath;
        scheduler.schedule(bundlePath, async () => {
            // Package.swift derives the bundle's .process(...) resource from disk, so a regen can be due even when pbxproj didn't change.
            if (await syncBundle(bundlePath)) {
                onSynced?.();
            }
        });
    };

    const onCreate = watcher.onDidCreate(handleBundleEvent);
    const onDelete = watcher.onDidDelete(handleBundleEvent);

    log(`${LOG_PREFIX} Core Data model watcher active`);
    return [watcher, onCreate, onDelete, scheduler];
}
