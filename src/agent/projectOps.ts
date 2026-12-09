// No vscode import: runs in plain Node outside the VS Code extension host.
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile as execFileCallback, spawn } from 'child_process';
import { promisify } from 'util';

import {
    getBuildSettingsForTarget,
    parseBuildConfigurations,
    projectConfigurationNames,
    resolveConfigurationListId
} from '../parsers/buildSettings';
import { groupForFolder, locateDictionary, readProject, resolvedPath, stringList, stringValue } from '../parsers/projectIndex';
import type { ProjectIndex, ProjectObject } from '../parsers/projectIndex';
import { findLocalPackageFolders, parseSwiftPackageProductDependencies, parseSwiftPackageReferences } from '../parsers/packages';
import { readSchemeFiles } from '../parsers/schemes';
import { SettingScope, own } from '../parsers/settingScope';
import { isTestTarget, parseBuildPhaseIds, parseNativeTargets, parseTargetDependencies } from '../parsers/targets';
import {
    addDataModelToPbxproj,
    addGroupPath,
    addSwiftFile,
    beginChange,
    beginProjectEdit,
    editDeclined,
    endChange,
    projectEditText,
    updateBuildSetting
} from '../writers/projectEdit';
import { buildTargetMappings, canonicalPath, enqueueWrite, findMappingForFile } from '../sync/pbxprojSync';
import { reconcileSwiftFiles } from '../sync/swiftFileSyncCore';
import { readDataModelBundle, reconcileDataModels } from '../sync/dataModelSyncCore';
import {
    describeResolution,
    projectBundleNames,
    resolveProjectFile,
    writeProjectFile
} from '../utils/projectFile';
import type { ProjectFileFormat } from '../utils/projectFile';

const execFile = promisify(execFileCallback);

const MAX_SYMLINK_HOPS = 40;
const PLAIN_SETTING_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DATA_MODEL_EXT = '.xcdatamodeld';
const PACKAGE_RESOLUTION_ERROR_RE = /Could not resolve package dependencies|Resolve Package Graph|Failed to resolve packages|package graph/i;

// ── Shared Error Codes & Sensitive Build-Setting Policy ──────────────────────

export type ProjectOpErrorCode =
    | 'PROJECT_NOT_FOUND'
    | 'AMBIGUOUS_PROJECT'
    | 'PROJECT_UNREADABLE'
    | 'WORKSPACE_ESCAPE'
    | 'FILE_NOT_FOUND'
    | 'UNSUPPORTED_FILE_TYPE'
    | 'EMPTY_DATA_MODEL'
    | 'NO_TARGET_MAPPING'
    | 'ALREADY_REGISTERED_DIFFERENT_TARGET'
    | 'INVALID_SETTING_KEY'
    | 'TARGET_NOT_FOUND'
    | 'CONFIGURATION_NOT_FOUND'
    | 'SENSITIVE_SETTING_REQUIRES_CONFIRMATION'
    | 'VALIDATION_FAILED'
    | 'WRITE_DECLINED'
    | 'CANCELLED';

export const SENSITIVE_BUILD_SETTING_KEYS: ReadonlySet<string> = new Set([
    'DEVELOPMENT_TEAM',
    'CODE_SIGN_IDENTITY',
    'CODE_SIGN_STYLE',
    'CODE_SIGN_ENTITLEMENTS',
    'CODE_SIGN_INJECT_BASE_ENTITLEMENTS',
    'CODE_SIGNING_ALLOWED',
    'CODE_SIGNING_REQUIRED',
    'CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION',
    'PROVISIONING_PROFILE',
    'PROVISIONING_PROFILE_SPECIFIER',
    'ENABLE_HARDENED_RUNTIME',
    'ENABLE_APP_SANDBOX',
    'OTHER_CODE_SIGN_FLAGS'
]);

