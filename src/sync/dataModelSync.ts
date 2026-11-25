import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fsp } from 'fs';

import { parseGroups, findMainGroupId, buildGroupDirectories } from '../parsers/groups';
import { groupForFolder, readProject, resolvedPath } from '../parsers/projectIndex';
import { parseVersionGroups, versionGroupBaseName, versionGroupBundleName } from '../parsers/versionGroups';
import type { XCVersionGroupInfo } from '../parsers/versionGroups';
import {
    addDataModelToPbxproj,
    findFileReferencePath,
    moveVersionGroupToGroup,
    removeDataModelFromPbxproj,
    updateVersionGroupVersions
} from '../writers/projectEdit';
import {
    buildTargetMappings,
    canonicalPath,
    createOperationScheduler,
    enqueueWrite,
    findMappingForFile,
    isInSynchronizedFolder,
    synchronizedFolders,
    walkTargetDirectory
} from './pbxprojSync';
import type { TargetDirectoryMapping } from './pbxprojSync';
import { findProjectBundle, projectFileForJob, writeProjectFile } from '../utils/projectFile';

const LOG_PREFIX = '[datamodel-sync]';

/** A Core Data model bundle is a directory, so it is watched and reasoned about as one unit. */
const DATA_MODEL_EXTENSION = '.xcdatamodeld';
const MODEL_VERSION_EXTENSION = '.xcdatamodel';
const CURRENT_VERSION_FILE = '.xccurrentversion';

interface DataModelBundle {
    /** Bundle directory name, e.g. "MyApp.xcdatamodeld". */
    name: string;
    /** `.xcdatamodel` version directories inside the bundle, alphabetically. */
    versionNames: string[];
    /** Version momc compiles against — from `.xccurrentversion`, else the sole version. */
    currentVersionName: string;
}

// ── Reading the bundle from disk ─────────────────────────

/** The `_XCCurrentVersionName` value from a bundle's `.xccurrentversion` plist. */
async function readDeclaredCurrentVersion(bundlePath: string): Promise<string | null> {
    try {
        const contents = await fsp.readFile(path.join(bundlePath, CURRENT_VERSION_FILE), 'utf8');
        const match = /<key>\s*_XCCurrentVersionName\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(contents);
        return match ? match[1].trim() : null;
    } catch {
        return null; // Missing or unreadable — the caller falls back to the sole version.
    }
}

/** Read a `.xcdatamodeld` bundle, or null when it holds no `.xcdatamodel` version yet. */
async function readDataModelBundle(
    bundlePath: string,
    log: (message: string) => void
): Promise<DataModelBundle | null> {
    let entries;
    try {
        entries = await fsp.readdir(bundlePath, { withFileTypes: true });
    } catch {
        return null;
    }

    const versionNames = entries
        .filter((entry) => entry.isDirectory() && entry.name.endsWith(MODEL_VERSION_EXTENSION))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    if (versionNames.length === 0) { return null; }

    const name = path.basename(bundlePath);
    const declared = await readDeclaredCurrentVersion(bundlePath);
    if (declared && versionNames.includes(declared)) {
        return { name, versionNames, currentVersionName: declared };
    }
    if (versionNames.length > 1) {
        log(`${LOG_PREFIX} ${name} has ${versionNames.length} versions and no usable ${CURRENT_VERSION_FILE}, using ${versionNames[0]}`);
    }
    return { name, versionNames, currentVersionName: versionNames[0] };
}

function walkDataModelBundles(dir: string): Promise<string[]> {
    return walkTargetDirectory(
        dir,
        (name, isDirectory) => isDirectory && name.endsWith(DATA_MODEL_EXTENSION)
    );
}

/** Every `.xcdatamodeld` bundle on disk under the project's target directories. */
async function findBundlesOnDisk(mappings: TargetDirectoryMapping[]): Promise<string[]> {
    const seen = new Set<string>();
    for (const mapping of mappings) {
        for (const bundlePath of await walkDataModelBundles(mapping.absolutePath)) {
            seen.add(bundlePath);
        }
    }
    return [...seen];
}