export function isSensitiveBuildSetting(key: string): boolean {
    const normalized = key.replace(/\[.*$/, '').trim().toUpperCase();
    return SENSITIVE_BUILD_SETTING_KEYS.has(normalized);
}

// ── Result Contracts ─────────────────────────────────────────────────────────

export interface InspectedTarget {
    name: string;
    productName: string;
    productType: string;
    isTest: boolean;
    folder?: string;
    synchronizedFolders: string[];
    dependencies: string[];
    packageProducts: string[];
    configurations: string[];
}

export interface InspectedPackage {
    name: string;
    type: 'local' | 'remote';
    path?: string;
    url?: string;
    requirement?: Record<string, string>;
}

export interface ProjectInspectResult {
    ok: boolean;
    projectFile?: string;
    format?: ProjectFileFormat;
    targets: InspectedTarget[];
    synchronizedFolders: string[];
    packages: InspectedPackage[];
    testTargets: string[];
    schemes: string[];
    hasExplicitSchemes: boolean;
    configurations: string[];
    buildSettings?: Record<string, Record<string, string>>;
    code?: ProjectOpErrorCode;
    error?: string;
}

export interface WhichTargetEntry {
    path: string;
    targets: string[];
    source: 'explicit' | 'synchronized' | 'target-folder' | 'unmatched';
    registered: boolean;
    synchronizedFolder?: string;
    excludedFromTargets: string[];
    reason?: string;
}

export interface WhichTargetsResult {
    ok: boolean;
    projectFile?: string;
    entries: WhichTargetEntry[];
    code?: ProjectOpErrorCode;
    error?: string;
}

export interface AddFileChange {
    path: string;
    kind: 'swift' | 'xcdatamodeld';
    action: 'added' | 'already-registered' | 'synchronized-folder';
    targets: string[];
}

export interface AddFilesResult {
    ok: boolean;
    projectFile?: string;
    format?: ProjectFileFormat;
    changed: boolean;
    changes: AddFileChange[];
    validated: boolean;
    code?: ProjectOpErrorCode;
    error?: string;
}

export interface BuildSettingChange {
    scope: 'project' | 'target';
    target?: string;
    configuration: string;
    key: string;
    before: string | string[] | null;
    after: string;
}

export interface SetBuildSettingResult {
    ok: boolean;
    projectFile?: string;
    format?: ProjectFileFormat;
    changed: boolean;
    changes: BuildSettingChange[];
    validated: boolean;
    code?: ProjectOpErrorCode;
    error?: string;
}

export interface ProjectSyncResult {
    ok: boolean;
    projectFile?: string;
    format?: ProjectFileFormat;
    changed: boolean;
    swift: {
        added: number;
        rehomed: number;
        repointed: number;
        caseFixed: number;
        staleFound: number;
        removed: number;
    };
    dataModels: {
        added: number;
        updated: number;
        removed: number;
    };
    changes: string[];
    code?: ProjectOpErrorCode;
    error?: string;
}

export interface ProjectValidateResult {
    ok: boolean;
    projectFile?: string;
    format?: ProjectFileFormat;
    parsed: boolean;
    lintOk: boolean;
    xcodebuildListOk?: boolean;
    packageResolutionBlocked?: boolean;
    schemes: string[];
    targets: string[];
    warnings: string[];
    errors: string[];
    code?: ProjectOpErrorCode;
    error?: string;
}

export type PreValidateHook = (
    format: ProjectFileFormat,
    candidateText: string
) => Promise<{ ok: boolean; errors: string[] }>;

// ── Symlink-Safe Path & Project Resolution ───────────────────────────────────

/** Resolves symlinks (including dangling ones) and on-disk case via the longest existing ancestor so workspace escapes fail before I/O. */
export function resolveRealPath(target: string): string {
    let current = path.resolve(target);
    for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
        const missing: string[] = [];
        let probe = current;
        let followed = false;
        for (;;) {
            let stat: fs.Stats;
            try {
                stat = fs.lstatSync(probe);
            } catch {
                const parent = path.dirname(probe);
                if (parent === probe) {
                    return path.join(probe, ...missing);
                }
                missing.unshift(path.basename(probe));
                probe = parent;
                continue;
            }
            if (stat.isSymbolicLink()) {
                const linkTarget = fs.readlinkSync(probe);
                const parentReal = fs.realpathSync.native(path.dirname(probe));
                current = path.join(path.resolve(parentReal, linkTarget), ...missing);
                followed = true;
                break;
            }
            return path.join(fs.realpathSync.native(probe), ...missing);
        }
        if (!followed) {
            break;
        }
    }
    throw new Error(`too many symlink hops resolving path: ${target}`);
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
    const rel = path.relative(rootReal, candidateReal);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function toPosixRel(rootReal: string, targetPath: string): string {
    return path.relative(rootReal, targetPath).split(path.sep).join('/');
}

interface ResolvedWorkspaceProject {
    root: string;
    bundlePath: string;
    projectFileRel: string;
    definitionPath: string;
    format: ProjectFileFormat;
}

type ProjectResolutionOutcome =
    | { ok: true; value: ResolvedWorkspaceProject }
    | { ok: false; code: ProjectOpErrorCode; error: string };

function resolveWorkspaceProject(workspacePath: string, projectFile?: string): ProjectResolutionOutcome {
    let root: string;
    try {
        root = resolveRealPath(workspacePath);
    } catch (error) {
        return { ok: false, code: 'PROJECT_NOT_FOUND', error: `Workspace path cannot be resolved: ${(error as Error).message}` };
    }

    let bundlePath: string;
    if (projectFile !== undefined && projectFile.trim() !== '') {
        const rawCandidate = path.isAbsolute(projectFile) ? projectFile : path.join(root, projectFile);
        let candidateReal: string;
        try {
            candidateReal = resolveRealPath(rawCandidate);
        } catch (error) {
            return { ok: false, code: 'WORKSPACE_ESCAPE', error: (error as Error).message };
        }
        if (!isWithinRoot(root, candidateReal)) {
            return {
                ok: false,
                code: 'WORKSPACE_ESCAPE',
                error: `Project path "${projectFile}" resolves outside the workspace (${root})`
            };
        }
        const base = path.basename(candidateReal);
        bundlePath = base === 'project.pbxproj' || base === 'project.xcproj'
            ? path.dirname(candidateReal)
            : candidateReal;
        if (!isWithinRoot(root, bundlePath)) {
            return {
                ok: false,
                code: 'WORKSPACE_ESCAPE',
                error: `Project bundle "${projectFile}" escapes the workspace (${root})`
            };
        }
        let stat: fs.Stats;
        try {
            stat = fs.statSync(bundlePath);
        } catch {
            return { ok: false, code: 'PROJECT_NOT_FOUND', error: `Xcode project not found: ${projectFile}` };
        }
        if (!stat.isDirectory() || !bundlePath.endsWith('.xcodeproj')) {
            return { ok: false, code: 'PROJECT_NOT_FOUND', error: `Not an .xcodeproj bundle: ${projectFile}` };
        }
    } else {
        const bundles = projectBundleNames(root);
        if (bundles.length === 0) {
            return { ok: false, code: 'PROJECT_NOT_FOUND', error: `No .xcodeproj bundle found in ${root}` };
        }
        if (bundles.length > 1) {
            return {
                ok: false,
                code: 'AMBIGUOUS_PROJECT',
                error: `Multiple .xcodeproj bundles found (${bundles.join(', ')}); pass projectFile explicitly`
            };
        }
        bundlePath = path.join(root, bundles[0]);
    }

    const resolution = resolveProjectFile(bundlePath);
    if ('error' in resolution) {
        return {
            ok: false,
            code: resolution.error === 'both' ? 'AMBIGUOUS_PROJECT' : 'PROJECT_NOT_FOUND',
            error: describeResolution(bundlePath, resolution)
        };
    }

    // Verify the definition file itself doesn't symlink outside the workspace even when the .xcodeproj folder sits inside.
    let definitionReal: string;
    try {
        definitionReal = resolveRealPath(resolution.path);
    } catch (error) {
        return { ok: false, code: 'WORKSPACE_ESCAPE', error: (error as Error).message };
    }
    if (!isWithinRoot(root, definitionReal)) {
        return {
            ok: false,
            code: 'WORKSPACE_ESCAPE',
            error: `Project definition file "${toPosixRel(root, resolution.path)}" resolves outside the workspace (${root})`
        };
    }

    return {
        ok: true,
        value: {
            root,
            bundlePath,
            projectFileRel: toPosixRel(root, bundlePath),
            definitionPath: resolution.path,
            format: resolution.format
        }
    };
}

// ── Async Pre-Validation (Zero Side Effects) ─────────────────────────────────

async function runPlutilLint(text: string): Promise<{ ok: boolean; errors: string[] }> {
    return new Promise((resolve) => {
        const child = spawn('/usr/bin/plutil', ['-lint', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdin.on('error', () => undefined);
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.on('error', (error) => {
            resolve({ ok: false, errors: [`plutil failed to run: ${error.message}`] });
        });
        child.on('close', (code) => {
            if (code === 0) {
                resolve({ ok: true, errors: [] });
            } else {
                const detail = (stderr || stdout).trim() || `plutil exited with code ${code}`;
                resolve({ ok: false, errors: [detail] });
            }
        });
        child.stdin.end(text, 'utf8');
    });
}

async function runXcprojFormatterOnText(text: string): Promise<{ ok: boolean; errors: string[] }> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vsxcode-validate-'));
    try {
        const tempBundle = path.join(tempDir, 'Validate.xcodeproj');
        await fsp.mkdir(tempBundle, { recursive: true });
        await fsp.writeFile(path.join(tempBundle, 'project.xcproj'), text, 'utf8');
        await execFile('/usr/bin/xcrun', ['xcprojformatter', tempBundle], {
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024
        });
        return { ok: true, errors: [] };
    } catch (error) {
        const err = error as { stderr?: string; stdout?: string; message?: string };
        const detail = (err.stderr || err.stdout || err.message || String(error)).trim();
        return { ok: false, errors: [detail || 'xcprojformatter rejected project.xcproj'] };
    } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

export async function preValidateProjectText(
    format: ProjectFileFormat,
    candidateText: string,
    customHook?: PreValidateHook
): Promise<{ ok: boolean; parsed: boolean; lintOk: boolean; errors: string[] }> {
    const parsedIndex = readProject(candidateText);
    if (typeof parsedIndex === 'string') {
        return { ok: false, parsed: false, lintOk: false, errors: [parsedIndex] };
    }
    if (parsedIndex.format !== format) {
        return {
            ok: false,
            parsed: false,
            lintOk: false,
            errors: [`Expected ${format} project text, parsed ${parsedIndex.format}`]
        };
    }

    if (customHook) {
        const hooked = await customHook(format, candidateText);
        return { ok: hooked.ok, parsed: true, lintOk: hooked.ok, errors: hooked.errors };
    }

    const lint = format === 'xcproj'
        ? await runXcprojFormatterOnText(candidateText)
        : await runPlutilLint(candidateText);
    return { ok: lint.ok, parsed: true, lintOk: lint.ok, errors: lint.errors };
}

// ── Shared Target / Synchronized-Folder Membership Index ─────────────────────

interface ExplicitFileInfo {
    id: string;
    kind: 'swift' | 'xcdatamodeld' | 'other';
    /** Every target referencing this file in any build phase (Sources, Resources, Headers, Copy Files, Frameworks). */
    targets: string[];
    /** Targets compiling this file in a `PBXSourcesBuildPhase` (used by `addProjectFiles`). */
    sourcesTargets: string[];
}

const FILE_BUILD_PHASES: ReadonlySet<string> = new Set([
    'PBXSourcesBuildPhase',
    'PBXResourcesBuildPhase',
    'PBXHeadersBuildPhase',
    'PBXCopyFilesBuildPhase',
    'PBXFrameworksBuildPhase'
]);

function canonicalTargetMappings(
    root: string,
    contents: string,
    definitionPath: string
): ReturnType<typeof buildTargetMappings> {
    return buildTargetMappings(root, contents, definitionPath).map((mapping) => ({
        ...mapping,
        absolutePath: canonicalPath(mapping.absolutePath)
    }));
}

async function readDefinitionFileSafe(definitionPath: string): Promise<string | null> {
    try {
        return await fsp.readFile(definitionPath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
        throw error;
    }
}

function exceptionNamesForTarget(index: ProjectIndex, folder: ProjectObject, targetId: string): string[] {
    const names: string[] = [];
    for (const setId of stringList(folder.exceptions)) {
        const set = index.object(setId);
        if (set?.isa === 'PBXFileSystemSynchronizedBuildFileExceptionSet' && set.target === targetId) {
            names.push(...stringList(set.membershipExceptions));
        }
    }
    return names;
}

interface TargetMembershipContext {
    index: ProjectIndex;
    explicitByCanonical: Map<string, ExplicitFileInfo>;
    syncGroups: Array<{
        id: string;
        folderCanonical: string;
        folderRel: string;
        ownerTargetIds: Set<string>;
        ownerTargetNames: Map<string, string>;
        ownerExclusions: Map<string, Set<string>>;
        lentInclusions: Map<string, Set<string>>;
    }>;
    nativeTargets: Array<{ id: string; name: string; sourcesBuildPhaseId?: string }>;
}

function buildTargetMembershipContext(index: ProjectIndex, root: string): TargetMembershipContext {
    const nativeTargets: Array<{ id: string; name: string; sourcesBuildPhaseId?: string }> = [];
    const targetNameById = new Map<string, string>();
    const explicitByCanonical = new Map<string, ExplicitFileInfo>();

    for (const { id, object } of index.objectsOfIsa('PBXNativeTarget')) {
        const name = stringValue(object.name) ?? '';
        targetNameById.set(id, name);
        const phaseIds = stringList(object.buildPhases);
        const sourcesBuildPhaseId = phaseIds.find((phaseId) => index.object(phaseId)?.isa === 'PBXSourcesBuildPhase');
        nativeTargets.push({ id, name, sourcesBuildPhaseId });
    }

    // Index every PBXFileReference and XCVersionGroup so files with 0 target memberships are also recognized.
    const recordRef = (refId: string, kind: 'swift' | 'xcdatamodeld' | 'other'): ExplicitFileInfo | undefined => {
        const resolved = resolvedPath(index, refId, root);
        if (!resolved) { return undefined; }
        const key = canonicalPath(resolved);
        const existing = explicitByCanonical.get(key);
        if (existing) { return existing; }
        const created: ExplicitFileInfo = { id: refId, kind, targets: [], sourcesTargets: [] };
        explicitByCanonical.set(key, created);
        return created;
    };

    for (const { id, object } of index.objectsOfIsa('PBXFileReference')) {
        const fileType = stringValue(object.explicitFileType) ?? stringValue(object.lastKnownFileType);
        const p = stringValue(object.path) ?? '';
        const kind = fileType === 'sourcecode.swift' || p.endsWith('.swift') ? 'swift' : 'other';
        recordRef(id, kind);
    }
    for (const { id, object } of index.objectsOfIsa('XCVersionGroup')) {
        const p = stringValue(object.path) ?? '';
        const kind = p.toLowerCase().endsWith(DATA_MODEL_EXT) ? 'xcdatamodeld' : 'other';
        recordRef(id, kind);
    }

    for (const { id: targetId, object: target } of index.objectsOfIsa('PBXNativeTarget')) {
        const targetName = targetNameById.get(targetId) ?? '';
        for (const phaseId of stringList(target.buildPhases)) {
            const phase = index.object(phaseId);
            if (!phase || typeof phase.isa !== 'string' || !FILE_BUILD_PHASES.has(phase.isa)) { continue; }
            const isSources = phase.isa === 'PBXSourcesBuildPhase';
            for (const buildFileId of stringList(phase.files)) {
                const refId = stringValue(index.object(buildFileId)?.fileRef);
                if (!refId) { continue; }
                const refObj = index.object(refId);
                if (refObj?.isa !== 'PBXFileReference' && refObj?.isa !== 'XCVersionGroup') { continue; }
                const resolved = resolvedPath(index, refId, root);
                if (!resolved) { continue; }
                const entry = explicitByCanonical.get(canonicalPath(resolved));
                if (entry) {
                    if (!entry.targets.includes(targetName)) { entry.targets.push(targetName); }
                    if (isSources && !entry.sourcesTargets.includes(targetName)) { entry.sourcesTargets.push(targetName); }
                }
            }
        }
    }

    const syncGroups: TargetMembershipContext['syncGroups'] = [];
    for (const { id, object } of index.objectsOfIsa('PBXFileSystemSynchronizedRootGroup')) {
        const folder = resolvedPath(index, id, root);
        if (!folder) { continue; }
        const folderCanonical = canonicalPath(folder);
        const ownerTargetIds = new Set<string>();
        const ownerTargetNames = new Map<string, string>();
        const ownerExclusions = new Map<string, Set<string>>();
        const lentInclusions = new Map<string, Set<string>>();

        for (const { id: targetId, object: target } of index.objectsOfIsa('PBXNativeTarget')) {
            const targetName = targetNameById.get(targetId) ?? '';
            const owned = stringList(target.fileSystemSynchronizedGroups).includes(id);
            const exceptions = exceptionNamesForTarget(index, object, targetId).map((n) => n.normalize('NFC'));
            if (owned) {
                ownerTargetIds.add(targetId);
                ownerTargetNames.set(targetId, targetName);
                ownerExclusions.set(targetName, new Set(exceptions));
            } else if (exceptions.length > 0) {
                lentInclusions.set(targetName, new Set(exceptions));
            }
        }

        syncGroups.push({
            id,
            folderCanonical,
            folderRel: toPosixRel(root, folderCanonical),
            ownerTargetIds,
            ownerTargetNames,
            ownerExclusions,
            lentInclusions
        });
    }

    return { index, explicitByCanonical, syncGroups, nativeTargets };
}

function evaluatePathMembership(
    ctx: TargetMembershipContext,
    mappings: ReturnType<typeof buildTargetMappings>,
    root: string,
    canonicalFile: string
): WhichTargetEntry {
    const relPath = toPosixRel(root, canonicalFile);
    const explicit = ctx.explicitByCanonical.get(canonicalFile);
    const explicitTargets = explicit ? [...explicit.targets] : [];

    const syncTargets: string[] = [];
    const excludedFromTargets: string[] = [];
    let synchronizedFolder: string | undefined;

    for (const group of ctx.syncGroups) {
        if (canonicalFile !== group.folderCanonical && !canonicalFile.startsWith(group.folderCanonical + path.sep)) {
            continue;
        }
        synchronizedFolder = group.folderRel;
        const relInFolder = path.relative(group.folderCanonical, canonicalFile).split(path.sep).join('/').normalize('NFC');
        for (const targetName of group.ownerTargetNames.values()) {
            const exclusions = group.ownerExclusions.get(targetName);
            if (exclusions && exclusions.has(relInFolder)) {
                if (!excludedFromTargets.includes(targetName)) { excludedFromTargets.push(targetName); }
            } else if (!syncTargets.includes(targetName)) {
                syncTargets.push(targetName);
            }
        }
        for (const [targetName, inclusions] of group.lentInclusions) {
            if (inclusions.has(relInFolder) && !syncTargets.includes(targetName)) {
                syncTargets.push(targetName);
            }
        }
    }

    const unionTargets = [...new Set([...explicitTargets, ...syncTargets])];
    if (explicit !== undefined) {
        return {
            path: relPath,
            targets: unionTargets,
            source: 'explicit',
            registered: true,
            ...(synchronizedFolder !== undefined ? { synchronizedFolder } : {}),
            excludedFromTargets,
            ...(unionTargets.length === 0 ? { reason: 'File has a project reference with no target membership' } : {})
        };
    }
    if (synchronizedFolder !== undefined) {
        return {
            path: relPath,
            targets: syncTargets,
            source: 'synchronized',
            registered: syncTargets.length > 0,
            synchronizedFolder,
            excludedFromTargets,
            ...(syncTargets.length === 0 ? { reason: 'File is excluded from the synchronized folder owner and not lent to another target' } : {})
        };
    }

    const mapping = findMappingForFile(canonicalFile, mappings);
    if (mapping) {
        return {
            path: relPath,
            targets: [mapping.targetName],
            source: 'target-folder',
            registered: false,
            excludedFromTargets: []
        };
    }

    return {
        path: relPath,
        targets: [],
        source: 'unmatched',
        registered: false,
        excludedFromTargets: [],
        reason: 'No matching target folder or synchronized group; specify target explicitly when adding'
    };
}

// ── Public API: inspectProject ───────────────────────────────────────────────

export interface InspectProjectOptions {
    projectFile?: string;
    /** Optional target name whose evaluated build settings should be included. */
    target?: string;
    /** Configuration name for evaluated build settings (defaults to Debug or first project config). */
    configuration?: string;
    /** Setting keys to evaluate via SettingScope (defaults to key build metadata when omitted and `target` is given). */
    settingKeys?: readonly string[];
}

const DEFAULT_INSPECT_SETTING_KEYS = [
    'PRODUCT_BUNDLE_IDENTIFIER',
    'PRODUCT_NAME',
    'SWIFT_VERSION',
    'SWIFT_STRICT_CONCURRENCY',
    'SDKROOT',
    'SUPPORTED_PLATFORMS',
    'IPHONEOS_DEPLOYMENT_TARGET',
    'MACOSX_DEPLOYMENT_TARGET',
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS',
    'OTHER_SWIFT_FLAGS'
];

export async function inspectProject(
    workspacePath: string,
    options: InspectProjectOptions = {}
): Promise<ProjectInspectResult> {
    const empty: ProjectInspectResult = {
        ok: false,
        targets: [],
        synchronizedFolders: [],
        packages: [],
        testTargets: [],
        schemes: [],
        hasExplicitSchemes: false,
        configurations: []
    };
    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return { ...empty, code: resolved.code, error: resolved.error };
    }
    const { root, bundlePath, projectFileRel, definitionPath, format } = resolved.value;
    const contents = await fsp.readFile(definitionPath, 'utf8');
    const index = readProject(contents);
    if (typeof index === 'string') {
        return { ...empty, projectFile: projectFileRel, format, code: 'PROJECT_UNREADABLE', error: index };
    }

    const nativeTargets = parseNativeTargets(contents);
    const deps = parseTargetDependencies(contents);
    const pkgRefs = parseSwiftPackageReferences(contents);
    const pkgProducts = parseSwiftPackageProductDependencies(contents);
    const localFolders = findLocalPackageFolders(contents, root);
    const mappings = buildTargetMappings(root, contents, definitionPath);
    const mappingByTarget = new Map(mappings.map((m) => [m.targetName, m]));
    const configurations = projectConfigurationNames(contents);
    const allConfigs = parseBuildConfigurations(contents);

    const syncFoldersSet = new Set<string>();
    for (const { id } of index.objectsOfIsa('PBXFileSystemSynchronizedRootGroup')) {
        const folder = resolvedPath(index, id, root);
        if (folder) { syncFoldersSet.add(toPosixRel(root, canonicalPath(folder))); }
    }

    const targets: InspectedTarget[] = nativeTargets.map((target) => {
        const mapping = mappingByTarget.get(target.name);
        const targetSyncFolders = target.fileSystemSynchronizedGroupIds
            .map((syncId) => resolvedPath(index, syncId, root))
            .filter((folder): folder is string => folder !== undefined)
            .map((folder) => toPosixRel(root, canonicalPath(folder)));
        const targetConfigs = resolveConfigurationListId(contents, target.buildConfigurationListId)
            .map((cid) => allConfigs.get(cid)?.configurationName)
            .filter((name): name is string => typeof name === 'string');
        const productNames = target.packageProductDependencyIds
            .map((pid) => pkgProducts.get(pid)?.productName)
            .filter((name): name is string => typeof name === 'string' && name.length > 0);
        return {
            name: target.name,
            productName: target.productName,
            productType: target.productType,
            isTest: isTestTarget(target.productType),
            ...(mapping ? { folder: mapping.relativePath } : {}),
            synchronizedFolders: targetSyncFolders,
            dependencies: (deps.get(target.name) ?? []).map((d) => d.targetName),
            packageProducts: productNames,
            configurations: targetConfigs
        };
    });

    const packages: InspectedPackage[] = [];
    const seenLocal = new Set<string>();
    for (const ref of pkgRefs.values()) {
        if (ref.type === 'local') {
            if (ref.path) { seenLocal.add(path.resolve(root, ref.path)); }
            packages.push({ name: ref.name, type: 'local', path: ref.path });
        } else {
            packages.push({
                name: ref.name,
                type: 'remote',
                url: ref.url,
                ...(ref.requirement && Object.keys(ref.requirement).length > 0 ? { requirement: ref.requirement as Record<string, string> } : {})
            });
        }
    }
    for (const local of localFolders) {
        if (seenLocal.has(local.folder)) { continue; }
        packages.push({
            name: path.basename(local.folder),
            type: 'local',
            path: toPosixRel(root, local.folder)
        });
    }

    let username = '';
    try { username = os.userInfo().username; } catch { /* ignore */ }
    const schemeMap = readSchemeFiles(bundlePath, username);
    const schemes = [...schemeMap.keys()].sort();
    const testTargets = targets.filter((t) => t.isTest).map((t) => t.name);

    let buildSettings: Record<string, Record<string, string>> | undefined;
    const targetsToEvaluate = options.target
        ? nativeTargets.filter((t) => t.name === options.target)
        : (options.settingKeys && options.settingKeys.length > 0 ? nativeTargets : []);
    if (options.target && targetsToEvaluate.length === 0) {
        return {
            ...empty,
            projectFile: projectFileRel,
            format,
            targets,
            synchronizedFolders: [...syncFoldersSet].sort(),
            packages,
            testTargets,
            schemes,
            hasExplicitSchemes: schemes.length > 0,
            configurations,
            code: 'TARGET_NOT_FOUND',
            error: `Target "${options.target}" not found in ${projectFileRel}`
        };
    }

    if (options.configuration !== undefined) {
        const availableConfigs = new Set<string>(configurations);
        for (const target of targetsToEvaluate) {
            const inspected = targets.find((t) => t.name === target.name);
            for (const cfg of inspected?.configurations ?? []) { availableConfigs.add(cfg); }
        }
        if (!availableConfigs.has(options.configuration)) {
            return {
                ...empty,
                projectFile: projectFileRel,
                format,
                targets,
                synchronizedFolders: [...syncFoldersSet].sort(),
                packages,
                testTargets,
                schemes,
                hasExplicitSchemes: schemes.length > 0,
                configurations,
                code: 'CONFIGURATION_NOT_FOUND',
                error: `Configuration "${options.configuration}" not found in ${projectFileRel}`
            };
        }
    }

    if (targetsToEvaluate.length > 0) {
        const configName = options.configuration ?? (configurations.includes('Debug') ? 'Debug' : configurations[0] ?? 'Debug');
        const projectListId = stringValue(index.project?.buildConfigurationList) ?? '';
        const projectSettings = projectListId ? getBuildSettingsForTarget(contents, projectListId, configName) : null;
        const keys = options.settingKeys && options.settingKeys.length > 0
            ? [...options.settingKeys]
            : DEFAULT_INSPECT_SETTING_KEYS;
        buildSettings = {};
        for (const target of targetsToEvaluate) {
            const targetSettings = getBuildSettingsForTarget(contents, target.buildConfigurationListId, configName);
            // Omit PRODUCT_NAME from `known` so settings like `PRODUCT_NAME = $(TARGET_NAME)` expand from the project.
            const known = new Map<string, string>([
                ['SRCROOT', root],
                ['PROJECT_DIR', root],
                ['PROJECT_NAME', path.basename(bundlePath, '.xcodeproj')],
                ['TARGET_NAME', target.name],
                ['CONFIGURATION', configName]
            ]);
            const scope = new SettingScope(targetSettings, projectSettings, known);
            const evaluated: Record<string, string> = {};
            for (const key of keys) {
                const val = key === 'PRODUCT_NAME'
                    ? scope.scalar('PRODUCT_NAME', target.productName).text.trim()
                    : scope.value(key);
                if (val !== '') { evaluated[key] = val; }
            }
            buildSettings[target.name] = evaluated;
        }
    }

    return {
        ok: true,
        projectFile: projectFileRel,
        format,
        targets,
        synchronizedFolders: [...syncFoldersSet].sort(),
        packages,
        testTargets,
        schemes,
        hasExplicitSchemes: schemes.length > 0,
        configurations,
        ...(buildSettings !== undefined ? { buildSettings } : {})
    };
}

// ── Public API: whichTargets ─────────────────────────────────────────────────

export interface WhichTargetsOptions {
    projectFile?: string;
}

export async function whichTargets(
    workspacePath: string,
    filePaths: readonly string[],
    options: WhichTargetsOptions = {}
): Promise<WhichTargetsResult> {
    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return { ok: false, entries: [], code: resolved.code, error: resolved.error };
    }
    const { root, projectFileRel, definitionPath } = resolved.value;

    const canonicalInputs: string[] = [];
    for (const rawPath of filePaths) {
        const abs = path.isAbsolute(rawPath) ? rawPath : path.join(root, rawPath);
        let real: string;
        try {
            real = resolveRealPath(abs);
        } catch (error) {
            return { ok: false, projectFile: projectFileRel, entries: [], code: 'WORKSPACE_ESCAPE', error: (error as Error).message };
        }
        if (!isWithinRoot(root, real)) {
            return {
                ok: false,
                projectFile: projectFileRel,
                entries: [],
                code: 'WORKSPACE_ESCAPE',
                error: `Path "${rawPath}" resolves outside workspace (${root})`
            };
        }
        canonicalInputs.push(canonicalPath(real));
    }

    const contents = await fsp.readFile(definitionPath, 'utf8');
    const index = readProject(contents);
    if (typeof index === 'string') {
        return { ok: false, projectFile: projectFileRel, entries: [], code: 'PROJECT_UNREADABLE', error: index };
    }
    const mappings = canonicalTargetMappings(root, contents, definitionPath);
    const ctx = buildTargetMembershipContext(index, root);
    const entries = canonicalInputs.map((canonicalFile) => evaluatePathMembership(ctx, mappings, root, canonicalFile));
    return { ok: true, projectFile: projectFileRel, entries };
}

// ── Public API: addProjectFiles ──────────────────────────────────────────────

export interface AddProjectFilesOptions {
    projectFile?: string;
    target?: string;
    /** Optional override replacing the default plutil/xcprojformatter pre-validation step. */
    preValidate?: PreValidateHook;
}

function ensureGroupForDirectory(
    edit: NonNullable<ReturnType<typeof beginProjectEdit>>,
    root: string,
    targetDir: string
): string | undefined {
    const existing = groupForFolder(edit.index, targetDir, root, canonicalPath);
    if (existing) { return existing; }

    const segments: string[] = [];
    let probe = targetDir;
    let baseGroupId: string | undefined;
    for (;;) {
        const found = groupForFolder(edit.index, probe, root, canonicalPath);
        if (found) {
            baseGroupId = found;
            break;
        }
        if (probe === root) {
            baseGroupId = stringValue(edit.index.project?.mainGroup);
            break;
        }
        const parent = path.dirname(probe);
        if (parent === probe) { break; }
        segments.unshift(path.basename(probe));
        probe = parent;
    }
    if (!baseGroupId) { return undefined; }
    if (segments.length === 0) { return baseGroupId; }
    return addGroupPath(edit, baseGroupId, segments);
}

export async function addProjectFiles(
    workspacePath: string,
    filePaths: readonly string[],
    options: AddProjectFilesOptions = {}
): Promise<AddFilesResult> {
    const fail = (
        code: ProjectOpErrorCode,
        error: string,
        extra: Partial<AddFilesResult> = {}
    ): AddFilesResult => ({
        ok: false,
        changed: false,
        changes: [],
        validated: false,
        code,
        error,
        ...extra
    });

    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return fail(resolved.code, resolved.error);
    }
    const { root, bundlePath, projectFileRel, definitionPath, format } = resolved.value;

    const validatedInputs: Array<{
        canonical: string;
        relPath: string;
        kind: 'swift' | 'xcdatamodeld';
        dataModel?: NonNullable<Awaited<ReturnType<typeof readDataModelBundle>>>;
    }> = [];
    const seenInputs = new Set<string>();

    for (const rawPath of filePaths) {
        const abs = path.isAbsolute(rawPath) ? rawPath : path.join(root, rawPath);
        let real: string;
        try {
            real = resolveRealPath(abs);
        } catch (error) {
            return fail('WORKSPACE_ESCAPE', (error as Error).message, { projectFile: projectFileRel, format });
        }
        if (!isWithinRoot(root, real)) {
            return fail('WORKSPACE_ESCAPE', `Path "${rawPath}" resolves outside workspace (${root})`, {
                projectFile: projectFileRel,
                format
            });
        }
        const canonical = canonicalPath(real);
        if (seenInputs.has(canonical)) { continue; }
        seenInputs.add(canonical);

        let stat: fs.Stats;
        try {
            stat = await fsp.stat(canonical);
        } catch {
            return fail('FILE_NOT_FOUND', `File not found on disk: ${rawPath}`, { projectFile: projectFileRel, format });
        }

        const lower = canonical.toLowerCase();
        if (lower.endsWith('.swift') && stat.isFile()) {
            validatedInputs.push({ canonical, relPath: toPosixRel(root, canonical), kind: 'swift' });
        } else if (lower.endsWith(DATA_MODEL_EXT) && stat.isDirectory()) {
            const bundle = await readDataModelBundle(canonical, () => undefined);
            if (!bundle) {
                return fail(
                    'EMPTY_DATA_MODEL',
                    `Core Data model bundle "${toPosixRel(root, canonical)}" contains no .xcdatamodel version directory`,
                    { projectFile: projectFileRel, format }
                );
            }
            validatedInputs.push({ canonical, relPath: toPosixRel(root, canonical), kind: 'xcdatamodeld', dataModel: bundle });
        } else {
            return fail(
                'UNSUPPORTED_FILE_TYPE',
                `Unsupported file type for "${rawPath}": only .swift files and .xcdatamodeld bundles are supported`,
                { projectFile: projectFileRel, format }
            );
        }
    }

    return enqueueWrite(async (): Promise<AddFilesResult> => {
        const originalText = await readDefinitionFileSafe(definitionPath);
        if (originalText === null) {
            return fail('WRITE_DECLINED', `Project definition file disappeared before edit: ${projectFileRel}`, {
                projectFile: projectFileRel,
                format
            });
        }
        let currentText = originalText;
        const changes: AddFileChange[] = [];
        const declineReasons: string[] = [];
        const recordDecline = (msg: string): void => { declineReasons.push(msg); };

        const initialIndex = readProject(currentText);
        if (typeof initialIndex === 'string') {
            return fail('PROJECT_UNREADABLE', initialIndex, { projectFile: projectFileRel, format });
        }
        const initialCtx = buildTargetMembershipContext(initialIndex, root);
        if (options.target !== undefined) {
            const foundTarget = initialCtx.nativeTargets.find((t) => t.name === options.target);
            if (!foundTarget) {
                return fail(
                    'TARGET_NOT_FOUND',
                    `Target "${options.target}" not found in ${projectFileRel}`,
                    { projectFile: projectFileRel, format }
                );
            }
        }

        for (const item of validatedInputs) {
            const index = readProject(currentText);
            if (typeof index === 'string') {
                return fail('PROJECT_UNREADABLE', index, { projectFile: projectFileRel, format });
            }
            const mappings = canonicalTargetMappings(root, currentText, definitionPath);
            const ctx = buildTargetMembershipContext(index, root);
            const membership = evaluatePathMembership(ctx, mappings, root, item.canonical);
            const explicitRef = ctx.explicitByCanonical.get(item.canonical);

            // Synchronized folder handling: never add duplicate explicit references.
            if (membership.synchronizedFolder !== undefined) {
                if (options.target === undefined) {
                    if (membership.targets.length > 0) {
                        changes.push({
                            path: item.relPath,
                            kind: item.kind,
                            action: 'synchronized-folder',
                            targets: membership.targets
                        });
                        continue;
                    }
                    return fail(
                        'NO_TARGET_MAPPING',
                        `"${item.relPath}" is inside synchronized folder "${membership.synchronizedFolder}" but excluded from all targets`,
                        { projectFile: projectFileRel, format }
                    );
                }
                if (membership.targets.includes(options.target)) {
                    changes.push({
                        path: item.relPath,
                        kind: item.kind,
                        action: explicitRef && explicitRef.sourcesTargets.includes(options.target) ? 'already-registered' : 'synchronized-folder',
                        targets: membership.targets
                    });
                    continue;
                }
                return fail(
                    'ALREADY_REGISTERED_DIFFERENT_TARGET',
                    `"${item.relPath}" is managed by synchronized folder "${membership.synchronizedFolder}" (${membership.targets.join(', ') || 'excluded'}) and cannot be attached to target "${options.target}" without editing synchronized exceptions`,
                    { projectFile: projectFileRel, format }
                );
            }

            if (explicitRef) {
                const desiredTarget = options.target ?? findMappingForFile(item.canonical, mappings)?.targetName;
                if (desiredTarget !== undefined && explicitRef.sourcesTargets.includes(desiredTarget)) {
                    changes.push({
                        path: item.relPath,
                        kind: item.kind,
                        action: 'already-registered',
                        targets: explicitRef.sourcesTargets
                    });
                    continue;
                }
                if (options.target === undefined && explicitRef.sourcesTargets.length > 0) {
                    changes.push({
                        path: item.relPath,
                        kind: item.kind,
                        action: 'already-registered',
                        targets: explicitRef.sourcesTargets
                    });
                    continue;
                }
                return fail(
                    'ALREADY_REGISTERED_DIFFERENT_TARGET',
                    `"${item.relPath}" already has a project reference (targets: ${explicitRef.sourcesTargets.join(', ') || 'none'}); attaching an existing reference to target "${desiredTarget ?? options.target ?? 'unknown'}" is not supported yet`,
                    { projectFile: projectFileRel, format }
                );
            }

            const mapping = findMappingForFile(item.canonical, mappings);
            const targetName = options.target ?? mapping?.targetName;
            if (!targetName) {
                return fail(
                    'NO_TARGET_MAPPING',
                    `No target folder matches "${item.relPath}"; specify target explicitly`,
                    { projectFile: projectFileRel, format }
                );
            }
            const phases = parseBuildPhaseIds(currentText, targetName);
            if (!phases.sourcesBuildPhaseId) {
                return fail('TARGET_NOT_FOUND', `Target "${targetName}" has no Sources build phase`, {
                    projectFile: projectFileRel,
                    format
                });
            }

            const parentDir = path.dirname(item.canonical);
            const fileName = path.basename(item.canonical);

            if (item.kind === 'swift') {
                const edit = beginProjectEdit(currentText, recordDecline);
                if (!edit) {
                    return fail('WRITE_DECLINED', declineReasons[0] ?? 'Could not begin project edit session', {
                        projectFile: projectFileRel,
                        format
                    });
                }
                let addedId: string | undefined;
                beginChange(edit);
                const groupId = ensureGroupForDirectory(edit, root, parentDir);
                if (groupId) {
                    addedId = addSwiftFile(edit, fileName, groupId, phases.sourcesBuildPhaseId);
                }
                const landed = endChange(edit);
                const declined = editDeclined(edit);
                if (!groupId || !landed || addedId === undefined || declined !== undefined) {
                    return fail(
                        'WRITE_DECLINED',
                        declined ?? declineReasons[0] ?? `Could not add "${item.relPath}" to ${projectFileRel}`,
                        { projectFile: projectFileRel, format }
                    );
                }
                currentText = projectEditText(edit);
                changes.push({ path: item.relPath, kind: 'swift', action: 'added', targets: [targetName] });
            } else {
                let groupId = groupForFolder(index, parentDir, root, canonicalPath);
                if (!groupId) {
                    const edit = beginProjectEdit(currentText, recordDecline);
                    if (!edit) {
                        return fail('WRITE_DECLINED', declineReasons[0] ?? 'Could not begin project edit session for data model group', {
                            projectFile: projectFileRel,
                            format
                        });
                    }
                    beginChange(edit);
                    groupId = ensureGroupForDirectory(edit, root, parentDir);
                    const landed = endChange(edit);
                    const declined = editDeclined(edit);
                    if (!groupId || !landed || declined !== undefined) {
                        return fail(
                            'WRITE_DECLINED',
                            declined ?? declineReasons[0] ?? `Could not create group for "${item.relPath}"`,
                            { projectFile: projectFileRel, format }
                        );
                    }
                    currentText = projectEditText(edit);
                    const refreshedIndex = readProject(currentText);
                    if (typeof refreshedIndex === 'string') {
                        return fail('PROJECT_UNREADABLE', refreshedIndex, { projectFile: projectFileRel, format });
                    }
                    groupId = groupForFolder(refreshedIndex, parentDir, root, canonicalPath);
                    if (!groupId) {
                        return fail('WRITE_DECLINED', `Created group for "${item.relPath}" could not be resolved`, {
                            projectFile: projectFileRel,
                            format
                        });
                    }
                }
                const bundle = item.dataModel!;
                const nextText = addDataModelToPbxproj(
                    currentText,
                    bundle.name,
                    bundle.versionNames,
                    bundle.currentVersionName,
                    groupId,
                    phases.sourcesBuildPhaseId,
                    recordDecline
                );
                if (nextText === null || nextText === currentText) {
                    return fail(
                        'WRITE_DECLINED',
                        declineReasons[0] ?? `Could not register Core Data model "${item.relPath}"`,
                        { projectFile: projectFileRel, format }
                    );
                }
                currentText = nextText;
                changes.push({ path: item.relPath, kind: 'xcdatamodeld', action: 'added', targets: [targetName] });
            }
        }

        if (currentText === originalText) {
            return { ok: true, projectFile: projectFileRel, format, changed: false, changes, validated: true };
        }

        const validation = await preValidateProjectText(format, currentText, options.preValidate);
        if (!validation.ok) {
            return fail(
                'VALIDATION_FAILED',
                validation.errors.join('; ') || 'Edited project text failed pre-validation',
                { projectFile: projectFileRel, format }
            );
        }

        const writeErrors: string[] = [];
        const wrote = await writeProjectFile(bundlePath, format, currentText, (msg) => { writeErrors.push(msg); });
        if (!wrote) {
            return fail('WRITE_DECLINED', writeErrors[0] ?? 'Project file could not be written', {
                projectFile: projectFileRel,
                format
            });
        }

        return { ok: true, projectFile: projectFileRel, format, changed: true, changes, validated: true };
    });
}

// ── Public API: setProjectBuildSetting ───────────────────────────────────────

export interface SetProjectBuildSettingOptions {
    projectFile?: string;
    /** Target name; omitted updates project-level build settings. */
    target?: string;
    /** Configuration name (e.g., "Debug"); omitted updates every configuration in the scope. */
    configuration?: string;
    key: string;
    value: string;
    /** Must only be set after explicit human confirmation; headless calls leave false/undefined. */
    allowSensitive?: boolean;
    /** Optional override replacing the default plutil/xcprojformatter pre-validation step. */
    preValidate?: PreValidateHook;
}

export async function setProjectBuildSetting(
    workspacePath: string,
    options: SetProjectBuildSettingOptions
): Promise<SetBuildSettingResult> {
    const fail = (
        code: ProjectOpErrorCode,
        error: string,
        extra: Partial<SetBuildSettingResult> = {}
    ): SetBuildSettingResult => ({
        ok: false,
        changed: false,
        changes: [],
        validated: false,
        code,
        error,
        ...extra
    });

    if (!PLAIN_SETTING_KEY.test(options.key)) {
        return fail(
            'INVALID_SETTING_KEY',
            `Invalid build setting key "${options.key}": must be a plain identifier matching /^[A-Za-z_][A-Za-z0-9_]*$/ (conditional [sdk=...] keys are not supported)`
        );
    }

    if (isSensitiveBuildSetting(options.key) && options.allowSensitive !== true) {
        return fail(
            'SENSITIVE_SETTING_REQUIRES_CONFIRMATION',
            `Build setting "${options.key}" modifies signing, team, entitlements, or sandbox policy and requires explicit human confirmation`
        );
    }

    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return fail(resolved.code, resolved.error);
    }
    const { bundlePath, projectFileRel, definitionPath, format } = resolved.value;

    return enqueueWrite(async (): Promise<SetBuildSettingResult> => {
        const originalText = await readDefinitionFileSafe(definitionPath);
        if (originalText === null) {
            return fail('WRITE_DECLINED', `Project definition file disappeared before edit: ${projectFileRel}`, {
                projectFile: projectFileRel,
                format
            });
        }
        const index = readProject(originalText);
        if (typeof index === 'string') {
            return fail('PROJECT_UNREADABLE', index, { projectFile: projectFileRel, format });
        }

        let configListId: string | undefined;
        let scope: 'project' | 'target' = 'project';
        if (options.target !== undefined) {
            scope = 'target';
            const target = parseNativeTargets(originalText).find((t) => t.name === options.target);
            if (!target || !target.buildConfigurationListId) {
                return fail('TARGET_NOT_FOUND', `Target "${options.target}" not found in ${projectFileRel}`, {
                    projectFile: projectFileRel,
                    format
                });
            }
            configListId = target.buildConfigurationListId;
        } else {
            configListId = stringValue(index.project?.buildConfigurationList);
            if (!configListId) {
                return fail('CONFIGURATION_NOT_FOUND', `Project has no buildConfigurationList in ${projectFileRel}`, {
                    projectFile: projectFileRel,
                    format
                });
            }
        }

        const allConfigs = parseBuildConfigurations(originalText);
        const configIds = resolveConfigurationListId(originalText, configListId);
        const matchingConfigs = configIds
            .map((id) => ({ id, settings: allConfigs.get(id) }))
            .filter((entry): entry is { id: string; settings: NonNullable<typeof entry.settings> } => entry.settings !== undefined)
            .filter((entry) => options.configuration === undefined || entry.settings.configurationName === options.configuration);

        if (matchingConfigs.length === 0) {
            return fail(
                'CONFIGURATION_NOT_FOUND',
                options.configuration
                    ? `Configuration "${options.configuration}" not found for ${options.target ? `target "${options.target}"` : 'project'}`
                    : `No build configurations found for ${options.target ? `target "${options.target}"` : 'project'}`,
                { projectFile: projectFileRel, format }
            );
        }

        let candidateText = originalText;
        let declinedReason: string | undefined;
        const changes: BuildSettingChange[] = [];

        for (const { id: configId, settings } of matchingConfigs) {
            if (format === 'pbxproj' && !locateDictionary(candidateText, configId, 'buildSettings')) {
                return fail(
                    'WRITE_DECLINED',
                    `Configuration "${settings.configurationName}" (${configId}) has no buildSettings dictionary`,
                    { projectFile: projectFileRel, format }
                );
            }
            const before = own(settings.raw, options.key) ?? null;
            candidateText = updateBuildSetting(candidateText, configId, options.key, options.value, (reason) => {
                declinedReason ??= reason;
            });
            if (declinedReason !== undefined) {
                return fail('WRITE_DECLINED', declinedReason, { projectFile: projectFileRel, format });
            }
            changes.push({
                scope,
                ...(options.target !== undefined ? { target: options.target } : {}),
                configuration: settings.configurationName,
                key: options.key,
                before,
                after: options.value
            });
        }

        if (candidateText === originalText) {
            return { ok: true, projectFile: projectFileRel, format, changed: false, changes, validated: true };
        }

        const validation = await preValidateProjectText(format, candidateText, options.preValidate);
        if (!validation.ok) {
            return fail(
                'VALIDATION_FAILED',
                validation.errors.join('; ') || 'Edited project text failed pre-validation',
                { projectFile: projectFileRel, format }
            );
        }

        const writeErrors: string[] = [];
        const wrote = await writeProjectFile(bundlePath, format, candidateText, (msg) => { writeErrors.push(msg); });
        if (!wrote) {
            return fail('WRITE_DECLINED', writeErrors[0] ?? 'Project file could not be written', {
                projectFile: projectFileRel,
                format
            });
        }

        return { ok: true, projectFile: projectFileRel, format, changed: true, changes, validated: true };
    });
}

// ── Public API: syncProjectFiles ─────────────────────────────────────────────

export interface SyncProjectFilesOptions {
    projectFile?: string;
    pruneMissing?: boolean;
}

export async function syncProjectFiles(
    workspacePath: string,
    options: SyncProjectFilesOptions = {}
): Promise<ProjectSyncResult> {
    const emptyCounts = {
        swift: { added: 0, rehomed: 0, repointed: 0, caseFixed: 0, staleFound: 0, removed: 0 },
        dataModels: { added: 0, updated: 0, removed: 0 }
    };
    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return { ok: false, changed: false, ...emptyCounts, changes: [], code: resolved.code, error: resolved.error };
    }
    const { root, bundlePath, projectFileRel, definitionPath, format } = resolved.value;

    const initialContents = await readDefinitionFileSafe(definitionPath);
    if (initialContents === null) {
        return {
            ok: false,
            projectFile: projectFileRel,
            format,
            changed: false,
            ...emptyCounts,
            changes: [],
            code: 'WRITE_DECLINED',
            error: `Project definition file disappeared before sync: ${projectFileRel}`
        };
    }
    const initialIndex = readProject(initialContents);
    if (typeof initialIndex === 'string') {
        return {
            ok: false,
            projectFile: projectFileRel,
            format,
            changed: false,
            ...emptyCounts,
            changes: [],
            code: 'PROJECT_UNREADABLE',
            error: initialIndex
        };
    }

    const changes: string[] = [];
    const log = (message: string): void => { changes.push(message); };
    let swiftRemoved = 0;

    const swift = await reconcileSwiftFiles(root, log, {
        projectFile: bundlePath,
        adds: true,
        confirmRemoval: options.pruneMissing === true ? async () => 'remove' : undefined,
        onRemoved: (count) => { swiftRemoved += count; }
    });
    // Wait for removeMissingSwiftEntries (queued on a second enqueueWrite) when pruneMissing is enabled.
    await swift.settled;

    const dataModels = await reconcileDataModels(root, log, {
        projectFile: bundlePath,
        adds: true,
        pruneMissing: options.pruneMissing === true
    });

    const changed =
        swift.added > 0 || swift.rehomed > 0 || swift.repointed > 0 || swift.caseFixed > 0 || swiftRemoved > 0
        || dataModels.added > 0 || dataModels.updated > 0 || dataModels.removed > 0;

    const declinedLine = changes.find((line) =>
        /wasn't written|left unchanged|left undone|couldn't be read|can't be read|holds no project\.pbxproj|holds both project\.pbxproj/i.test(line)
    );
    if (declinedLine) {
        return {
            ok: false,
            projectFile: projectFileRel,
            format,
            changed,
            swift: {
                added: swift.added,
                rehomed: swift.rehomed,
                repointed: swift.repointed,
                caseFixed: swift.caseFixed,
                staleFound: swift.asked,
                removed: swiftRemoved
            },
            dataModels: {
                added: dataModels.added,
                updated: dataModels.updated,
                removed: dataModels.removed
            },
            changes,
            code: 'WRITE_DECLINED',
            error: declinedLine
        };
    }

    return {
        ok: true,
        projectFile: projectFileRel,
        format,
        changed,
        swift: {
            added: swift.added,
            rehomed: swift.rehomed,
            repointed: swift.repointed,
            caseFixed: swift.caseFixed,
            staleFound: swift.asked,
            removed: swiftRemoved
        },
        dataModels: {
            added: dataModels.added,
            updated: dataModels.updated,
            removed: dataModels.removed
        },
        changes
    };
}