// ── Matching pbxproj entries to disk ─────────────────────

/** Absolute on-disk path per XCVersionGroup; unresolvable groups are left out rather than guessed at, since a wrong path here would match or re-home the wrong model. */
function resolveVersionGroupPaths(
    rootPath: string,
    pbxContents: string,
    versionGroups: XCVersionGroupInfo[]
): Map<string, string> {
    const resolved = new Map<string, string>();
    const groups = parseGroups(pbxContents);
    const mainGroupId = findMainGroupId(pbxContents);
    if (!mainGroupId) { return resolved; }

    const groupDirs = buildGroupDirectories(pbxContents, rootPath);
    const parentOf = new Map<string, string>();
    for (const [groupId, group] of groups) {
        for (const childId of group.childIds) {
            parentOf.set(childId, groupId);
        }
    }

    for (const versionGroup of versionGroups) {
        // Only group-relative entries resolve through the group tree; anything
        // else (e.g. SOURCE_ROOT) is left unresolved and therefore unmanaged
        // by the location logic — refresh still works, re-homing never fires.
        if (versionGroup.sourceTree !== undefined && versionGroup.sourceTree !== '<group>') { continue; }
        const bundleName = versionGroupBundleName(versionGroup);
        const parentId = parentOf.get(versionGroup.id);
        const parentDir = parentId ? groupDirs.get(parentId) : undefined;
        if (!bundleName || !parentDir) { continue; }
        resolved.set(versionGroup.id, path.join(parentDir, bundleName));
    }
    return resolved;
}

interface DataModelIndex {
    versionGroups: XCVersionGroupInfo[];
    /** XCVersionGroup id → resolved absolute path, for the groups we could place. */
    paths: Map<string, string>;
}

function indexVersionGroups(rootPath: string, pbxContents: string): DataModelIndex {
    const versionGroups = parseVersionGroups(pbxContents);
    return { versionGroups, paths: resolveVersionGroupPaths(rootPath, pbxContents, versionGroups) };
}

/** The XCVersionGroup registering `bundlePath`: exact path match first, then bundle name only when unambiguous, so same-named models are never edited on a guess. */
function findVersionGroupForBundle(index: DataModelIndex, bundlePath: string): XCVersionGroupInfo | null {
    const byPath = index.versionGroups.find((group) => index.paths.get(group.id) === bundlePath);
    if (byPath) { return byPath; }

    const bundleName = path.basename(bundlePath);
    const byName = index.versionGroups.filter((group) => versionGroupBaseName(group) === bundleName);
    return byName.length === 1 ? byName[0] : null;
}

/** The versions an XCVersionGroup currently records, resolved through its PBXFileReferences. */
function registeredVersions(
    pbxContents: string,
    versionGroup: XCVersionGroupInfo
): { names: string[]; currentName: string | null } {
    const names: string[] = [];
    for (const childId of versionGroup.childIds) {
        const versionPath = findFileReferencePath(pbxContents, childId);
        // An unresolvable child is left out, which reads as drift and triggers a re-register.
        if (versionPath) { names.push(versionPath); }
    }
    const currentName = versionGroup.currentVersionId
        ? findFileReferencePath(pbxContents, versionGroup.currentVersionId)
        : null;
    return { names, currentName };
}

function registrationMatchesDisk(
    pbxContents: string,
    versionGroup: XCVersionGroupInfo,
    bundle: DataModelBundle
): boolean {
    const registered = registeredVersions(pbxContents, versionGroup);
    return registered.currentName === bundle.currentVersionName &&
        registered.names.length === bundle.versionNames.length &&
        registered.names.every((name) => bundle.versionNames.includes(name));
}