// ── Public API: validateProject ──────────────────────────────────────────────

export interface ValidateProjectOptions {
    projectFile?: string;
    /** Opt-in: runs `xcodebuild -list -json -project <bundle>` (slower; may trigger SPM resolution). Defaults to false. */
    checkXcodebuild?: boolean;
    signal?: AbortSignal;
}

const XCODEBUILD_LIST_MAX_BYTES = 16 * 1024 * 1024;
const XCODEBUILD_KILL_AFTER_MS = 500;

function runXcodebuildList(
    bundlePath: string,
    signal?: AbortSignal
): Promise<{ exitCode: number | null; stdout: string; stderr: string; cancelled: boolean; errorMessage?: string }> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve({ exitCode: null, stdout: '', stderr: '', cancelled: true });
            return;
        }
        const child = spawn('xcodebuild', ['-list', '-json', '-project', bundlePath], {
            env: process.env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let cancelled = false;
        let overflowed = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const signalGroup = (sig: NodeJS.Signals): void => {
            if (child.pid) {
                try {
                    process.kill(-child.pid, sig);
                    return;
                } catch { /* fall through */ }
            }
            try { child.kill(sig); } catch { /* already gone */ }
        };

        const terminateChild = (): void => {
            signalGroup('SIGTERM');
            if (!killTimer) {
                killTimer = setTimeout(() => signalGroup('SIGKILL'), XCODEBUILD_KILL_AFTER_MS);
                killTimer.unref();
            }
        };

        const onAbort = (): void => {
            cancelled = true;
            terminateChild();
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer) => {
            if (overflowed) { return; }
            if (stdoutBytes + chunk.length > XCODEBUILD_LIST_MAX_BYTES) {
                overflowed = true;
                terminateChild();
                return;
            }
            stdoutBytes += chunk.length;
            stdoutChunks.push(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (overflowed) { return; }
            if (stderrBytes + chunk.length > XCODEBUILD_LIST_MAX_BYTES) {
                overflowed = true;
                terminateChild();
                return;
            }
            stderrBytes += chunk.length;
            stderrChunks.push(chunk);
        });

        const done = (code: number | null, errorMessage?: string): void => {
            if (settled) { return; }
            settled = true;
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            signal?.removeEventListener('abort', onAbort);
            resolve({
                exitCode: code,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                cancelled,
                errorMessage: overflowed ? 'xcodebuild -list output exceeded buffer limit' : errorMessage
            });
        };
        child.on('close', (code) => done(code));
        child.on('error', (err) => done(null, err.message));
    });
}

export async function validateProject(
    workspacePath: string,
    options: ValidateProjectOptions = {}
): Promise<ProjectValidateResult> {
    const empty: ProjectValidateResult = {
        ok: false,
        parsed: false,
        lintOk: false,
        schemes: [],
        targets: [],
        warnings: [],
        errors: []
    };
    if (options.signal?.aborted) {
        return { ...empty, code: 'CANCELLED', error: 'Project validation was cancelled', errors: ['Project validation was cancelled'] };
    }
    const resolved = resolveWorkspaceProject(workspacePath, options.projectFile);
    if (!resolved.ok) {
        return { ...empty, code: resolved.code, error: resolved.error, errors: [resolved.error] };
    }
    const { bundlePath, projectFileRel, definitionPath, format } = resolved.value;

    const contents = await fsp.readFile(definitionPath, 'utf8');
    if (options.signal?.aborted) {
        return {
            ...empty,
            projectFile: projectFileRel,
            format,
            code: 'CANCELLED',
            error: 'Project validation was cancelled',
            errors: ['Project validation was cancelled']
        };
    }
    const pre = await preValidateProjectText(format, contents);
    if (!pre.ok) {
        return {
            ...empty,
            projectFile: projectFileRel,
            format,
            parsed: pre.parsed,
            lintOk: pre.lintOk,
            errors: pre.errors,
            code: 'VALIDATION_FAILED',
            error: pre.errors[0] ?? 'Project validation failed'
        };
    }

    const targets = parseNativeTargets(contents).map((t) => t.name);
    let username = '';
    try { username = os.userInfo().username; } catch { /* ignore */ }
    let schemes = [...readSchemeFiles(bundlePath, username).keys()].sort();
    const warnings: string[] = [];

    if (options.signal?.aborted) {
        return {
            ...empty,
            projectFile: projectFileRel,
            format,
            parsed: true,
            lintOk: true,
            schemes,
            targets,
            code: 'CANCELLED',
            error: 'Project validation was cancelled',
            errors: ['Project validation was cancelled']
        };
    }

    if (options.checkXcodebuild !== true) {
        return {
            ok: true,
            projectFile: projectFileRel,
            format,
            parsed: true,
            lintOk: true,
            schemes,
            targets,
            warnings,
            errors: []
        };
    }

    const run = await runXcodebuildList(bundlePath, options.signal);
    if (run.cancelled || options.signal?.aborted) {
        return {
            ...empty,
            projectFile: projectFileRel,
            format,
            parsed: true,
            lintOk: true,
            schemes,
            targets,
            code: 'CANCELLED',
            error: 'Project validation was cancelled',
            errors: ['Project validation was cancelled']
        };
    }
    if (run.exitCode === 0 && !run.errorMessage) {
        let listedTargets = targets;
        try {
            const parsed = JSON.parse(run.stdout) as { project?: { schemes?: string[]; targets?: string[] } };
            if (Array.isArray(parsed.project?.schemes)) { schemes = parsed.project.schemes; }
            if (Array.isArray(parsed.project?.targets)) { listedTargets = parsed.project.targets; }
        } catch { /* keep parsed targets/schemes */ }
        return {
            ok: true,
            projectFile: projectFileRel,
            format,
            parsed: true,
            lintOk: true,
            xcodebuildListOk: true,
            packageResolutionBlocked: false,
            schemes,
            targets: listedTargets,
            warnings,
            errors: []
        };
    }
    const combined = `${run.stderr || ''}\n${run.stdout || ''}\n${run.errorMessage || ''}`.trim();
    if (PACKAGE_RESOLUTION_ERROR_RE.test(combined)) {
        const matchedLine = combined.split('\n').find((line) => PACKAGE_RESOLUTION_ERROR_RE.test(line))?.trim()
            || combined.split('\n')[0];
        warnings.push(`xcodebuild -list could not resolve package dependencies (project syntax/format is valid): ${matchedLine}`);
        return {
            ok: true,
            projectFile: projectFileRel,
            format,
            parsed: true,
            lintOk: true,
            xcodebuildListOk: false,
            packageResolutionBlocked: true,
            schemes,
            targets,
            warnings,
            errors: []
        };
    }
    return {
        ok: false,
        projectFile: projectFileRel,
        format,
        parsed: true,
        lintOk: true,
        xcodebuildListOk: false,
        packageResolutionBlocked: false,
        schemes,
        targets,
        warnings,
        errors: [combined || 'xcodebuild -list failed'],
        code: 'VALIDATION_FAILED',
        error: combined.split('\n')[0] || 'xcodebuild -list failed'
    };
}