/** Where the project places a registered model, as the build graph does (every source tree); undefined where the index can't place it. */
function modelPlace(pbxContents: string, rootPath: string, versionGroupId: string): string | undefined {
    const index = readProject(pbxContents);
    return typeof index === 'string' ? undefined : resolvedPath(index, versionGroupId, rootPath);
}

/** Bundles in a synchronized folder with no model registered at their own place, from the text as read; a model registered there keeps its versions refreshed. */
function bundlesLeftToXcode(pbxContents: string, rootPath: string, mappings: readonly TargetDirectoryMapping[]): (bundlePath: string) => boolean {
    const index = readProject(pbxContents);
    const readable = typeof index === 'string' ? undefined : index;
    const folders = synchronizedFolders(readable, rootPath, mappings, canonicalPath);
    const registered = new Set<string>();
    for (const { id } of readable?.objectsOfIsa('XCVersionGroup') ?? []) {
        const place = modelPlace(pbxContents, rootPath, id);
        if (place !== undefined) { registered.add(canonicalPath(place)); }
    }
    return (bundlePath) => {
        const bundle = canonicalPath(bundlePath);
        return isInSynchronizedFolder(bundle, folders) && !registered.has(bundle);
    };
}

/** Why a model missing from its place stays registered, undefined when it may go: a stale entry fails the build visibly, a wrongly removed model only at run time. */
function keptBecause(rootPath: string, bundleName: string, place: string | undefined, elsewhere: readonly string[]): string | undefined {
    if (place === undefined) {
        return "its place in the project can't be resolved";
    }
    const other = elsewhere.find((bundlePath) => path.basename(bundlePath) === bundleName);
    return other
        ? `it is gone from ${path.relative(rootPath, place)}, but a bundle of its name lies at ${path.relative(rootPath, other)}`
        : undefined;
}

/** The group standing for the bundle's folder; undefined when there's none or the project can't be read. */
function groupForBundle(pbxContents: string, rootPath: string, bundlePath: string): string | undefined {
    const index = readProject(pbxContents);
    return typeof index === 'string' ? undefined : groupForFolder(index, path.dirname(bundlePath), rootPath, canonicalPath);
}

/** Whether a plain PBXFileReference, instead of an XCVersionGroup, already stands for the bundle's path. */
function plainReferenceAt(pbxContents: string, rootPath: string, bundlePath: string): boolean {
    const index = readProject(pbxContents);
    if (typeof index === 'string') { return false; }
    const bundle = canonicalPath(bundlePath);
    return index.objectsOfIsa('PBXFileReference').some(({ id }) => {
        const resolved = resolvedPath(index, id, rootPath);
        return resolved !== undefined && path.basename(resolved) === path.basename(bundlePath) && canonicalPath(resolved) === bundle;
    });
}

interface RegisterOutcome {
    pbxContents: string;
    result: 'added' | 'updated' | 'unchanged';
    /** What the new text registers, for the caller to log once the write has landed. */
    notes: string[];
}

/** Add the bundle when missing and `adds` allows it, or re-register it when its versions drifted — a `currentVersion` pointing at a missing version is the same momc failure as no entry at all. */
async function registerBundle(
    rootPath: string,
    pbxContents: string,
    bundlePath: string,
    mapping: TargetDirectoryMapping,
    log: (message: string) => void,
    adds: boolean
): Promise<RegisterOutcome> {
    const unchanged: RegisterOutcome = { pbxContents, result: 'unchanged', notes: [] };
    const bundleName = path.basename(bundlePath);

    const bundle = await readDataModelBundle(bundlePath, log);
    if (!bundle) {
        // Likely a bundle still being written; the next event or reconcile picks it up.
        log(`${LOG_PREFIX} ${bundleName} contains no ${MODEL_VERSION_EXTENSION} version, skipping`);
        return unchanged;
    }

    let contents = pbxContents;
    const index = indexVersionGroups(rootPath, contents);
    const versionGroup = findVersionGroupForBundle(index, bundlePath);
    const mainGroupId = findMainGroupId(contents);
    if (!mainGroupId) { return unchanged; }

    if (versionGroup) {
        // Relocation applies only when the registered location is actually
        // gone. If pbxproj's copy of the bundle still exists on disk, this is
        // an unregistered same-named duplicate — refreshing or re-homing from
        // it would hijack the original's registration.
        const resolvedPath = index.paths.get(versionGroup.id);
        const isRelocation = resolvedPath !== undefined && resolvedPath !== bundlePath;
        if (isRelocation && await pathExists(resolvedPath)) {
            log(`${LOG_PREFIX} ${path.relative(rootPath, bundlePath)} duplicates the registered ${bundleName}, skipping`);
            return unchanged;
        }

        const notes: string[] = [];

        // Corrected in place so other targets' PBXBuildFile and Sources entries survive.
        if (!registrationMatchesDisk(contents, versionGroup, bundle)) {
            const updated = updateVersionGroupVersions(
                contents, versionGroup.id, bundle.versionNames, bundle.currentVersionName, log
            );
            if (!updated) { return unchanged; }
            contents = updated;
            notes.push(`${LOG_PREFIX} ${bundleName} versions changed on disk, refreshing (current version ${bundle.currentVersionName})`);
        }

        // The group child determines the bundle's on-disk directory, so a moved bundle is re-homed in place.
        if (isRelocation) {
            const groupId = groupForBundle(contents, rootPath, bundlePath);
            const moved = groupId ? moveVersionGroupToGroup(contents, versionGroup.id, groupId, bundle.name, log) : undefined;
            if (moved) {
                contents = moved;
                notes.push(`${LOG_PREFIX} ${bundleName} moved on disk, re-homing its group entry`);
            } else if (moved === null) {
                // A JSON edit declined, and said why; a version refresh above still stands.
                log(`${LOG_PREFIX} ${bundleName} moved on disk; its group entry stays where it was`);
            } else {
                log(`${LOG_PREFIX} No matching group for ${path.relative(rootPath, bundlePath)}, keeping previous group entry`);
            }
        }

        return notes.length > 0 ? { pbxContents: contents, result: 'updated', notes } : unchanged;
    }

    // An unregistered bundle joins only when asked: a workspace opening adds nothing.
    if (!adds) { return unchanged; }

    if (index.versionGroups.some((group) => versionGroupBaseName(group) === bundleName)) {
        log(`${LOG_PREFIX} ${bundleName} matches an existing XCVersionGroup that could not be placed on disk, skipping`);
        return unchanged;
    }
    // An XCVersionGroup beside a legacy plain PBXFileReference would register the model twice.
    if (plainReferenceAt(contents, rootPath, bundlePath)) {
        log(`${LOG_PREFIX} ${bundleName} is already referenced as a plain file reference, skipping`);
        return unchanged;
    }

    const groupId = groupForBundle(contents, rootPath, bundlePath);
    if (!groupId) {
        log(`${LOG_PREFIX} No matching group for ${path.relative(rootPath, bundlePath)}, skipping`);
        return unchanged;
    }

    const added = addDataModelToPbxproj(
        contents,
        bundle.name,
        bundle.versionNames,
        bundle.currentVersionName,
        groupId,
        mapping.sourcesBuildPhaseId,
        log
    );
    if (added === null) {
        // A JSON edit declined, and said why.
        log(`${LOG_PREFIX} ${bundle.name} left unregistered`);
        return unchanged;
    }
    return {
        pbxContents: added,
        result: 'added',
        notes: [`${LOG_PREFIX} Registered ${bundle.name} in ${mapping.targetName} (current version ${bundle.currentVersionName})`]
    };
}

// ── Watcher ──────────────────────────────────────────────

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

async function pathExists(target: string): Promise<boolean> {
    try {
        await fsp.stat(target);
        return true;
    } catch {
        return false;
    }
}

// ── Reconcile ────────────────────────────────────────────

export interface DataModelReconcileResult {
    added: number;
    /** Models whose recorded versions no longer matched the bundle on disk. */
    updated: number;
    removed: number;
}

/** Catch-up scan that also clears stale entries: an XCVersionGroup left behind by a bundle deleted outside the watcher fails the build with momc's "No current version for model". */
export async function reconcileDataModels(
    rootPath: string,
    log: (message: string) => void,
    options: { adds?: boolean } = {}
): Promise<DataModelReconcileResult> {
    const none: DataModelReconcileResult = { added: 0, updated: 0, removed: 0 };
    const projectBundle = findProjectBundle(rootPath);
    if (!projectBundle) { return none; }

    // Resolve and read the project file inside the lock so watcher edits land before we diff against disk.
    return enqueueWrite(async () => {
        const project = projectFileForJob(projectBundle, log, LOG_PREFIX);
        if (!project) { return none; }
        let pbxContents = await fsp.readFile(project.path, 'utf8');
        const mappings = buildTargetMappings(rootPath, pbxContents, project.path);
        if (mappings.length === 0) { return none; }

        const bundlesOnDisk = await findBundlesOnDisk(mappings);
        const leftToXcode = bundlesLeftToXcode(pbxContents, rootPath, mappings);

        // ── Remove XCVersionGroups whose bundle is gone ──
        // Places come from the text as read, before any removal edits it.
        // Each model's line waits for the write, so a write that doesn't land claims nothing.
        const notes: string[] = [];
        let removed = 0;
        const index = indexVersionGroups(rootPath, pbxContents);
        const places = new Map(index.versionGroups.map((versionGroup) => [versionGroup.id, modelPlace(pbxContents, rootPath, versionGroup.id)]));
        let elsewhere: string[] | undefined;
        for (const versionGroup of index.versionGroups) {
            const bundleName = versionGroupBaseName(versionGroup);
            if (!bundleName) { continue; }
            const place = places.get(versionGroup.id);
            if (place !== undefined && await pathExists(place)) {
                continue;
            }
            if (place !== undefined) {
                elsewhere ??= await walkDataModelBundles(rootPath);
            }
            const kept = keptBecause(rootPath, bundleName, place, elsewhere ?? []);
            if (kept) {
                log(`${LOG_PREFIX} reconcile: ${bundleName} left registered: ${kept}`);
                continue;
            }
            const result = removeDataModelFromPbxproj(pbxContents, versionGroup.id, log);
            if (!result) { continue; }
            pbxContents = result;
            removed++;
            notes.push(`${LOG_PREFIX} reconcile: removed ${bundleName} (no longer on disk)`);
        }

        // ── Add bundles on disk the project doesn't know about, and refresh any whose versions drifted ──
        let added = 0;
        let updated = 0;
        for (const bundlePath of bundlesOnDisk) {
            const mapping = findMappingForFile(bundlePath, mappings);
            if (!mapping || leftToXcode(bundlePath)) { continue; }

            // Run against the accumulating contents so each pass sees the last one's edits.
            const outcome = await registerBundle(rootPath, pbxContents, bundlePath, mapping, log, options.adds === true);
            if (outcome.result === 'unchanged') { continue; }
            pbxContents = outcome.pbxContents;
            notes.push(...outcome.notes);
            if (outcome.result === 'added') { added++; } else { updated++; }
        }

        if (added > 0 || updated > 0 || removed > 0) {
            if (!await writeProjectFile(project.bundle, project.format, pbxContents, log)) { return none; }
            for (const note of notes) { log(note); }
            log(`${LOG_PREFIX} reconcile: added ${added}, updated ${updated}, removed ${removed} Core Data model(s)`);
        }
        return { added, updated, removed };
    });
}
