import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import { promisify } from 'util';
import { execFile as execFileCallback, execFileSync } from 'child_process';
import * as os from 'os';

const execFile = promisify(execFileCallback);

import type {
    NativeTarget,
    TargetDefinition,
    TargetOutput,
    ProductDefinition,
    SwiftPackageProductDependency,
    SwiftPackageReference
} from './types/interfaces';
import { DEFAULT_SWIFT_VERSION } from './types/constants';
import { detectSwiftToolsVersion, detectMacOSVersion, isXcodeFirstLaunchNeeded, isXcodeFirstLaunchComplete } from './utils/version';
import { determineTargetPath } from './utils/path';
import { parseNativeTargets, isTestTarget, mapProductType, parseTargetDependencies, parseBuildPhaseIds } from './parsers/targets';
import { followsFolderRule, keptSources, targetLayout, usableFiles } from './generators/targetFiles';
import type { TargetLayout } from './generators/targetFiles';
import { readProject, resolvedPath } from './parsers/projectIndex';
import { findLocalPackageFolders, parseSwiftPackageReferences, parseSwiftPackageProductDependencies } from './parsers/packages';
import { getBuildSettingsForTarget, getProjectBuildSettings, resolveConfigurationListId, projectConfigurationNames, targetPlatforms } from './parsers/buildSettings';
import { parseDefaultLocalization, parseDeploymentTargets, parseExcludedFiles, parseSwiftVersion, usesSwiftPMObjectIds } from './parsers/project';
import { SWIFTPM_PROJECT_CHOICES_KEY, createSwiftPMProjects, swiftPMOwnedProjects } from './utils/swiftPMProject';
import type { SwiftPMProjectChoice, SwiftPMProjectDecision, SwiftPMProjectPrompt } from './utils/swiftPMProject';
import { parseLinkedFrameworksForTarget } from './parsers/frameworks';
import { parseResourcesForTarget, scanForUnhandledFiles } from './parsers/resources';
import { generateTargetSettings, effectiveSwiftMajor } from './generators/swiftSettings';
import { generateLinkerSettings } from './generators/linkerSettings';
import { buildPackageSwift, formatPackageDependencyEntry } from './generators/packageSwift';
import { listAvailableSimulators, replacementSimulator, listPhysicalDevices, devicectlInstall, checkDeviceReady, getMyMacDestination, listSimulatorAppProcesses, waitForNewSimulatorAppProcess } from './utils/simulator';
import { findDeviceSymbols, deviceSupportFolderName, prepareDeviceSupport, PrepareAbortedError } from './utils/deviceSupport';
import type { SimulatorAppQuery, SimulatorAppProcess, PhysicalDevice } from './utils/simulator';
import { getDestinationType, builtAppPath, buildConfigurationOf, configurationForProject, DEFAULT_BUILD_CONFIGURATION, decodeSchemeFolderName, derivedDataBasePath, derivedDataWorkspacePath, editorDerivedDataPath, indexPathForWorkspace, isLegacyDerivedDataRoot, schemeFolderName } from './utils/destination';
import { currentXcodeToolchain, detectXcodeToolchain, revealSimulator, canPrepareDeviceSupport, needsNewerXcodeForJSON } from './utils/xcodeToolchain';
import type { XcodeToolchain } from './utils/xcodeToolchain';
import {
    createDapAttachObserver,
    createDapLaunchObserver,
    formatXcodeVersion,
    runDestinationFromConfig,
    runsBasePath,
    runsPathForWorkspace,
    startRun,
} from './utils/runRecords';
import type { DapAttachObserver, DapLaunchObserver, RunRecordSession } from './utils/runRecords';
import {
    PROJECT_FILE_NAMES,
    describeResolution,
    findProjectBundle,
    resolveProjectFile,
    sameResolution,
    writeProjectFile
} from './utils/projectFile';
import type { ProjectFileFormat, ProjectFileResolution } from './utils/projectFile';
import { describeXcprojProblem } from './parsers/xcprojIndex';
import { classifyStop, pendingUserStopAfterRequest } from './utils/debugStops';
import type { PendingUserStop, StoppedEventBody } from './utils/debugStops';
import { agentGuidePrompt, agentGuideUrl } from './utils/agentGuide';
import { formatFailureContext, readSelectedRunForContext } from './utils/failureContext';
import { destinationBuildArguments, sameArguments, sourceKitLSPArguments, withoutDestinationArguments } from './utils/sourceKitLSP';
import {
    derivedSourcesBasePath,
    derivedSourcesHomeRelativePath,
    derivedSourcesPathForWorkspace,
    generateCoreDataClasses,
    pruneStaleDerivedSources,
    workspaceKey,
    writeWorkspaceMarker
} from './utils/coreDataCodegen';
import { removeUnusedWorkspaceTrees } from './utils/workspaceTrees';
import { XcodeBuildTaskProvider, TASK_TYPE } from './providers/taskProvider';
import type { ActiveLaunchAttachHandle } from './providers/taskProvider';
import { devicectlUninstallArgs, editorBuildCommandLine, editorListingCommandLine, lldbQuoted, simctlTerminateArgs, simctlUninstallArgs, simulatorInstallCommandLine } from './generators/buildTasks';
import { UserActivity } from './utils/userActivity';
import { productNameGuess, resolveProductName } from './utils/productName';
import { EXCLUSIONS_KEY, EXCLUSIONS_SECTION, EXCLUSIONS_STATE_KEY, SWIFT_EXTENSION_ID, planExclusions, planRemoval, wantedEntries } from './utils/swiftExtensionExclusions';
import { DISABLE_KEY, DISABLE_SETTING, SERVER_SECTION, SERVER_STATE_KEY, isTrackedByGit, planOnStart, planOnStop, stateOf, turnOffDialog, turnOffRefusal } from './utils/swiftExtensionServer';
import type { ServerOffPlan, ServerOffState } from './utils/swiftExtensionServer';
import type { ExclusionsPlan } from './utils/swiftExtensionExclusions';
import { XcodeDebugConfigProvider } from './providers/debugConfigProvider';
import { SidebarProvider, autoConfigureBuildTasks, promptXcodeFirstLaunch } from './providers/sidebarProvider';
import { XCTestController } from './providers/testController';
import type { LanguageSelection, LanguageSupport } from './providers/languageClient';
import { decideLanguageMode, deleteGeneratedManifest, FILE_BASED_SUPPORT, generatedPackageRemovalBlocked, OWN_SERVER_SUPPORT, probeLanguageToolchain, rootManifest } from './utils/languageMode';
import type { LanguageMode, LanguageModeDecision, LanguageToolchain } from './utils/languageMode';
import { updateBuildSetting } from './writers/projectEdit';
import { createSwiftFileWatcher, reconcileSwiftFiles } from './sync/swiftFileSync';
import { OPAQUE_DIR_EXTENSIONS, RECONCILE_SKIP_DIRS, canonicalPath, enqueueWrite, walkTargetDirectory } from './sync/pbxprojSync';
import { isPackageManifest, packageEventOf, packageFolders } from './utils/packageFolders';
import { createDataModelWatcher, reconcileDataModels } from './sync/dataModelSync';
import { SwiftFormatProvider } from './providers/swiftFormatProvider';
import { CodeQualityWebviewProvider } from './providers/codeQualityWebviewProvider';
import {
    resolveBundleIdForLaunch,
    parseBundleIdFromPbxproj,
    listInstalledSimulatorApps,
    uninstallSimulatorApp,
    readInfoPlistBundleId,
    getInstalledAppExecutableMtime,
    formatMtime,
    readInfoPlistDisplayNames,
    readInfoPlistExecutable,
    effectiveBundleId,
    counterpartBundleId,
    installableBundleIds,
    bundleIdsInEveryConfiguration,
    DEV_BUNDLE_ID_SUFFIX,
} from './utils/bundleId';
import type { BuildTaskConfig, DestinationType } from './types/interfaces';

import type { DeploymentTarget } from './types/interfaces';
import { DEFAULT_PLATFORM } from './types/constants';
import { startWorkspaceSocketServer } from './agent/socketBridge';
import type { WorkspaceSocketServer } from './agent/socketBridge';
import { createWindowToolBackend } from './agent/windowBridge';
import type { WindowBridgeHost } from './agent/windowBridge';
import { ensureLauncherShim } from './agent/launcher';
import { startCursorMcpRegistration } from './agent/cursorMcp';
import type { CursorMcpRegistrationHandle } from './agent/cursorMcp';
import { showConnectAgentPicker } from './agent/connectAgent';

// Required for SourceKit-LSP intellisense on iOS-only packages: its background
// index build runs `swift build` against the host platform, which fails to
// plan without macOS — leaving the user's target unindexed.
async function ensureMacOSPlatform(platforms: DeploymentTarget[]): Promise<DeploymentTarget[]> {
    const detectedVersion = await detectMacOSVersion();
    if (!detectedVersion) {
        return platforms;
    }
    const next = platforms.slice();
    const macIndex = next.findIndex(({ platform }) => platform === 'macOS');
    const macEntry: DeploymentTarget = { platform: 'macOS', version: detectedVersion };
    if (macIndex === -1) {
        next.push(macEntry);
    } else {
        next[macIndex] = macEntry;
    }
    return next;
}

function formatProductType(productType: string): string {
    if (productType.includes('unit-test')) { return 'Unit Tests'; }
    if (productType.includes('ui-testing')) { return 'UI Tests'; }
    if (productType.includes('.test')) { return 'Tests'; }
    if (productType.includes('.application')) { return 'Application'; }
    if (productType.includes('.framework')) { return 'Framework'; }
    if (productType.includes('.library')) { return 'Library'; }
    if (productType.includes('.app-extension')) { return 'App Extension'; }
    if (productType.includes('.widget-extension')) { return 'Widget Extension'; }
    return '';
}

function currentDestinationType(workspaceState: vscode.Memento): DestinationType {
    const config = workspaceState.get<BuildTaskConfig>('buildTaskConfig');
    return config ? getDestinationType(config) : 'simulator';
}

/** Global state: the user asked not to be told again that the Swift extension isn't there. */
const SWIFT_EXTENSION_NOTICE_KEY = 'swiftExtensionNoticeDismissed';
/** Says once per window that package mode has no language server without the Swift extension; set at activation, where the global state is. */
let noteSwiftExtensionMissing: () => void = () => undefined;
/** Removes the entries with which VSXcode kept the Swift extension off the workspace's packages; set at activation, where the workspace state is. */
let removeSwiftExclusionsFor: (logger: (message: string) => void) => Promise<void> = async () => undefined;
let swiftServerOffSaid = false;
/** In package mode the Swift extension's server is the only one: says once per window when a setting still turns it off. */
function noteSwiftServerOff(logger: (message: string) => void): void {
    if (swiftServerOffSaid || !vscode.extensions.getExtension(SWIFT_EXTENSION_ID)) { return; }
    if (vscode.workspace.getConfiguration(SERVER_SECTION).get<boolean>(DISABLE_KEY) === true) {
        swiftServerOffSaid = true;
        logger(`[sourcekit-lsp] ${DISABLE_SETTING} is on for this workspace: the Swift extension's language server is off, so this window has no language server`);
    }
}
/** Workspace state: the notice about a kept manifest was shown in this workspace. */
const KEPT_MANIFEST_NOTICE_KEY = 'keptManifestNoticeShown';
/** Says that the root's manifest is kept: once per window in the log, once per workspace in a notice; set at activation, where the workspace state is. */
let noteManifestKept: () => void = () => undefined;

/**
 * A root `Package.swift` without VSXcode's marker, which only a Generate command replaces; not a SwiftPM-generated
 * project's, whose own dialog backs it up. An unread project counts as ordinary, so nothing is written over it.
 */
function keepsRootManifest(rootPath: string, projectContents: string | undefined): boolean {
    return rootManifest(rootPath) === 'own' && !(projectContents !== undefined && usesSwiftPMObjectIds(projectContents));
}

/** In package mode, true (and noted) over a kept manifest: the block breaks the Swift extension's builds of another package. */
function settingsWaitForManifest(rootPath: string, projectContents: string | undefined): boolean {
    if (languageMode !== 'package' || !keepsRootManifest(rootPath, projectContents)) {
        return false;
    }
    noteManifestKept();
    return true;
}

/** SourceKit-LSP reads its arguments only at launch; not awaited, since stopping the old server can take seconds. */
function restartSourceKitLSP(logger: (message: string) => void): void {
    logger('[sourcekit-lsp] destination arguments changed; restarting the language server');
    vscode.commands.executeCommand('swift.restartLSPServer').then(undefined, (error) => {
        const message = (error as { message?: string }).message || String(error);
        logger(`[sourcekit-lsp] restart failed: ${message}`);
    });
}

/** `in-memory`: VSXcode's own server and client serve the workspace and package mode's automatic writes are off; entered only at activation. */
let languageMode: LanguageMode = 'package';
/** Set while the generated package is removed: a generation finding no Package.swift would write it and the settings block anew. */
let packageWritesStopped = false;
/** The in-memory support, running or starting, stopped on close; yields nothing after a failed start, undefined while none was begun. */
let languageSupport: Promise<LanguageSupport | undefined> | undefined;
/** Settled handle of `languageSupport` for synchronous availability checks. */
let resolvedLanguageSupport: LanguageSupport | undefined;
/** Active local Unix-socket server promise for MCP/CLI window routing; disposed on deactivate(). */
let windowSocketStart: Promise<WorkspaceSocketServer | undefined> | undefined;
/** Settled handle of `windowSocketStart` so deactivate() can abort in-flight RPCs synchronously before run cleanup. */
let resolvedWindowSocket: WorkspaceSocketServer | undefined;
/** Counts socket server starts and deactivation so an in-flight listen() that settles late disposes immediately. */
let windowSocketGeneration = 0;
let cursorMcpHandle: CursorMcpRegistrationHandle | undefined;
/** Counts Cursor MCP starts and deactivation so an in-flight start cancels cleanly on close. */
let cursorMcpGeneration = 0;
/** Counts the starts of the language support and what ends them (a leave, the window's end): only the latest decides. */
let supportGeneration = 0;
/** Set once the window closes: no start begins after. */
let windowClosing = false;
/** The stop of a mode that was left, while it runs: the window's end waits for it too. */
let stopping: Promise<void> | undefined;
/** Not a subscription: VS Code disposes those without awaiting `deactivate()`, and a closed channel throws on every line. */
let outputChannel: vscode.OutputChannel | undefined;
/** Resolves once activation's setup has decided the language mode, or has ended without managing the workspace. */
let settleLanguageMode: () => void = () => undefined;
const languageModeSettled = new Promise<void>((resolve) => { settleLanguageMode = resolve; });
/** Begins the start when none was begun and a selection is stored; a no-op until activation, finding nothing selected, arms it. */
let beginLanguageSupportLater: () => void = () => undefined;
/** The builds and test runs the user has under way; the in-memory language support listens to it. */
const userActivity = new UserActivity();

/** Loaded when the in-memory mode is asked for: a window in package mode loads neither the client nor the build server. */
function languageClientModule(): typeof import('./providers/languageClient') {
    return require('./providers/languageClient') as typeof import('./providers/languageClient');
}

/**
 * In in-memory mode, has the build graph computed again and handed to the build server. The request goes to the
 * support the latest start yields, so one made while a start is under way runs as soon as that start resolves; after
 * a start that failed it does nothing, and only the restart command or Clean DerivedData starts again.
 */
function refreshLanguageSupport(reason: string): void {
    if (languageMode !== 'in-memory') {
        return;
    }
    if (languageSupport) {
        void languageSupport.then((running) => running?.refresh(reason));
    } else {
        // What stores a selection asks for a refresh right after: where none was there at activation, the start begins here.
        beginLanguageSupportLater();
    }
}

/**
 * Point SourceKit-LSP at the destination's SDK so the editor type-checks the `#if targetEnvironment(simulator)`
 * side the build compiles; macOS (or no iOS platform) drops the arguments so SwiftPM uses the host SDK.
 * Not `serverArguments`: changing it prompts, and it is machine-scoped in newer Swift extensions.
 */
async function configureSourceKitLSP(dest: DestinationType, platforms: DeploymentTarget[], logger: (message: string) => void): Promise<void> {
    if (languageMode === 'in-memory' || packageWritesStopped) {
        // No settings are written in this mode: a changed selection refreshes the build graph where it is stored.
        return;
    }
    if (!vscode.extensions.getExtension(SWIFT_EXTENSION_ID)) {
        // Not installed, or disabled: nothing reads these settings, and VS Code refuses to write one no extension registers.
        noteSwiftExtensionMissing();
        return;
    }
    let block: string[] | undefined;
    const iosPlatform = platforms.find((p) => p.platform === 'iOS');
    if (dest !== 'mac' && iosPlatform) {
        try {
            const cp = await import('child_process');
            const developerDir = cp.execSync('xcode-select -p', { encoding: 'utf8' }).trim();
            block = sourceKitLSPArguments(dest, developerDir, iosPlatform.version);
        } catch {
            vscode.window.showWarningMessage(
                'Could not configure SourceKit-LSP: xcode-select failed. Run "xcode-select --install" in Terminal to install command-line tools.'
            );
            return;
        }
    }
    if (packageWritesStopped) {
        // Removed meanwhile: a pick's pass is on no generation chain that the removal waits for.
        return;
    }

    // Only changed values are written: rewriting one would restart the server for nothing, and removing
    // a setting that isn't present still creates an empty .vscode/settings.json.
    let changed = false;
    const write = async (section: string, key: string, value: string[] | undefined): Promise<boolean> => {
        if (packageWritesStopped) {
            // The generated package is being removed: what it would write here goes with it.
            return false;
        }
        try {
            await vscode.workspace.getConfiguration(section).update(key, value, vscode.ConfigurationTarget.Workspace);
            changed = true;
            return true;
        } catch (error) {
            const message = (error as { message?: string }).message || String(error);
            logger(`[sourcekit-lsp] could not write ${section}.${key}: ${message}`);
            return false;
        }
    };

    const build = vscode.workspace.getConfiguration('swift').inspect<unknown>('buildArguments');
    const nextBuild = destinationBuildArguments(build?.workspaceValue, build?.globalValue, block);
    if (nextBuild === null) {
        logger('[sourcekit-lsp] the workspace swift.buildArguments is not a list of strings; leaving it alone');
    } else if (!sameArguments(build?.workspaceValue, nextBuild) && !(await write('swift', 'buildArguments', nextBuild)) && !packageWritesStopped) {
        vscode.window.showWarningMessage('Could not configure SourceKit-LSP: VSXcode could not write swift.buildArguments to the workspace settings.');
    }

    // Move out the block earlier versions wrote to serverArguments; a write fails once the setting is machine-scoped.
    const server = vscode.workspace.getConfiguration('swift.sourcekit-lsp').inspect<unknown>('serverArguments')?.workspaceValue;
    const serverOwn = withoutDestinationArguments(server);
    if (Array.isArray(server) && serverOwn !== null && serverOwn.length < server.length) {
        await write('swift.sourcekit-lsp', 'serverArguments', serverOwn.length > 0 ? serverOwn : undefined);
    }

    // After the arguments: what VSXcode wrote in in-memory mode (entries, the server turned off) would take files from
    // this server, the only one here. Removing an entry restarts nothing, so the restart follows the arguments alone.
    if (packageWritesStopped) {
        return;
    }
    await removeSwiftExclusionsFor(logger);
    noteSwiftServerOff(logger);
    if (changed) {
        restartSourceKitLSP(logger);
    }
}

// ── The project's definition file ─────────────────────────

/** How long a bundle must hold both definition files before VSXcode says so: Xcode's format switch passes through that state. */
const BOTH_FILES_RECHECK_MS = 1000;
const bothFilesShown = new Set<string>();
const bothFilesPending = new Set<string>();

/** Shows Xcode's refusal of a bundle holding both definition files, once per bundle per session, if it outlasts the re-check. */
function reportBothDefinitionFiles(bundlePath: string): void {
    const key = path.resolve(bundlePath);
    if (bothFilesShown.has(key) || bothFilesPending.has(key)) { return; }
    bothFilesPending.add(key);
    setTimeout(() => {
        bothFilesPending.delete(key);
        const resolution = resolveProjectFile(bundlePath);
        if (!('error' in resolution) || resolution.error !== 'both') { return; }
        bothFilesShown.add(key);
        const bundle = path.basename(bundlePath);
        void vscode.window.showErrorMessage(
            `The project “${bundle}” has multiple project definition files, and is invalid. Only one of “${bundle}/${PROJECT_FILE_NAMES.xcproj}” or “${bundle}/${PROJECT_FILE_NAMES.pbxproj}” should exist. Remove the obsolete file and reopen the project.`
        );
    }, BOTH_FILES_RECHECK_MS);
}

/** The definition file to read in a project bundle; throws, in words, while there is none or there are two. */
function definitionFileOf(bundlePath: string): { path: string; format: ProjectFileFormat } {
    const resolution = resolveProjectFile(bundlePath);
    if ('error' in resolution) {
        if (resolution.error === 'both') { reportBothDefinitionFiles(bundlePath); }
        throw new Error(describeResolution(bundlePath, resolution));
    }
    return resolution;
}

/** The definition file's path for readers that fall back when the project can't be read: undefined instead of an error. */
function definitionFileIfAny(bundlePath: string): string | undefined {
    try {
        return definitionFileOf(bundlePath).path;
    } catch {
        return undefined;
    }
}

/** An error for a project that yielded no targets, saying why Xcode would refuse it when it is a JSON file Xcode can't read. */
function noTargetsError(message: string, projectFile: { path: string; format: ProjectFileFormat }, contents: string): Error {
    const problem = projectFile.format === 'xcproj' ? describeXcprojProblem(contents) : undefined;
    return new Error(problem ? `${message} Xcode can't read ${path.basename(projectFile.path)}: ${problem}.` : message);
}

/** The bundle VSXcode works on: the configured project, else the first `.xcodeproj` in the workspace root. */
function workspaceProjectBundle(workspaceState: vscode.Memento): string | undefined {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { return undefined; }
    const configured = workspaceState.get<BuildTaskConfig>('buildTaskConfig')?.projectFile;
    return configured ? path.join(root, configured) : findProjectBundle(root) ?? undefined;
}

let newerXcodeWarned = false;

/** Warns once per session when the project is in the JSON format and the selected Xcode, older than 27, can't open it. */
function warnIfXcodeCantOpenJSON(bundlePath: string | undefined, toolchain: XcodeToolchain, log: (message: string) => void): void {
    if (newerXcodeWarned || !bundlePath || !toolchain.version || !needsNewerXcodeForJSON(toolchain)) { return; }
    const resolution = resolveProjectFile(bundlePath);
    if ('error' in resolution || resolution.format !== 'xcproj') { return; }
    newerXcodeWarned = true;
    const bundle = path.basename(bundlePath);
    const version = `${toolchain.version.major}.${toolchain.version.minor}`;
    log(`[xcode] ${bundle} is in the JSON project format, which Xcode ${version} can't open`);
    void vscode.window.showWarningMessage(
        `${bundle} uses Xcode's JSON project format (${PROJECT_FILE_NAMES.xcproj}), which needs Xcode 27 or later, and the selected Xcode is ${version}. Builds will fail until a newer Xcode is selected with xcode-select.`
    );
}

/**
 * Reconfigure SourceKit-LSP to match the config's destination without
 * regenerating Package.swift.
 */
async function reconfigureSourceKitLSP(projectRoot: string, config: BuildTaskConfig, logger: (message: string) => void): Promise<void> {
    const dest = getDestinationType(config);
    // The iOS branch needs the deployment version for the triple. A root manifest without VSXcode's marker needs the
    // project for any destination: whether it is SwiftPM-generated decides whether that manifest is kept.
    const unmarked = languageMode === 'package' && rootManifest(projectRoot) === 'own';
    let contents: string | undefined;
    if (dest !== 'mac' || unmarked) {
        try {
            contents = await fsp.readFile(definitionFileOf(path.join(projectRoot, config.projectFile)).path, 'utf8');
        } catch { /* ignore — configureSourceKitLSP clears when no iOS platform */ }
    }
    if (unmarked && settingsWaitForManifest(projectRoot, contents)) {
        return;
    }
    let platforms: DeploymentTarget[] = [];
    if (dest !== 'mac' && contents !== undefined) {
        try {
            platforms = parseDeploymentTargets(contents);
        } catch { /* ignore, as above */ }
    }
    await configureSourceKitLSP(dest, platforms, logger);
}

// Serialized per workspace: momc is awaited between the pbxproj read and the Package.swift write, so concurrent runs would let a stale read win.
const packageGenerationChains = new Map<string, Promise<void>>();

interface GenerationOptions {
    /** Settles a SwiftPM-generated project before a Generate command writes anything. */
    swiftPMChoice?: (projectFile: string) => Promise<SwiftPMProjectDecision>;
    /** Checked when the run starts, after any run queued ahead of it; false skips the run. */
    onlyIf?: () => boolean;
    /** Called once VSXcode's manifest is to be in the root (approved, or already up to date); true when the window left in-memory mode for it. */
    packageModeFrom?: () => Promise<boolean>;
}

function generatePackageSwift(rootPath: string, configurationName: string = 'Debug', silent: boolean = false, destinationType: DestinationType = 'simulator', logger: (message: string) => void = () => {}, options: GenerationOptions = {}): Promise<void> {
    const key = path.resolve(rootPath);
    const previous = packageGenerationChains.get(key) ?? Promise.resolve();
    const run = previous.then(() =>
        generatePackageSwiftSerialized(rootPath, configurationName, silent, destinationType, logger, options)
    );
    packageGenerationChains.set(key, run.then(() => undefined, () => undefined));
    return run;
}

/** Lines about the targets' files, said once per window: a generation runs at every change of the project file. */
const targetFilesSaid = new Set<string>();
function sayTargetFilesOnce(logger: (message: string) => void, line: string): void {
    if (!targetFilesSaid.has(line)) {
        targetFilesSaid.add(line);
        logger(line);
    }
}

/** The Swift files each target keeps, the synchronized folders it lists as folders, and the model bundles Xcode compiles for it. */
interface ProjectTargetFiles {
    kept: Map<string, string[]>;
    owned: Map<string, string[]>;
    dataModels: Map<string, string[]>;
}

/**
 * Undefined, said once, where the graph can't be computed. `buildGraph` is required here, only when a generation runs:
 * package mode loads no other module of the in-memory support.
 */
function projectTargetFiles(rootPath: string, projectName: string, contents: string, configurationName: string, destination: DestinationType, swiftVersion: string, nativeTargets: readonly NativeTarget[], logger: (message: string) => void): ProjectTargetFiles | undefined {
    const unchanged = 'every target is declared by its folder, as before';
    let developerDir: string;
    try {
        developerDir = execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim();
    } catch {
        sayTargetFilesOnce(logger, `[package] the targets' files could not be read: no developer folder from xcode-select -p; ${unchanged}`);
        return undefined;
    }
    let graph: ReturnType<typeof import('./buildServer/buildGraph')['buildGraph']>;
    let index: ReturnType<typeof readProject>;
    try {
        const { buildGraph } = require('./buildServer/buildGraph') as typeof import('./buildServer/buildGraph');
        graph = buildGraph({
            contents, projectDir: rootPath, projectName, configurationName, destination, developerDir,
            // The sources depend on neither; nothing is written there.
            productsRoot: path.join(os.tmpdir(), 'vsxcode-package-mode-products'), moduleCachePath: path.join(os.tmpdir(), 'vsxcode-package-mode-module-cache'),
            toolchainSwiftVersion: swiftVersion, hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64'
        });
        index = readProject(contents);
    } catch (error) {
        sayTargetFilesOnce(logger, `[package] the targets' files could not be read: ${(error as { message?: string }).message || String(error)}; ${unchanged}`);
        return undefined;
    }
    if (typeof graph === 'string' || typeof index === 'string') {
        sayTargetFilesOnce(logger, `[package] the targets' files could not be read: ${typeof graph === 'string' ? graph : index}; ${unchanged}`);
        return undefined;
    }
    const { kept: graphKept, shared } = keptSources(graph);
    // What SwiftPM can't take is set apart before anything is decided: a target left with none of its files is not declared.
    const kept = new Map<string, string[]>();
    for (const [name, files] of graphKept) {
        const usable = usableFiles(rootPath, files);
        kept.set(name, usable.files);
        if (usable.hidden.length > 0) {
            sayTargetFilesOnce(logger, `[package] ${name}: ${usable.hidden.length} file(s) in hidden folders left out, which SwiftPM never takes: ${usable.hidden.map((file) => path.relative(rootPath, file)).join(', ')}`);
        }
        if (usable.outside.length > 0) {
            sayTargetFilesOnce(logger, `[package] ${name}: ${usable.outside.length} file(s) outside the workspace folder left out, which SwiftPM refuses: ${usable.outside.map((file) => path.relative(rootPath, file)).join(', ')}`);
        }
    }
    for (const entry of shared) {
        sayTargetFilesOnce(logger, `[package] ${path.relative(rootPath, entry.file)} is in ${entry.holders.join(', ')}: given to ${entry.keeper}, which has the most Swift files`);
    }
    // One lister per synchronized folder: a folder two targets list gives a file created there later to both, which SwiftPM refuses.
    const rank = new Map(graph.map((target, position) => [target.name, position]));
    const before = (left: string, right: string): number =>
        (kept.get(right)?.length ?? 0) - (kept.get(left)?.length ?? 0) || (rank.get(left) ?? 0) - (rank.get(right) ?? 0);
    const ownersOf = new Map<string, string[]>();
    for (const target of nativeTargets) {
        for (const id of target.fileSystemSynchronizedGroupIds) {
            const folder = resolvedPath(index, id, rootPath);
            if (folder !== undefined) {
                ownersOf.set(folder, [...(ownersOf.get(folder) ?? []), target.name]);
            }
        }
    }
    const owned = new Map<string, string[]>();
    for (const [folder, owners] of ownersOf) {
        const first = [...owners].sort(before)[0];
        owned.set(first, [...(owned.get(first) ?? []), folder]);
    }
    return { kept, owned, dataModels: new Map(graph.map((target) => [target.name, target.dataModels])) };
}

async function generatePackageSwiftSerialized(rootPath: string, configurationName: string, silent: boolean, destinationType: DestinationType, logger: (message: string) => void, options: GenerationOptions): Promise<void> {
    if (packageWritesStopped || (options.onlyIf && !options.onlyIf())) {
        return;
    }
    const entries = await fsp.readdir(rootPath, { withFileTypes: true });
    const xcodeProjects = entries.filter(
        (entry) => entry.isDirectory() && entry.name.endsWith('.xcodeproj')
    );
    if (xcodeProjects.length === 0) {
        throw new Error('No .xcodeproj found in the workspace root.');
    }

    let selectedProject = xcodeProjects[0].name;
    if (xcodeProjects.length > 1 && !silent) {
        const pick = await vscode.window.showQuickPick(
            xcodeProjects.map((entry) => entry.name),
            { placeHolder: 'Select the Xcode project to read' }
        );
        if (!pick) {
            return;
        }
        selectedProject = pick;
    }

    const projectFile = definitionFileOf(path.join(rootPath, selectedProject));
    let pbxContents: string;
    try {
        pbxContents = await fsp.readFile(projectFile.path, 'utf8');
    } catch (error) {
        const message = (error as { message?: string }).message;
        throw new Error(`Unable to read ${projectFile.path}: ${message}`);
    }

    // A SwiftPM-generated project sits beside the package's own manifest, so a Generate command settles that first.
    let overwriteApproved = false;
    if (!silent && options.swiftPMChoice && usesSwiftPMObjectIds(pbxContents)) {
        const decision = await options.swiftPMChoice(selectedProject);
        if (decision.outcome === 'keep' || decision.outcome === 'dismissed') {
            return;
        }
        // The files it would change were just backed up, so the overwrite prompt below would only repeat the question.
        overwriteApproved = decision.outcome === 'full';
    }

    // A generation nobody asked for leaves a kept manifest, its settings and its generated classes as they are.
    const keepsManifest = keepsRootManifest(rootPath, pbxContents);
    if (silent && keepsManifest) {
        noteManifestKept();
        return;
    }

    const swiftVersion =
        (await detectSwiftToolsVersion()) || parseSwiftVersion(pbxContents) || DEFAULT_SWIFT_VERSION;
    const platforms = await ensureMacOSPlatform(parseDeploymentTargets(pbxContents));
    const defaultLocalization = parseDefaultLocalization(pbxContents);
    const nativeTargets = parseNativeTargets(pbxContents);
    const packageReferences = parseSwiftPackageReferences(pbxContents);
    const packageProductDependencies = parseSwiftPackageProductDependencies(pbxContents);
    const targetDependencies = parseTargetDependencies(pbxContents);
    const projectBuildSettings = getProjectBuildSettings(pbxContents, configurationName);

    if (nativeTargets.length === 0) {
        throw noTargetsError('No native targets found in the Xcode project.', projectFile, pbxContents);
    }

    // The project's name: the package's, and `$(PROJECT_NAME)` for the graph.
    const packageName = path.basename(selectedProject, '.xcodeproj');
    const targetFiles = projectTargetFiles(rootPath, packageName, pbxContents, configurationName, destinationType, swiftVersion, nativeTargets, logger);
    const leftWithout = new Set(nativeTargets.map((target) => target.name).filter((name) => targetFiles?.kept.get(name)?.length === 0));
    for (const name of leftWithout) {
        sayTargetFilesOnce(logger, `[package] ${name} keeps no Swift file of its own: it is not declared`);
    }
    const declaredTargets = nativeTargets.filter((target) => !leftWithout.has(target.name));
    const declaredNames = new Set(declaredTargets.map((target) => target.name));
    const manifestPath = path.join(rootPath, 'Package.swift');
    /** The model bundles of the targets whose entry changed: their Core Data classes come from the graph's, not from declared resources. */
    const graphModels = new Map<string, string[]>();

    // A local package the project lists as a plain folder: the dependencies on its products name no package.
    const packageFolders = findLocalPackageFolders(pbxContents, rootPath);
    // SwiftPM knows a local package by its folder's name, and takes two spellings of a folder for one whatever their letter case.
    const folderKey = (folder: string): string => path.resolve(rootPath, folder).toLowerCase();
    const packageIdentity = (reference: SwiftPackageReference): string =>
        reference.type === 'local' ? path.basename(path.resolve(rootPath, reference.path || reference.name)) : reference.name;
    const references = Array.from(packageReferences.values());
    // SwiftPM compares a package's name without regard to letter case.
    const referenceIdentities = new Set(references.map((reference) => packageIdentity(reference).toLowerCase()));
    // The entry each local package's folder is declared by: a reference's, else the one a listed folder gets below.
    const declaredFolders = new Map<string, SwiftPackageReference>();
    for (const reference of references) {
        if (reference.type === 'local') {
            declaredFolders.set(folderKey(reference.path || reference.name), reference);
        }
    }
    const folderPackages: SwiftPackageReference[] = [];
    const reportedProducts = new Set<string>();
    const reportProduct = (product: string, message: string): void => {
        if (!reportedProducts.has(product)) {
            reportedProducts.add(product);
            logger(message);
        }
    };
    /** The entry that ties a product a target links to the package that offers it; undefined when no package the manifest can declare does. */
    const productEntry = (dependency: SwiftPackageProductDependency): string | undefined => {
        const product = dependency.productName;
        const reference = dependency.packageRef ? packageReferences.get(dependency.packageRef) : undefined;
        if (reference) {
            return `.product(name: "${product}", package: "${packageIdentity(reference)}")`;
        }
        // A declared package known by the product's name: SwiftPM already accepts this entry, so it stays byte for byte.
        if (referenceIdentities.has(product.toLowerCase())) {
            return `.product(name: "${product}", package: "${product}")`;
        }
        const offering = packageFolders.filter((candidate) => candidate.products.includes(product));
        if (offering.length === 0) {
            // Any entry would name a package the manifest never declares, for which SwiftPM refuses it.
            reportProduct(product, `[packages] the product "${product}" is offered by no package the project lists; left out of Package.swift`);
            return undefined;
        }
        const { folder } = offering[0];
        if (offering.length > 1) {
            const others = offering.slice(1).map((candidate) => path.relative(rootPath, candidate.folder)).join(', ');
            reportProduct(product, `[packages] the product "${product}" is offered by several folders the project lists; taken from ${path.relative(rootPath, folder)}, not from ${others}`);
        }
        let declared = declaredFolders.get(folderKey(folder));
        if (!declared) {
            const relative = path.relative(rootPath, folder);
            declared = { id: folder, name: relative, type: 'local', path: relative };
            declaredFolders.set(folderKey(folder), declared);
            folderPackages.push(declared);
        }
        // Named by the entry that is declared, whose spelling of the folder is the one SwiftPM reads.
        return `.product(name: "${product}", package: "${packageIdentity(declared)}")`;
    };

    const targetDefinitions: TargetDefinition[] = declaredTargets.map((target) => {
        const testTarget = isTestTarget(target.productType);
        const targetPackageDependencies =
            target.packageProductDependencyIds && target.packageProductDependencyIds.length > 0
                ? target.packageProductDependencyIds
                      .map((dependencyId) => packageProductDependencies.get(dependencyId))
                      .filter(
                          (dependency): dependency is SwiftPackageProductDependency => Boolean(dependency)
                      )
                      .map(productEntry)
                      .filter((entry): entry is string => entry !== undefined)
                : [];

        // Only targets the manifest declares: SwiftPM refuses a dependency on one it does not know (measured).
        const nativeTargetDeps = (targetDependencies.get(target.name) || []).filter((dep) => {
            if (declaredNames.has(dep.targetName)) {
                return true;
            }
            if (!leftWithout.has(dep.targetName)) {
                // An aggregate or external-build target: a target left without files has its own line.
                sayTargetFilesOnce(logger, `[package] ${target.name} depends on ${dep.targetName}, which is no target of Package.swift: left out`);
            }
            return false;
        });
        const targetDepStrings = nativeTargetDeps.map(
            (dep) => `.target(name: "${dep.targetName}")`
        );

        const uniqueDependencies = Array.from(new Set([...targetDepStrings, ...targetPackageDependencies]));
        return {
            name: target.name,
            productName: target.productName,
            productType: target.productType,
            spmType: testTarget ? '.testTarget' as const : '.target' as const,
            path: determineTargetPath(rootPath, target.name, testTarget, target.productName),
            isTest: testTarget,
            dependencies: uniqueDependencies
        };
    });

    const productMap = new Map<string, ProductDefinition>();
    for (const target of targetDefinitions) {
        if (target.isTest) {
            continue;
        }
        // SwiftPM refuses the package where a library product holds a main.swift target, and gives one its own executable product (measured).
        if (targetFiles?.kept.get(target.name)?.some((file) => path.basename(file) === 'main.swift')) {
            sayTargetFilesOnce(logger, `[package] ${target.name} holds a main.swift, which SwiftPM makes an executable: it gets no library product`);
            continue;
        }
        const type = mapProductType(target.productType);
        if (!productMap.has(target.productName)) {
            productMap.set(target.productName, {
                type,
                name: target.productName,
                targets: [target.name]
            });
        } else {
            const existing = productMap.get(target.productName);
            if (existing && !existing.targets.includes(target.name)) {
                existing.targets.push(target.name);
            }
        }
    }

    const products = Array.from(productMap.values());
    const packageDependenciesList = [...references, ...folderPackages]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((reference) => formatPackageDependencyEntry(reference))
        .filter((entry): entry is string => Boolean(entry));
    const uniquePackageDependencies = Array.from(new Set(packageDependenciesList));

    // Developer dir for test targets' XCTest paths, and for `$(SDKROOT)`: the generated-for destination's SDK folder.
    let xcTestFrameworkPath: string | undefined;
    let xcTestSwiftOverlayPath: string | undefined;
    let sdkPath: string | undefined;
    try {
        const cp = await import('child_process');
        const developerDir = cp.execSync('xcode-select -p', { encoding: 'utf8' }).trim();
        const platformDir = `${developerDir}/Platforms/iPhoneSimulator.platform/Developer`;
        xcTestFrameworkPath = `${platformDir}/Library/Frameworks`;
        xcTestSwiftOverlayPath = `${platformDir}/usr/lib`;
        const sdkName = destinationType === 'mac' ? 'MacOSX' : destinationType === 'device' ? 'iPhoneOS' : 'iPhoneSimulator';
        sdkPath = `${developerDir}/Platforms/${sdkName}.platform/Developer/SDKs/${sdkName}.sdk`;
    } catch { /* xcode-select not available */ }

    // Emit test targets as .target() with XCTest unsafeFlags instead of .testTarget().
    // This preserves SourceKit-LSP IntelliSense (XCTest types, @testable import) while
    // preventing the Swift extension from discovering them as tests (it only scans .testTarget).
    for (const targetDef of targetDefinitions) {
        if (targetDef.isTest) {
            targetDef.spmType = '.target' as const;
        }
    }

    const swiftMajorByTarget = new Map<string, string>();
    // One set for the whole pass: an unmapped project-level setting logs once, not per target.
    const reportedSwiftSettings = new Set<string>();
    const targetOutputs: TargetOutput[] = declaredTargets.map((nativeTarget) => {
        const targetDef = targetDefinitions.find((t) => t.name === nativeTarget.name)!;
        const buildPhases = parseBuildPhaseIds(pbxContents, nativeTarget.name);
        const targetSettings = nativeTarget.buildConfigurationListId
            ? getBuildSettingsForTarget(pbxContents, nativeTarget.buildConfigurationListId, configurationName)
            : null;

        const todayAbsolutePath = path.join(rootPath, targetDef.path);
        const todayResources = parseResourcesForTarget(pbxContents, buildPhases.resourcesBuildPhaseId, todayAbsolutePath);
        const excluded = parseExcludedFiles(pbxContents, nativeTarget.name);
        const isSynchronized = nativeTarget.fileSystemSynchronizedGroupIds.length > 0;
        const { additionalExcludes, additionalResources } = scanForUnhandledFiles(
            todayAbsolutePath, todayResources, excluded, isSynchronized
        );
        const kept = targetFiles?.kept.get(nativeTarget.name);
        let layout: TargetLayout | undefined;
        if (targetFiles && kept && !followsFolderRule(todayAbsolutePath, [...excluded, ...additionalExcludes], kept, manifestPath)) {
            layout = targetLayout(rootPath, kept, targetFiles.owned.get(nativeTarget.name) ?? [], manifestPath);
            graphModels.set(nativeTarget.name, targetFiles.dataModels.get(nativeTarget.name) ?? []);
        }
        const targetAbsolutePath = layout ? path.join(rootPath, layout.path) : todayAbsolutePath;
        const { swiftSettings, cSettings } = generateTargetSettings({
            projectSettings: projectBuildSettings,
            targetSettings,
            configurationName,
            fallbackSwiftVersion: swiftVersion,
            toolsVersion: swiftVersion,
            logger,
            reportedSettings: reportedSwiftSettings,
            targetName: nativeTarget.name,
            projectDir: rootPath,
            sdkPath,
            targetDir: targetAbsolutePath
        });
        const linkedFrameworks = parseLinkedFrameworksForTarget(pbxContents, buildPhases.frameworksBuildPhaseId);
        // A changed entry declares no resources: a name looked up under a folder this wide is a guess.
        const allResources = layout ? [] : [...todayResources, ...additionalResources];
        const allExcludes = layout ? layout.exclude : [...excluded, ...additionalExcludes];

        // momc needs a concrete language version; NaN means the project named none.
        const majorVersion = effectiveSwiftMajor(targetSettings, projectBuildSettings, swiftVersion);
        swiftMajorByTarget.set(nativeTarget.name, Number.isNaN(majorVersion) ? '5' : String(majorVersion));

        // Add XCTest framework search path, Swift overlay path, and -enable-testing for test targets
        if (targetDef.isTest && xcTestFrameworkPath && xcTestSwiftOverlayPath) {
            swiftSettings.push(`.unsafeFlags(["-F", "${xcTestFrameworkPath}", "-I", "${xcTestSwiftOverlayPath}", "-enable-testing"])`);
        }

        const packageDependencyNames = new Set(
            Array.from(packageReferences.values()).map((ref) => ref.name)
        );
        const filteredFrameworks = linkedFrameworks.filter((name) => !packageDependencyNames.has(name));
        const linkerSettings = generateLinkerSettings(filteredFrameworks);

        return {
            spmType: targetDef.spmType,
            name: targetDef.name,
            path: layout ? layout.path : targetDef.path,
            dependencies: targetDef.dependencies.length > 0 ? targetDef.dependencies : undefined,
            sources: layout ? layout.sources : undefined,
            resources: allResources.length > 0 ? allResources : undefined,
            swiftSettings: swiftSettings.length > 0 ? swiftSettings : undefined,
            cSettings: cSettings.length > 0 ? cSettings : undefined,
            linkerSettings: linkerSettings.length > 0 ? linkerSettings : undefined,
            exclude: allExcludes.length > 0 ? allExcludes : undefined
        };
    });

    // ── Core Data codegen for SourceKit-LSP ──
    // SwiftPM never runs momc's generate step, so class/category-codegen models leave the LSP build with "Cannot find 'X' in scope".
    const escapeForSwiftLiteral = (value: string): string =>
        value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
            .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    const codegenTargets = targetOutputs
        .map((targetOutput) => ({
            targetOutput,
            modelPaths: graphModels.get(targetOutput.name) ?? (targetOutput.resources ?? [])
                .filter((resource) => resource.path.toLowerCase().endsWith('.xcdatamodeld'))
                .map((resource) => path.join(rootPath, targetOutput.path, resource.path))
        }))
        .filter((entry) => entry.modelPaths.length > 0);

    let hasCodegen = false;
    const activeCodegenDirs = new Set<string>();
    if (codegenTargets.length > 0) {
        const codegenPlatform = platforms.find((entry) => entry.platform === 'iOS') ?? platforms[0] ?? DEFAULT_PLATFORM;
        const generated = await generateCoreDataClasses(rootPath, codegenTargets.map(({ targetOutput, modelPaths }) => ({
            name: targetOutput.name,
            // The SwiftPM module is the target.
            moduleName: targetOutput.name,
            modelPaths,
            platform: codegenPlatform.platform,
            deploymentTarget: codegenPlatform.version,
            swiftVersion: swiftMajorByTarget.get(targetOutput.name) ?? '5'
        })), logger);
        for (const { targetOutput } of codegenTargets) {
            const files = generated.get(targetOutput.name);
            if (!files) {
                continue;
            }
            const entries = files
                .map((file) =>
                    `"\\(coreDataGenerated)/${escapeForSwiftLiteral(targetOutput.name)}/${escapeForSwiftLiteral(path.basename(file))}"`)
                .join(', ');
            targetOutput.swiftSettings = [...(targetOutput.swiftSettings ?? []), `.unsafeFlags([${entries}])`];
            hasCodegen = true;
            activeCodegenDirs.add(targetOutput.name);
        }
    }

    // Only safe where the on-disk manifest ends up matching this pass: pruning before
    // the overwrite prompt would strand a Cancel'd manifest pointing at deleted files.
    const pruneStaleOutputs = async (): Promise<void> => {
        await pruneStaleDerivedSources(rootPath, activeCodegenDirs, (message) => logger(`[codegen] ${message}`))
            .catch((error) => {
                const message = (error as { message?: string }).message || String(error);
                logger(`[codegen] prune failed: ${message}`);
            });
    };

    // The manifest derives $HOME itself via `Context.environment` so it stays machine-portable.
    const preamble = hasCodegen
        ? [
            '// Xcode-generated Core Data classes, kept outside the repository.',
            `let coreDataGenerated = "\\(Context.environment["HOME"] ?? "")/${escapeForSwiftLiteral(derivedSourcesHomeRelativePath(rootPath))}"`
        ].join('\n')
        : undefined;

    const packageContents = buildPackageSwift({
        packageName,
        swiftVersion,
        platforms,
        products,
        dependencies: uniquePackageDependencies,
        targets: targetOutputs,
        defaultLocalization: defaultLocalization || undefined,
        preamble
    });

    // Point SourceKit-LSP at the SDK matching the selected run destination. Over a kept manifest only once its
    // replacement is approved, below: the block is for the generated package, and a declined command changes nothing.
    if (!keepsManifest) {
        await configureSourceKitLSP(destinationType, platforms, logger);
    }

    const packagePath = path.join(rootPath, 'Package.swift');

    if (fs.existsSync(packagePath)) {
        const existingContents = await fsp.readFile(packagePath, 'utf8');
        if (existingContents === packageContents) {
            if (options.packageModeFrom && (await options.packageModeFrom())) {
                await configureSourceKitLSP(destinationType, platforms, logger);
            }
            // Prune here too — a model deleted while the window was closed lands on this path.
            await pruneStaleOutputs();
            if (!silent) {
                vscode.window.showInformationMessage('Package.swift is already up to date.');
            }
            return;
        }

        if (!silent && !overwriteApproved) {
            const existingUri = vscode.Uri.file(packagePath);
            const previewUri = vscode.Uri.parse(`untitled:Package.swift.preview`);
            const previewDoc = await vscode.workspace.openTextDocument(previewUri);
            const previewEditor = await vscode.window.showTextDocument(previewDoc, { preview: true });
            await previewEditor.edit((edit) => {
                edit.insert(new vscode.Position(0, 0), packageContents);
            });

            await vscode.commands.executeCommand(
                'vscode.diff',
                existingUri,
                previewUri,
                'Package.swift: Current vs Generated'
            );

            const overwrite = await vscode.window.showQuickPick(['Overwrite', 'Cancel'], {
                placeHolder: 'Package.swift already exists. Overwrite with generated version?'
            });

            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

            if (overwrite !== 'Overwrite') {
                return;
            }
        }
    }

    const leftInMemoryMode = options.packageModeFrom ? await options.packageModeFrom() : false;
    if (leftInMemoryMode || keepsManifest) {
        // Before the manifest, not after: the Swift extension starts its server when the manifest appears, and settings
        // written after that restart a server that is still starting, which fails. Once, whichever of the two asks for it.
        await configureSourceKitLSP(destinationType, platforms, logger);
    }
    await fsp.writeFile(packagePath, packageContents, 'utf8');
    await pruneStaleOutputs();
    if (!silent) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(packagePath));
        await vscode.window.showTextDocument(document, { preview: false });
        vscode.window.showInformationMessage(`Package.swift generated from ${selectedProject}`);
    }
}

async function configureBuildTasks(rootPath: string, workspaceState: vscode.Memento, logger: (message: string) => void, managesWorkspace: () => boolean): Promise<void> {
    const entries = await fsp.readdir(rootPath, { withFileTypes: true });
    const xcodeProjects = entries.filter(
        (entry) => entry.isDirectory() && entry.name.endsWith('.xcodeproj')
    );
    if (xcodeProjects.length === 0) {
        throw new Error('No .xcodeproj found in the workspace root.');
    }

    let selectedProject = xcodeProjects[0].name;
    if (xcodeProjects.length > 1) {
        const pick = await vscode.window.showQuickPick(
            xcodeProjects.map((entry) => entry.name),
            { placeHolder: 'Select the Xcode project' }
        );
        if (!pick) {
            return;
        }
        selectedProject = pick;
    }

    const projectFile = definitionFileOf(path.join(rootPath, selectedProject));
    let pbxContents: string;
    try {
        pbxContents = await fsp.readFile(projectFile.path, 'utf8');
    } catch (error) {
        const message = (error as { message?: string }).message;
        throw new Error(`Unable to read ${projectFile.path}: ${message}`);
    }

    const nativeTargets = parseNativeTargets(pbxContents);
    if (nativeTargets.length === 0) {
        throw noTargetsError('No targets found in the Xcode project.', projectFile, pbxContents);
    }

    const nonTestTargets = nativeTargets.filter((t) => !isTestTarget(t.productType));
    let selectedTarget = nonTestTargets[0] || nativeTargets[0];
    if (nativeTargets.length > 1) {
        type TargetPick = vscode.QuickPickItem & { targetName: string };
        const picks: TargetPick[] = nativeTargets.map((t) => ({
            label: t.name,
            description: formatProductType(t.productType),
            targetName: t.name,
        }));
        const activePick = picks.find(p => p.targetName === selectedTarget.name);
        const pick = await new Promise<TargetPick | undefined>((resolve) => {
            const qp = vscode.window.createQuickPick<TargetPick>();
            qp.items = picks;
            qp.placeholder = 'Select the target to build';
            if (activePick) { qp.activeItems = [activePick]; }
            qp.onDidAccept(() => { resolve(qp.selectedItems[0]); qp.dispose(); });
            qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
            qp.show();
        });
        if (!pick) {
            return;
        }
        selectedTarget = nativeTargets.find((t) => t.name === pick.targetName)!;
    }

    // Not one of the wizard's prompts, so carried over, kept to one the picked project defines.
    const buildConfiguration = configurationForProject(
        workspaceState.get<BuildTaskConfig>('buildTaskConfig')?.buildConfiguration, projectConfigurationNames(pbxContents));
    const resolvedProductName = resolveProductName(pbxContents, selectedTarget, selectedProject, buildConfiguration);

    // The selection's configuration, not Debug: a project without Debug would read as iOS-only.
    const caps = targetPlatforms(pbxContents, selectedTarget.buildConfigurationListId, buildConfiguration ?? DEFAULT_BUILD_CONFIGURATION);

    const [simulators, physicalDevices] = await Promise.all([
        listAvailableSimulators(),
        listPhysicalDevices(),
    ]);
    const macDest = caps.mac ? await getMyMacDestination() : null;
    if (simulators.length === 0 && physicalDevices.length === 0 && !macDest) {
        throw new Error('No available iOS devices found. Connect a device or install simulators via Xcode.');
    }

    const devicePicks: (vscode.QuickPickItem & { udid: string; deviceIdentifier: string; destinationType: DestinationType })[] = [];
    if (macDest) {
        devicePicks.push({ label: 'My Mac', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'mac' });
        devicePicks.push({ label: 'My Mac', description: `${macDest.name} · ${macDest.arch}`, udid: '', deviceIdentifier: '', destinationType: 'mac' });
    }
    if (physicalDevices.length > 0) {
        devicePicks.push({ label: 'Physical Devices', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'device' });
        for (const d of physicalDevices) {
            const transport = d.connectionType === 'wired' ? 'USB' : d.connectionType === 'localNetwork' ? 'Wi-Fi' : d.connectionType;
            devicePicks.push({ label: d.name, description: `iOS ${d.osVersion} (${transport})`, udid: d.udid, deviceIdentifier: d.deviceIdentifier, destinationType: 'device' });
        }
    }
    if (simulators.length > 0) {
        devicePicks.push({ label: 'Simulators', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'simulator' });
        for (const s of simulators) {
            devicePicks.push({ label: s.name, description: s.state, detail: s.runtime, udid: s.udid, deviceIdentifier: '', destinationType: 'simulator' });
        }
    }

    const simulatorPick = await vscode.window.showQuickPick(devicePicks, {
        placeHolder: 'Select device'
    });
    if (!simulatorPick) {
        return;
    }

    let schemes: string[] = [];
    try {
        const { stdout } = await execFile('xcodebuild', ['-list', '-project', path.join(rootPath, selectedProject)], { encoding: 'utf8', timeout: 10000 });
        const schemesMatch = /Schemes:\n([\s\S]*?)(?:\n\n|$)/.exec(stdout);
        if (schemesMatch) {
            schemes = schemesMatch[1].split('\n').map(l => l.trim()).filter(l => l.length > 0);
        }
    } catch (error) {
        if (isXcodeFirstLaunchNeeded(error)) { promptXcodeFirstLaunch(); }
    }

    if (schemes.length === 0) {
        // Fallback: use target names as scheme names (Xcode auto-creates schemes per target)
        schemes = nativeTargets.map(t => t.name);
    }
    if (schemes.length === 0) {
        throw new Error('No schemes found in the Xcode project.');
    }

    let schemeName = schemes[0];
    if (schemes.length > 1) {
        const pick = await vscode.window.showQuickPick(schemes, {
            placeHolder: 'Select the scheme to build'
        });
        if (!pick) {
            return;
        }
        schemeName = pick;
    }

    const buildTaskConfig: BuildTaskConfig = {
        projectFile: selectedProject,
        schemeName,
        targetName: selectedTarget.name,
        productName: resolvedProductName,
        simulatorDevice: simulatorPick.label,
        simulatorUdid: simulatorPick.udid,
        isPhysicalDevice: simulatorPick.destinationType === 'device',
        deviceIdentifier: simulatorPick.deviceIdentifier,
        destinationType: simulatorPick.destinationType,
        // The wizard picks project/target/scheme/device; dev mode isn't one of
        // its prompts, so carry it over rather than silently reverting builds
        // to the shipping bundle id.
        devBundleId: workspaceState.get<BuildTaskConfig>('buildTaskConfig')?.devBundleId,
        buildConfiguration,
    };

    await workspaceState.update('buildTaskConfig', buildTaskConfig);
    refreshLanguageSupport('[build-tasks]');
    // Asked now, after the questions: in a workspace kept as a SwiftPM package the selection is stored and no settings
    // are written, and none over a root manifest that is kept.
    if (managesWorkspace() && !settingsWaitForManifest(rootPath, pbxContents)) {
        await configureSourceKitLSP(buildTaskConfig.destinationType ?? 'simulator', parseDeploymentTargets(pbxContents), logger);
    }

    vscode.window.showInformationMessage(
        `Build tasks configured for ${selectedTarget.name} on ${simulatorPick.label}`
    );

    vscode.commands.executeCommand('setContext', 'vsxcode.buildTasksConfigured', true);

    if (!vscode.extensions.getExtension('llvm-vs-code-extensions.lldb-dap')) {
        const install = await vscode.window.showWarningMessage(
            'LLDB DAP extension is required for debugging. Install it?',
            'Install', 'Dismiss'
        );
        if (install === 'Install') {
            vscode.commands.executeCommand('workbench.extensions.installExtension', 'llvm-vs-code-extensions.lldb-dap');
        }
    }
}

let consoleExecution: vscode.TaskExecution | undefined;
let buildExecution: vscode.TaskExecution | undefined;
let currentRunId = 0;
let activeDebugSession: vscode.DebugSession | undefined;
// The selection the run of activeDebugSession built and launched, which its end cleans up after.
let activeDebugConfig: BuildTaskConfig | undefined;
let activeTaskProvider: XcodeBuildTaskProvider | undefined;
let activeTestController: XCTestController | undefined;

interface PendingMacLaunch {
    program: string;
    name: string;
    session: RunRecordSession;
    observer: DapLaunchObserver;
    claimedSession?: vscode.DebugSession;
}
interface ActiveMacLaunch {
    session: vscode.DebugSession;
    observer: DapLaunchObserver;
    tracked: boolean;
}
let pendingMacLaunch: PendingMacLaunch | undefined;
const activeMacLaunches = new Map<string, ActiveMacLaunch>();

interface PendingAppAttach {
    name: string;
    config: BuildTaskConfig;
    handle: ActiveLaunchAttachHandle;
    observer?: DapAttachObserver;
    claimedSession?: vscode.DebugSession;
}
interface ActiveAppAttachSession {
    session: vscode.DebugSession;
    config: BuildTaskConfig;
    handle: ActiveLaunchAttachHandle;
    observer: DapAttachObserver;
}
let pendingAppAttach: PendingAppAttach | undefined;
const activeAppAttachSessions = new Map<string, ActiveAppAttachSession>();
const pendingRunFinalizers = new Set<Promise<unknown>>();
let activeBuildAndRuns = 0;

function trackFinalizer<T>(promise: Promise<T>): Promise<T> {
    pendingRunFinalizers.add(promise);
    void promise.finally(() => {
        pendingRunFinalizers.delete(promise);
    });
    return promise;
}

interface SymbolPreparation {
    folderName: string;
    /** True once the folder is prepared (or turned out to exist); false after a failure or Cancel. */
    done: Thenable<boolean>;
}
/** The one symbol preparation in flight; a run needing the same folder waits on it instead of starting another. */
let symbolPreparation: SymbolPreparation | undefined;

function printToSharedPanel(message: string, color = '33'): void {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const task = new vscode.Task(
        { type: 'xcode-message' },
        folder,
        'Print Message',
        'vsxcode',
        new vscode.CustomExecution(async () => {
            const writeEmitter = new vscode.EventEmitter<string>();
            const closeEmitter = new vscode.EventEmitter<number | void>();
            return {
                onDidWrite: writeEmitter.event,
                onDidClose: closeEmitter.event,
                open: () => {
                    writeEmitter.fire(`\r\n\x1b[${color}m${message}\x1b[0m\r\n\r\n`);
                    closeEmitter.fire(0);
                },
                close: () => {},
            };
        }),
    );
    task.presentationOptions = {
        reveal: vscode.TaskRevealKind.Always,
        panel: vscode.TaskPanelKind.Shared,
        showReuseMessage: false,
    };
    vscode.tasks.executeTask(task);
}

async function cancelActiveRun(): Promise<number> {
    const runId = ++currentRunId;
    const prevConsole = consoleExecution;
    const prevBuild = buildExecution;

    activeTaskProvider?.markActiveLaunchStopping();
    const ownedSessions = new Set<vscode.DebugSession>();
    if (activeDebugSession) {
        ownedSessions.add(activeDebugSession);
    }
    for (const entry of activeAppAttachSessions.values()) {
        entry.handle.markUserStop();
        ownedSessions.add(entry.session);
    }
    // Keep pendingMacLaunch intact so an in-flight buildAndDebugMac sessionCapture can still reap any late-starting session.
    if (pendingMacLaunch) {
        void trackFinalizer(pendingMacLaunch.observer.finalize({ cancelled: true }));
    }
    for (const [id, entry] of [...activeMacLaunches]) {
        activeMacLaunches.delete(id);
        void trackFinalizer(entry.observer.finalize({ cancelled: true }));
        ownedSessions.add(entry.session);
    }
    if (ownedSessions.size > 0) {
        const stopList = [...ownedSessions];
        const settled = await Promise.allSettled(stopList.map((session) => Promise.resolve().then(() => vscode.debug.stopDebugging(session))));
        for (let i = 0; i < settled.length; i++) {
            if (settled[i].status === 'rejected') {
                const failedSession = stopList[i];
                const attachEntry = activeAppAttachSessions.get(failedSession.id);
                if (attachEntry) {
                    activeAppAttachSessions.delete(failedSession.id);
                    attachEntry.observer.onSessionEnd({ cancelled: true });
                }
                if (activeDebugSession === failedSession) {
                    activeDebugSession = undefined;
                    activeDebugConfig = undefined;
                }
            }
        }
    }
    if (prevConsole) {
        prevConsole.terminate();
        if (consoleExecution === prevConsole) {
            consoleExecution = undefined;
        }
    }
    if (prevBuild) {
        prevBuild.terminate();
        if (buildExecution === prevBuild) {
            buildExecution = undefined;
        }
    }
    return runId;
}

function executeTaskAndWait(task: vscode.Task, onStart?: (exec: vscode.TaskExecution) => void): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
        let settled = false;
        let targetExecution: vscode.TaskExecution | undefined;
        const preProcessExits = new Map<vscode.TaskExecution, number | undefined>();
        const preEndedTasks = new Set<vscode.TaskExecution>();

        const cleanup = (): void => {
            processListener.dispose();
            taskListener.dispose();
        };
        const finish = (code: number | undefined): void => {
            if (settled) { return; }
            settled = true;
            cleanup();
            resolve(code);
        };

        const processListener = vscode.tasks.onDidEndTaskProcess((event) => {
            if (targetExecution === undefined) {
                preProcessExits.set(event.execution, event.exitCode);
                return;
            }
            if (event.execution === targetExecution) {
                finish(event.exitCode);
            }
        });
        const taskListener = vscode.tasks.onDidEndTask((event) => {
            if (targetExecution === undefined) {
                preEndedTasks.add(event.execution);
                return;
            }
            if (event.execution === targetExecution) {
                finish(undefined);
            }
        });

        Promise.resolve().then(() => vscode.tasks.executeTask(task)).then(
            (execution) => {
                if (preProcessExits.has(execution)) {
                    finish(preProcessExits.get(execution));
                    return;
                }
                if (preEndedTasks.has(execution)) {
                    finish(undefined);
                    return;
                }
                targetExecution = execution;
                onStart?.(execution);
            },
            (error) => {
                if (settled) { return; }
                settled = true;
                cleanup();
                reject(error);
            }
        );
    });
}

function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) { return `${(bytes / 1024 ** 3).toFixed(1)} GB`; }
    if (bytes >= 1024 ** 2) { return `${(bytes / 1024 ** 2).toFixed(1)} MB`; }
    if (bytes >= 1024) { return `${Math.round(bytes / 1024)} KB`; }
    return `${bytes} B`;
}

// Sizes are cosmetic — a `du` failure yields an empty map rather than aborting the clean.
async function directorySizesBytes(dirs: string[]): Promise<Map<string, number>> {
    if (dirs.length === 0) { return new Map(); }
    try {
        const { stdout } = await execFile('/usr/bin/du', ['-sk', ...dirs], { maxBuffer: 4 * 1024 * 1024 });
        const sizes = new Map<string, number>();
        for (const line of stdout.toString().split('\n')) {
            const match = line.match(/^(\d+)\s+(.+)$/);
            if (match) { sizes.set(match[2], Number(match[1]) * 1024); }
        }
        return sizes;
    } catch {
        return new Map();
    }
}

// Bundle ids whose orphan-uninstall prompts were answered "Don't Ask Again".
const DISMISSED_STALE_INSTALL_WARNINGS_KEY = 'dismissedStaleInstallWarnings';

// Watch pbxproj for PRODUCT_BUNDLE_IDENTIFIER renames so we can offer to
// remove the previous install from the selected simulator/device. The
// previous id is remembered in process memory only — pbxproj is the
// source of truth, this is just session-scoped state for detecting the
// "edit happened just now" transition.
let lastKnownPbxBundleId: string | undefined;
// The configuration lastKnownPbxBundleId was read for: another configuration's id is a pick, not a rename.
let lastKnownBundleIdConfiguration: string | undefined;
let lastRenameNotifiedFor: string | undefined;
async function handlePossibleBundleIdRename(
    log: (message: string) => void,
    workspaceState: vscode.Memento,
    projectRoot: string,
): Promise<boolean> {
    const config = workspaceState.get<BuildTaskConfig>('buildTaskConfig');
    if (!config) { return false; }
    const bundlePath = path.join(projectRoot, config.projectFile);
    const projectFilePath = definitionFileIfAny(bundlePath);
    if (!projectFilePath) { return false; }
    const configuration = buildConfigurationOf(config);
    const fromPbx = await parseBundleIdFromPbxproj(projectFilePath, config.targetName, configuration);
    if (!fromPbx) { return false; }
    const previous = lastKnownPbxBundleId;
    const previousConfiguration = lastKnownBundleIdConfiguration;
    lastKnownPbxBundleId = fromPbx;
    lastKnownBundleIdConfiguration = configuration;
    if (!previous) { return false; }
    // Read for another configuration: the selection changed since, not the project, so this one only reseeds.
    if (previousConfiguration !== configuration) { return false; }
    if (previous === fromPbx) { return false; }
    // Skip interpolated templates — comparing a raw template to a
    // previously-resolved value would produce false positives.
    if (fromPbx.includes('$(') || previous.includes('$(')) { return false; }
    // macOS has no simulator/device install to uninstall — skip the prompt
    // (and don't consume the rename-notified dedupe key). lastKnownPbxBundleId
    // is already updated above, so detection stays consistent across switches.
    if (getDestinationType(config) === 'mac') { return false; }
    const renameKey = `${previous}→${fromPbx}`;
    if (lastRenameNotifiedFor === renameKey) { return false; }
    lastRenameNotifiedFor = renameKey;
    // What the rename actually left installed is the effective (possibly suffixed) id, not the raw pbxproj value.
    const previousInstalled = effectiveBundleId(previous, config.devBundleId);
    const currentInstalled = effectiveBundleId(fromPbx, config.devBundleId);
    const dismissed = workspaceState.get<string[]>(DISMISSED_STALE_INSTALL_WARNINGS_KEY, []);
    if (dismissed.includes(previousInstalled)) {
        log(`[pbxproj-watcher] rename "${previous}" → "${fromPbx}" detected, but the uninstall warning for ${previousInstalled} was dismissed — skipping prompt`);
        return false;
    }

    log(`[pbxproj-watcher] bundle id rename detected: "${previous}" → "${fromPbx}"`);
    const destination = config.isPhysicalDevice ? 'device' : 'simulator';
    const choice = await vscode.window.showWarningMessage(
        `Bundle id changed: ${previousInstalled} → ${currentInstalled}. The previous install may linger on your ${destination} and appear as a duplicate icon. Uninstall it?`,
        'Uninstall',
        'Keep',
        "Don't Ask Again",
    );
    if (choice === "Don't Ask Again") {
        log(`[pbxproj-watcher] suppressing uninstall warning for ${previousInstalled}`);
        // Re-read: a concurrent prompt may have added its id since the snapshot above.
        const latest = workspaceState.get<string[]>(DISMISSED_STALE_INSTALL_WARNINGS_KEY, []);
        if (!latest.includes(previousInstalled)) {
            await workspaceState.update(DISMISSED_STALE_INSTALL_WARNINGS_KEY, [...latest, previousInstalled]);
        }
        return false;
    }
    if (choice !== 'Uninstall') { return false; }

    // The prompt outlives further edits, so a revert meanwhile could make "previous" the current id again.
    const currentPath = definitionFileIfAny(bundlePath);
    const currentPbx = currentPath ? await parseBundleIdFromPbxproj(currentPath, config.targetName, configuration) : undefined;
    if (currentPbx === previous) {
        log(`[pbxproj-watcher] skipping uninstall — ${previous} is the current bundle id again`);
        return false;
    }

    let didUninstall = false;
    // No shell: the bundle id can be the project file's raw value, `$(…)` included.
    if (config.simulatorUdid && !config.isPhysicalDevice) {
        log(`[pbxproj-watcher] uninstalling "${previousInstalled}" from simulator ${config.simulatorUdid}`);
        await execFile('xcrun', simctlUninstallArgs(config.simulatorUdid, previousInstalled)).catch(() => undefined);
        didUninstall = true;
    }
    if (config.deviceIdentifier && config.isPhysicalDevice) {
        log(`[pbxproj-watcher] uninstalling "${previousInstalled}" from device ${config.deviceIdentifier}`);
        await execFile('xcrun', devicectlUninstallArgs(config.deviceIdentifier, previousInstalled)).catch(() => undefined);
        didUninstall = true;
    }
    return didUninstall;
}

// Renaming PRODUCT_BUNDLE_IDENTIFIER leaves the previous install on the
// simulator under the old bundle id while the new build installs under
// the new one — two icons, one running stale code. Detect that twin
// install and offer to remove it.
// An unanswered prompt persists in the notification center, so repeat builds would stack duplicates.
const twinPromptsInFlight = new Set<string>();
async function offerSimulatorTwinUninstall(
    log: (message: string) => void,
    workspaceState: vscode.Memento,
    udid: string,
    appPath: string,
    newBundleId: string,
    everyConfigurationBundleId: readonly string[] = [],
): Promise<boolean> {
    const newNames = await readInfoPlistDisplayNames(path.join(appPath, 'Info.plist'));
    const productName = newNames.name;
    if (!productName) { return false; }
    const installed = await listInstalledSimulatorApps(udid);
    // The dev/production counterpart and other configurations' ids are deliberate side-by-side installs, never orphans.
    const expected = new Set([newBundleId, counterpartBundleId(newBundleId), ...installableBundleIds(everyConfigurationBundleId)]);
    const twin = installed.find((app) => !expected.has(app.bundleId) && app.bundleName === productName);
    if (!twin) { return false; }
    const dismissed = workspaceState.get<string[]>(DISMISSED_STALE_INSTALL_WARNINGS_KEY, []);
    if (dismissed.includes(twin.bundleId)) {
        log(`[simulator-debug] product-name twin ${twin.bundleId} present, but its warning was dismissed — skipping prompt`);
        return false;
    }
    if (twinPromptsInFlight.has(twin.bundleId)) { return false; }
    twinPromptsInFlight.add(twin.bundleId);
    try {
        const twinLabel = twin.displayName || twin.bundleName || twin.bundleId;
        log(`[simulator-debug] found product-name twin: "${twinLabel}" (${twin.bundleId})`);
        const choice = await vscode.window.showWarningMessage(
            `Another app with the same product name is installed on the simulator: "${twinLabel}" (${twin.bundleId}). It probably belongs to a previous bundle id and will appear as a duplicate icon. Uninstall it?`,
            'Uninstall',
            'Keep',
            "Don't Ask Again",
        );
        if (choice === 'Uninstall') {
            // The prompt outlives the run, so a revert-and-rebuild meanwhile could make the captured twin id the current app.
            const currentBuiltId = await readInfoPlistBundleId(path.join(appPath, 'Info.plist'));
            if (currentBuiltId === twin.bundleId) {
                log(`[simulator-debug] skipping twin uninstall — ${twin.bundleId} is now the current bundle id`);
                return false;
            }
            log(`[simulator-debug] uninstalling twin ${twin.bundleId}`);
            await uninstallSimulatorApp(udid, twin.bundleId);
            return true;
        }
        if (choice === "Don't Ask Again") {
            log(`[simulator-debug] suppressing twin warning for ${twin.bundleId}`);
            // Re-read: a concurrent prompt for a different twin may have added its id since the snapshot above.
            const latest = workspaceState.get<string[]>(DISMISSED_STALE_INSTALL_WARNINGS_KEY, []);
            if (!latest.includes(twin.bundleId)) {
                await workspaceState.update(DISMISSED_STALE_INSTALL_WARNINGS_KEY, [...latest, twin.bundleId]);
            }
        }
        return false;
    } finally {
        twinPromptsInFlight.delete(twin.bundleId);
    }
}

export function activate(context: vscode.ExtensionContext): void {
    const channel = vscode.window.createOutputChannel('VSXcode');
    outputChannel = channel;
    const log = (message: string): void => {
        // Closed by deactivate once everything has stopped: a line after that has nowhere to go.
        if (outputChannel !== channel) {
            return;
        }
        const timestamp = new Date().toLocaleTimeString();
        channel.appendLine(`[${timestamp}] ${message}`);
    };

    let hasXcodeProject = false;
    const mcpDefinitionsChanged = new vscode.EventEmitter<void>();
    context.subscriptions.push(mcpDefinitionsChanged);
    const extRoot = context.extensionPath || context.extensionUri?.fsPath;
    const extensionVersion = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0';
    if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function'
        && typeof vscode.McpStdioServerDefinition === 'function') {
        const mcpProvider = vscode.lm.registerMcpServerDefinitionProvider('vsxcode.mcp', {
            onDidChangeMcpServerDefinitions: mcpDefinitionsChanged.event,
            provideMcpServerDefinitions: () => {
                const folder = vscode.workspace.workspaceFolders?.[0];
                if (!hasXcodeProject || !folder || !extRoot) {
                    return [];
                }
                const cliScriptPath = path.join(extRoot, 'out', 'cli', 'vsxcodeCli.js');
                const def = new vscode.McpStdioServerDefinition(
                    'VSXcode',
                    process.execPath,
                    [cliScriptPath, 'mcp', '--workspace', folder.uri.fsPath],
                    { ELECTRON_RUN_AS_NODE: '1' },
                    extensionVersion
                );
                def.cwd = folder.uri;
                return [def];
            }
        });
        context.subscriptions.push(mcpProvider);
    }

    // Register sidebar and no-project placeholder
    const sidebarProvider = new SidebarProvider(context.workspaceState, log);
    const treeView = vscode.window.createTreeView('vsxcode.sidebar', {
        treeDataProvider: sidebarProvider,
    });
    let noProjectConfirmed = false;
    const noProjectEmitter = new vscode.EventEmitter<void>();
    vscode.window.registerTreeDataProvider('vsxcode.noProject', {
        onDidChangeTreeData: noProjectEmitter.event,
        getTreeItem: (e: vscode.TreeItem) => e,
        getChildren: () => {
            if (!noProjectConfirmed) { return []; }
            const item = new vscode.TreeItem('No Xcode project found in this workspace.');
            item.iconPath = new vscode.ThemeIcon('info');
            return [item];
        },
    });

    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
        context.subscriptions.push(treeView);
        return;
    }
    const workspaceFolder = workspaceFolders[0];
    const projectRoot = workspaceFolder.uri.fsPath;

    /** The first `.xcodeproj` in the workspace root: the project that generation, file sync and build-task setup read. */
    function firstXcodeProject(): string | undefined {
        const bundle = findProjectBundle(projectRoot);
        return bundle ? path.basename(bundle) : undefined;
    }

    if (!firstXcodeProject()) {
        noProjectConfirmed = true;
        noProjectEmitter.fire();
        // Watch for .xcodeproj creation, then fully activate
        const xcodeprojWatcher = vscode.workspace.createFileSystemWatcher('**/*.xcodeproj');
        const onXcodeprojCreated = xcodeprojWatcher.onDidCreate(() => {
            xcodeprojWatcher.dispose();
            onXcodeprojCreated.dispose();

            hasXcodeProject = true;
            vscode.commands.executeCommand('setContext', 'vsxcode.hasXcodeProject', true);
            mcpDefinitionsChanged.fire();
            setupFullExtension();
        });
        context.subscriptions.push(treeView, xcodeprojWatcher, onXcodeprojCreated);
        return;
    }

    hasXcodeProject = true;
    vscode.commands.executeCommand('setContext', 'vsxcode.hasXcodeProject', true);
    setupFullExtension();

    function setupFullExtension(): void {

    // Prime the selected-Xcode description so task creation only pays the cheap `xcode-select -p` probe; a JSON project
    // is checked against the same description. Kept inside setupFullExtension() so non-Xcode windows activated by
    // mcpServerDefinitionProviders spawn zero xcode-select/xcodebuild subprocesses.
    const toolchainAtActivation = detectXcodeToolchain().then(
        (toolchain) => {
            const version = toolchain.version ? `Xcode ${toolchain.version.major}.${toolchain.version.minor}` : 'Xcode of unknown version';
            log(`[xcode] ${version} at ${toolchain.developerDir || '(nothing selected)'}; simulator UI: ${toolchain.simulatorUI?.kind ?? 'none'}`);
            return toolchain;
        },
        (error) => {
            log(`[xcode] toolchain detection failed: ${error}`);
            return undefined;
        }
    );

    // swift-format and Code Quality
    const swiftFormatProvider = new SwiftFormatProvider(context.workspaceState, context.globalState, log);
    const formatterEditProvider = vscode.languages.registerDocumentFormattingEditProvider(
        { language: 'swift', scheme: 'file' },
        swiftFormatProvider,
    );

    const codeQualityProvider = new CodeQualityWebviewProvider(
        context.extensionUri, swiftFormatProvider, context.workspaceState, log,
    );
    const codeQualityViewDisposable = vscode.window.registerWebviewViewProvider('vsxcode.codeFormat', codeQualityProvider);
    context.subscriptions.push(codeQualityViewDisposable, swiftFormatProvider, formatterEditProvider);

    // Profile setup can rewrite .vscode/.swift-format, so it waits for a managed workspace; the binary lookup only reads.
    const swiftFormatResolved = swiftFormatProvider.resolvePathAndVersion().then(() => true, (e) => {
        log(`[swift-format] resolvePathAndVersion failed: ${e}`);
        codeQualityProvider.refresh();
        return false;
    });
    void swiftFormatResolved.then((resolved) => { if (resolved) { codeQualityProvider.refresh(); } });
    const initializeSwiftFormatProfile = async (): Promise<void> => {
        if (!await swiftFormatResolved) { return; }
        try {
            await swiftFormatProvider.syncFromConfigFile();
            if (!swiftFormatProvider.isProfileModeExplicit()) {
                if (swiftFormatProvider.hasWorkspaceConfig() || swiftFormatProvider.hasConfigFile()) {
                    await swiftFormatProvider.setProfileMode('local');
                } else {
                    await swiftFormatProvider.setProfileMode('global');
                }
            }
        } catch (e) {
            log(`[swift-format] profile setup failed: ${e}`);
        }
        codeQualityProvider.refresh();
    };

    swiftFormatProvider.onDidSyncConfig(() => codeQualityProvider.refresh());

    // Enable Cmd+R keybinding if build tasks were previously configured
    const existingConfig = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
    if (existingConfig) {
        vscode.commands.executeCommand('setContext', 'vsxcode.buildTasksConfigured', true);
    }

    // Ensure Cmd+R and Cmd+Shift+B bypass terminal input (Kitty protocol in VS Code 1.109+ broke auto-skip)
    const ensureTerminalSkipsBuildCommands = (): void => {
        const termConfig = vscode.workspace.getConfiguration('terminal.integrated');
        const inspected = termConfig.inspect<string[]>('commandsToSkipShell');
        const userSkipList = inspected?.globalValue || [];
        const cmdsToSkip = ['vsxcode.sidebar.buildAndRun', 'vsxcode.sidebar.build'];
        const missing = cmdsToSkip.filter((cmd) => !userSkipList.includes(cmd));
        if (missing.length > 0) {
            termConfig.update('commandsToSkipShell', [...userSkipList, ...missing], vscode.ConfigurationTarget.Global);
        }
    };

    // Register TaskProvider and DebugConfigurationProvider
    const SHORT_BUILD_TASKS = new Set(['build', 'build-install', 'test']);
    let activeTestCtrl: XCTestController | undefined;
    const isShortBuildOrTestBusy = (): boolean =>
        activeTestCtrl?.isBusy === true
        || activeBuildAndRuns > 0
        || vscode.tasks.taskExecutions.some(
            (exec) => exec.task.definition.type === TASK_TYPE
                && SHORT_BUILD_TASKS.has(String(exec.task.definition.task))
        );
    const buildTaskProvider = new XcodeBuildTaskProvider(context.workspaceState, userActivity, log, isShortBuildOrTestBusy);
    activeTaskProvider = buildTaskProvider;
    const taskProvider = vscode.tasks.registerTaskProvider(TASK_TYPE, buildTaskProvider);
    const debugProvider = vscode.debug.registerDebugConfigurationProvider(
        'lldb-dap',
        new XcodeDebugConfigProvider(context.workspaceState)
    );

    // Register test controller (Testing sidebar integration)
    const testController = new XCTestController(context.workspaceState, projectRoot, userActivity, log);
    activeTestCtrl = testController;
    activeTestController = testController;
    // Waits for the mode's decision, so a Testing view restored as the window opens doesn't get the scan in in-memory mode.
    testController.setLanguageTests({
        settled: languageModeSettled,
        active: () => languageMode === 'in-memory',
        tests: async () => {
            await languageModeSettled;
            if (languageMode !== 'in-memory') {
                return undefined;
            }
            const asked = languageSupport;
            const support = await asked;
            // Superseded while it waited (a restart begun meanwhile): asked again, it gets the newer start's answer.
            if (asked !== languageSupport) {
                return 'stopped';
            }
            return support?.workspaceTests();
        }
    });

    // ── Project file sync ─────────────────────────────────────
    // Automatic writes wait until the workspace is managed: not SwiftPM-generated, or chosen to be managed fully. This
    // section comes before the activation block below, which can start file sync before its first await.
    let workspaceManaged = false;

    // Package.swift's resource list is derived from disk, so any project or bundle change needs a regen.
    const regeneratePackageSwift = (source: string): void => {
        if (languageMode === 'in-memory') {
            // What would regenerate the package refreshes the build graph instead.
            refreshLanguageSupport(source);
            return;
        }
        const wsFolders = vscode.workspace.workspaceFolders;
        if (!wsFolders || wsFolders.length === 0) { return; }
        generatePackageSwift(wsFolders[0].uri.fsPath, 'Debug', true, currentDestinationType(context.workspaceState), log, { onlyIf: () => workspaceManaged }).catch((error) => {
            const message = (error as { message?: string }).message || String(error);
            log(`${source} Package.swift regen failed: ${message}`);
        });
    };

    // The extension's page rather than an install: it also offers Enable, and a disabled extension reads as missing.
    let swiftExtensionNoted = false;
    noteSwiftExtensionMissing = (): void => {
        // Not in a workspace VSXcode was told to leave alone: a device pick configures there too.
        if (swiftExtensionNoted || !workspaceManaged) { return; }
        swiftExtensionNoted = true;
        log('[sourcekit-lsp] the Swift extension is not installed or not enabled: the generated package has no language server, and no settings are written for one');
        if (context.globalState.get<boolean>(SWIFT_EXTENSION_NOTICE_KEY)) { return; }
        void vscode.window.showInformationMessage(
            'Code completion and diagnostics in this workspace come from the Swift extension, which is not installed or not enabled here.',
            'Show Extension', "Don't Show Again"
        ).then((choice) => {
            if (choice === 'Show Extension') {
                vscode.commands.executeCommand('extension.open', SWIFT_EXTENSION_ID).then(undefined, (error) => {
                    log(`[sourcekit-lsp] the Swift extension's page could not be opened: ${(error as { message?: string }).message || String(error)}`);
                });
            } else if (choice === "Don't Show Again") {
                void context.globalState.update(SWIFT_EXTENSION_NOTICE_KEY, true);
            }
        });
    };
    // Not awaited: the command its button runs queues behind the generation that showed it.
    let manifestKeptSaid = false;
    noteManifestKept = (): void => {
        if (manifestKeptSaid) { return; }
        manifestKeptSaid = true;
        log('[package] the Package.swift in the workspace root is not marked as generated by VSXcode: it stays as it is, and nothing is generated and no SourceKit-LSP settings are written until Generate Package.swift is run');
        if (context.workspaceState.get<boolean>(KEPT_MANIFEST_NOTICE_KEY)) { return; }
        void context.workspaceState.update(KEPT_MANIFEST_NOTICE_KEY, true);
        void vscode.window.showInformationMessage(
            'The Package.swift in this folder is not marked as generated by VSXcode, so VSXcode leaves it alone and sets up no code completion for the Xcode project. Generate Package.swift shows the difference and asks before replacing it.',
            'Generate Package.swift'
        ).then((choice) => {
            if (choice === 'Generate Package.swift') {
                void vscode.commands.executeCommand('vsxcode.createFromXcodeproj');
            }
        });
    };
    /** Whether VSXcode's own client runs: from a start that succeeded until a start fails or the mode ends. */
    let ownClientRuns = false;
    /** The editor's folders of workspaces no longer opened are looked for once in a window. */
    let unusedTreesLookedFor = false;
    // Beside the start and never awaited by it; one pass at a time.
    let exclusionsChain: Promise<void> = Promise.resolve();
    let exclusionsWarned = false;
    const leftOutSaid = new Set<string>();
    const writeExclusions = async (plan: ExclusionsPlan, logger: (message: string) => void): Promise<boolean> => {
        try {
            await vscode.workspace.getConfiguration(EXCLUSIONS_SECTION).update(EXCLUSIONS_KEY, plan.next, vscode.ConfigurationTarget.Workspace);
            return true;
        } catch (error) {
            const reason = (error as { message?: string }).message || String(error);
            logger(`[swift-extension] could not write ${EXCLUSIONS_SECTION}.${EXCLUSIONS_KEY}: ${reason}`);
            if (!exclusionsWarned) {
                exclusionsWarned = true;
                void vscode.window.showWarningMessage(`VSXcode could not keep the Swift extension off this workspace's packages. ${reason}`);
            }
            return false;
        }
    };
    const rememberExclusions = async (entries: readonly string[]): Promise<void> => {
        await context.workspaceState.update(EXCLUSIONS_STATE_KEY, entries.length > 0 ? [...entries] : undefined);
    };
    const remembered = (): string[] => context.workspaceState.get<string[]>(EXCLUSIONS_STATE_KEY) ?? [];
    const workspaceExclusions = (): unknown => vscode.workspace.getConfiguration(EXCLUSIONS_SECTION).inspect<unknown>(EXCLUSIONS_KEY)?.workspaceValue;
    const servedByVSXcode = (): boolean => languageMode === 'in-memory' && ownClientRuns && workspaceManaged;

    // The Swift extension's server, turned off on request: VSXcode's write goes when its own client stops and returns when it runs.
    const serverOffState = (): ServerOffState | undefined => stateOf(context.workspaceState.get<unknown>(SERVER_STATE_KEY));
    const workspaceDisable = (): unknown => vscode.workspace.getConfiguration(SERVER_SECTION).inspect<unknown>(DISABLE_KEY)?.workspaceValue;
    /** Writes or removes the workspace's value; VS Code's reason when it refuses, which is logged. */
    const writeDisable = async (value: true | undefined, logger: (message: string) => void): Promise<string | undefined> => {
        try {
            await vscode.workspace.getConfiguration(SERVER_SECTION).update(DISABLE_KEY, value, vscode.ConfigurationTarget.Workspace);
            return undefined;
        } catch (error) {
            const reason = (error as { message?: string }).message || String(error);
            logger(`[swift-extension] could not write ${DISABLE_SETTING}: ${reason}`);
            return reason;
        }
    };
    /** Applies a plan to the setting and the state; false when its write failed, which leaves the state as it was. */
    const applyServerOffPlan = async (plan: ServerOffPlan, why: string, logger: (message: string) => void): Promise<boolean> => {
        if (plan.write && (await writeDisable(true, logger)) !== undefined) { return false; }
        if (plan.remove && (await writeDisable(undefined, logger)) !== undefined) { return false; }
        if (JSON.stringify(plan.next) !== JSON.stringify(serverOffState())) {
            await context.workspaceState.update(SERVER_STATE_KEY, plan.next);
        }
        if (plan.write) {
            logger(`[swift-extension] ${why}: the Swift extension's language server is off again in this workspace, as asked (${DISABLE_SETTING})`);
        } else if (plan.remove) {
            logger(`[swift-extension] ${why}: turned the Swift extension's language server back on (removed the ${DISABLE_SETTING} VSXcode wrote)`);
        } else if (plan.forgotten) {
            logger(`[swift-extension] ${DISABLE_SETTING} was changed outside VSXcode, which no longer turns that server off here`);
        }
        return true;
    };

    /** Brings VSXcode's entries to the package folders there are, and writes again a turning off of that extension's server asked for, while its own client runs beside the Swift extension. */
    const syncSwiftExclusions = (why: string): Promise<void> => {
        exclusionsChain = exclusionsChain.then(async () => {
            const due = (): boolean => servedByVSXcode() && vscode.extensions.getExtension(SWIFT_EXTENSION_ID) !== undefined;
            if (!due()) { return; }
            await applyServerOffPlan(planOnStart(serverOffState(), workspaceDisable(), rootManifest(projectRoot) !== 'none'), why, log);
            // The same package folders the language support serves the manifests of.
            const folders = packageFolders(projectRoot, await walkTargetDirectory(projectRoot, isPackageManifest));
            // Read again after the walk: the mode can have ended, or the start failed, meanwhile.
            if (!due()) { return; }
            const { entries, leftOut } = wantedEntries(projectRoot, folders);
            for (const { folder, why: reason } of leftOut) {
                if (!leftOutSaid.has(folder)) {
                    leftOutSaid.add(folder);
                    log(`[swift-extension] no ${EXCLUSIONS_KEY} entry for ${folder}: ${reason}`);
                }
            }
            const plan = planExclusions(workspaceExclusions(), remembered(), entries);
            if (plan.changed && !(await writeExclusions(plan, log))) { return; }
            await rememberExclusions(plan.remembered);
            if (plan.changed) {
                log(`[swift-extension] ${why}: the Swift extension is kept off the workspace's packages${plan.added.length > 0 ? `, added ${plan.added.join(', ')}` : ''}${plan.removed.length > 0 ? `, removed ${plan.removed.join(', ')}` : ''}`);
            }
        }).catch((error) => log(`[swift-extension] ${(error as { message?: string }).message || String(error)}`));
        return exclusionsChain;
    };
    /** Takes back VSXcode's entries and server-off write once its own client stops: they'd take files from the only server. */
    const removeSwiftExclusions = (why: string, logger: (message: string) => void = log): Promise<void> => {
        exclusionsChain = exclusionsChain.then(async () => {
            if (!vscode.extensions.getExtension(SWIFT_EXTENSION_ID)) { return; }
            await applyServerOffPlan(planOnStop(serverOffState(), workspaceDisable()), why, logger);
            const mine = remembered();
            if (mine.length === 0) { return; }
            const plan = planRemoval(workspaceExclusions(), mine);
            if (plan.changed && !(await writeExclusions(plan, logger))) { return; }
            await rememberExclusions(plan.remembered);
            if (plan.changed) {
                logger(`[swift-extension] ${why}: removed the ${EXCLUSIONS_KEY} entries VSXcode wrote (${plan.removed.join(', ')})`);
            }
        }).catch((error) => logger(`[swift-extension] ${(error as { message?: string }).message || String(error)}`));
        return exclusionsChain;
    };
    removeSwiftExclusionsFor = (logger) => removeSwiftExclusions(FILE_BASED_SUPPORT, logger);
    /** Takes VSXcode's turning off of the Swift extension's server back where VSXcode's own client is not serving the window. */
    const takeBackServerOff = (why: string): Promise<void> => {
        exclusionsChain = exclusionsChain.then(async () => {
            if (!vscode.extensions.getExtension(SWIFT_EXTENSION_ID) || servedByVSXcode()) { return; }
            await applyServerOffPlan(planOnStop(serverOffState(), workspaceDisable()), why, log);
        }).catch((error) => log(`[swift-extension] ${(error as { message?: string }).message || String(error)}`));
        return exclusionsChain;
    };
    // A Package.swift that comes or goes, or a folder created or deleted as a whole (a rename or move), brings one walk.
    let exclusionsTimer: ReturnType<typeof setTimeout> | undefined;
    let exclusionsSince: number | undefined;
    const packageFoldersMayHaveChanged = (changedPath: string, kind: 'created' | 'changed' | 'deleted'): void => {
        if (languageMode !== 'in-memory') { return; }
        // Only the set of package folders matters here, not a manifest's text.
        const event = packageEventOf(path.relative(projectRoot, changedPath), kind, () => {
            try { return fs.statSync(changedPath).isDirectory(); } catch { return false; }
        }, (name) => RECONCILE_SKIP_DIRS.has(name) || OPAQUE_DIR_EXTENSIONS.has(path.extname(name).toLowerCase()));
        if (event !== 'folders') { return; }
        const now = Date.now();
        exclusionsSince ??= now;
        if (exclusionsTimer) { clearTimeout(exclusionsTimer); }
        exclusionsTimer = setTimeout(() => {
            exclusionsTimer = undefined;
            exclusionsSince = undefined;
            void syncSwiftExclusions('a package folder came or went');
        }, Math.max(0, Math.min(300, exclusionsSince + 2000 - now)));
    };
    context.subscriptions.push({ dispose: () => { if (exclusionsTimer) { clearTimeout(exclusionsTimer); } } });
    // The gated regeneration, so a workspace VSXcode doesn't manage stays untouched; it writes the settings too.
    let swiftExtensionThere = vscode.extensions.getExtension(SWIFT_EXTENSION_ID) !== undefined;
    context.subscriptions.push(vscode.extensions.onDidChange(() => {
        const there = vscode.extensions.getExtension(SWIFT_EXTENSION_ID) !== undefined;
        const appeared = there && !swiftExtensionThere;
        swiftExtensionThere = there;
        if (appeared && languageMode === 'package') {
            log('[sourcekit-lsp] the Swift extension is there now: generating the package and its settings again');
            regeneratePackageSwift('[swift-extension]');
        } else if (appeared && languageMode === 'in-memory') {
            // Its setting can be written only now that the extension is there.
            void syncSwiftExclusions('the Swift extension is there now');
            // Where VSXcode's own client is not serving (a start that failed while the extension was away), its write goes.
            void takeBackServerOff("the Swift extension is there now while VSXcode's own server is not running");
        }
    }));

    // Editing entities rewrites only files inside the bundle, which the bundle-level watcher never sees and pbxproj never records — so nothing else re-runs codegen.
    const watchModelContents = (): vscode.Disposable[] => {
        const modelContentsWatcher = vscode.workspace.createFileSystemWatcher('**/*.xcdatamodeld/**');
        let modelContentsTimer: ReturnType<typeof setTimeout> | undefined;
        const onModelContentsEvent = (): void => {
            if (modelContentsTimer) { clearTimeout(modelContentsTimer); }
            // Xcode rewrites several inner files per edit.
            modelContentsTimer = setTimeout(() => {
                modelContentsTimer = undefined;
                regeneratePackageSwift('[model-contents]');
            }, 500);
        };
        return [
            modelContentsWatcher,
            modelContentsWatcher.onDidChange(onModelContentsEvent),
            modelContentsWatcher.onDidCreate(onModelContentsEvent),
            modelContentsWatcher.onDidDelete(onModelContentsEvent),
            { dispose: () => { if (modelContentsTimer) { clearTimeout(modelContentsTimer); } } }
        ];
    };

    // Swift entries the user chose to keep although their files are gone; startup doesn't ask about them again.
    const SWIFT_KEPT_ENTRIES_KEY = 'swiftSyncKeptEntries';

    // Catch-up repair for what the watchers missed; the gone-entry notification isn't awaited, and only onRequest re-asks and adds.
    const reconcileProjectFiles = async (onRequest = false): Promise<string | null> => {
        const swift = await reconcileSwiftFiles(projectRoot, log, {
            askAgain: onRequest,
            adds: onRequest,
            kept: {
                get: () => context.workspaceState.get<string[]>(SWIFT_KEPT_ENTRIES_KEY, []),
                set: async (ids) => { await context.workspaceState.update(SWIFT_KEPT_ENTRIES_KEY, [...ids]); }
            },
            confirmRemoval: async (entries) => {
                const names = entries.map((entry) => (entry.targets.length > 0 ? `${entry.fileName} (${entry.targets.join(', ')})` : entry.fileName));
                const listed = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
                const noun = entries.length === 1 ? 'Swift file the Xcode project lists no longer exists' : `Swift files the Xcode project lists no longer exist`;
                const choice = await vscode.window.showWarningMessage(
                    `VSXcode: ${entries.length === 1 ? 'A' : entries.length} ${noun}: ${listed}. Remove the project ${entries.length === 1 ? 'entry' : 'entries'}?`,
                    'Remove',
                    'Keep'
                );
                // The notification outlives a switch to "Keep it a SwiftPM package", which promised no more writes.
                if (!workspaceManaged) {
                    log('[project-sync] the workspace is no longer managed; ignoring the answer about stale Swift entries');
                    return undefined;
                }
                return choice === 'Remove' ? 'remove' : choice === 'Keep' ? 'keep' : undefined;
            },
            onRemoved: (count) => {
                log(`[project-sync] removed ${count} stale Swift entr${count === 1 ? 'y' : 'ies'}`);
                regeneratePackageSwift('[project-sync]');
                vscode.window.showInformationMessage(`VSXcode: removed ${count} stale Swift entr${count === 1 ? 'y' : 'ies'} from the Xcode project.`);
            }
        });
        const dataModels = await reconcileDataModels(projectRoot, log, { adds: onRequest });

        const changes: string[] = [];
        if (swift.repointed > 0) { changes.push(`re-pointed ${swift.repointed} renamed folder(s)`); }
        if (swift.caseFixed > 0) { changes.push(`fixed the letter case of ${swift.caseFixed} Swift file(s) or folder(s)`); }
        if (swift.rehomed > 0) { changes.push(`re-homed ${swift.rehomed} moved Swift file(s)`); }
        if (swift.added > 0) { changes.push(`added ${swift.added} Swift file(s)`); }
        if (dataModels.added > 0) { changes.push(`added ${dataModels.added} Core Data model(s)`); }
        if (dataModels.updated > 0) { changes.push(`refreshed ${dataModels.updated} Core Data model(s)`); }
        if (dataModels.removed > 0) { changes.push(`removed ${dataModels.removed} stale Core Data model(s)`); }
        // Sync Files reports entries put to the user, so it never claims everything is in sync while the notification shows.
        const pending = onRequest && swift.asked > 0
            ? `${swift.asked} Swift entr${swift.asked === 1 ? 'y points' : 'ies point'} at a missing file; see the notification.`
            : null;
        if (changes.length === 0) { return pending ? `VSXcode: ${pending}` : null; }

        regeneratePackageSwift('[project-sync]');
        const summary = `VSXcode: ${changes.join(', ')} in the Xcode project.`;
        return pending ? `${summary} ${pending}` : summary;
    };

    let projectFileSync: vscode.Disposable[] = [];
    const startProjectFileSync = (): void => {
        if (projectFileSync.length > 0) { return; }
        projectFileSync = [
            ...createSwiftFileWatcher(projectRoot, log),
            ...createDataModelWatcher(projectRoot, log, () => regeneratePackageSwift('[datamodel-sync]')),
            ...watchModelContents()
        ];
        reconcileProjectFiles()
            .then((summary) => {
                if (summary) {
                    vscode.window.showInformationMessage(summary);
                }
            })
            .catch((error) => {
                const message = (error as { message?: string }).message || String(error);
                log(`[project-sync] reconcile failed: ${message}`);
            });
    };
    const stopProjectFileSync = (): void => {
        for (const disposable of projectFileSync) { disposable.dispose(); }
        projectFileSync = [];
    };
    context.subscriptions.push({ dispose: stopProjectFileSync });

    // ── SwiftPM-generated projects ────────────────────────────

    const askAboutSwiftPMProject = async ({ projectFile, mode, entries }: SwiftPMProjectPrompt): Promise<SwiftPMProjectChoice | undefined> => {
        const fully = 'Use VSXcode fully';
        const keep = 'Keep it a SwiftPM package';
        const listing = entries.length > 0
            ? entries.map(({ file, backup }) => `${file}\n    → ${path.basename(backup)}`)
            : ['None of these files exist yet, so nothing needs a backup.'];
        const choice = await vscode.window.showWarningMessage(
            `${projectFile} was generated by SwiftPM. How should VSXcode treat this workspace?`,
            {
                modal: true,
                detail: [
                    mode === 'package'
                        ? `${fully}: first copies each of these files to a backup beside it, then turns on everything — a generated Package.swift, SourceKit-LSP settings, build tasks and file sync.`
                        : `${fully}: first copies each of these files to a backup beside it, then turns on everything — VSXcode's own language support, build tasks and file sync. VSXcode generates no Package.swift and writes no SourceKit-LSP settings here, so Package.swift stays the package's own.`,
                    '',
                    ...listing,
                    '',
                    `${keep}: VSXcode changes nothing in this workspace and remembers your choice. Its commands still work if you run them yourself, and the Generate Package.swift command offers these options again.`
                ].join('\n')
            },
            fully,
            keep
        );
        return choice === fully ? 'full' : choice === keep ? 'keep' : undefined;
    };

    const swiftPMProjects = createSwiftPMProjects({
        projectRoot,
        store: context.workspaceState,
        swiftExtensionThere: () => vscode.extensions.getExtension(SWIFT_EXTENSION_ID) !== undefined,
        workspaceSettingsFile: () => {
            const workspaceFile = vscode.workspace.workspaceFile;
            return workspaceFile && workspaceFile.scheme === 'file'
                ? workspaceFile.fsPath
                : path.join(projectRoot, '.vscode', 'settings.json');
        },
        ask: askAboutSwiftPMProject,
        log
    });

    /** Asks about a SwiftPM-generated project; undefined when backing up failed, which leaves the workspace unchanged. */
    const decideSwiftPMProject = async (projectFile: string, askEvenIfChosen: boolean, mode: () => Promise<LanguageMode>): Promise<SwiftPMProjectDecision | undefined> => {
        try {
            const decision = await swiftPMProjects.decide(projectFile, askEvenIfChosen, mode);
            if (decision.backups.length > 0) {
                const names = decision.backups.map((backup) => path.relative(projectRoot, backup)).join(', ');
                vscode.window.showInformationMessage(`VSXcode backed up ${names} before managing ${projectFile}.`);
            }
            return decision;
        } catch (error) {
            const message = (error as { message?: string }).message || String(error);
            log(`[swiftpm] ${projectFile}: ${message}`);
            vscode.window.showErrorMessage(`VSXcode left ${projectFile} unchanged because backing up its files failed: ${message}`);
            return undefined;
        }
    };

    /** Turns on what VSXcode does on its own; Package.swift generation stays with the caller. */
    const manageWorkspace = async (): Promise<void> => {
        if (workspaceManaged) { return; }
        workspaceManaged = true;
        void initializeSwiftFormatProfile();
        ensureTerminalSkipsBuildCommands();
        startProjectFileSync();
        await autoConfigureBuildTasks(context.workspaceState, sidebarProvider);
        await reconcileSelectionWithProject();
    };

    const leaveWorkspaceUnmanaged = (): void => {
        workspaceManaged = false;
        stopProjectFileSync();
        // A workspace left to itself has no language server of VSXcode's either; the mode ends in this step, its stop follows.
        void leaveInMemoryMode('the workspace is kept as a SwiftPM package');
    };

    /** The toolchain the in-memory mode was decided for, kept for every later start. */
    let languageToolchain: LanguageToolchain | undefined;
    /** The in-memory mode's watcher of every path in the workspace. */
    let diskWatcher: vscode.Disposable | undefined;
    /** Activation has finished its setup and found nothing selected: from here a refresh request may begin the start. */
    let laterStartArmed = false;
    /** The check of the selection the window opened with against the simulators there are; none where nothing was stored. */
    let destinationChecked: Promise<void> | undefined;

    // ── A workspace still in package mode by VSXcode's manifest, on a toolchain that serves it from memory ──
    /** Workspace state: Keep was chosen, or a Generate command run: the offer to remove the generated package does not come again. */
    const GENERATED_PACKAGE_KEPT_KEY = 'generatedPackageKept';
    /** Workspace state: VSXcode removed its generated package; the root's `.build` and `Package.resolved` go at the next start. */
    const GENERATED_PACKAGE_REMOVED_KEY = 'generatedPackageRemoved';
    const swiftPMProjectsHere = (): string[] =>
        swiftPMOwnedProjects(projectRoot, context.workspaceState.get<Record<string, string>>(SWIFTPM_PROJECT_CHOICES_KEY) ?? {});

    /** Renamed out of the workspace first so the deletion events (`.build` is a build input) land before the first build (measured). */
    const removeLeftovers = async (): Promise<void> => {
        if (!context.workspaceState.get<boolean>(GENERATED_PACKAGE_REMOVED_KEY)) {
            return;
        }
        await context.workspaceState.update(GENERATED_PACKAGE_REMOVED_KEY, undefined);
        // A Package.swift written or put back since: what lies beside it is that package's.
        const manifest = rootManifest(projectRoot);
        if (manifest !== 'none') {
            log(`[package] .build and Package.resolved are kept: the workspace root holds a Package.swift again (${manifest === 'managed' ? "VSXcode's" : 'not one VSXcode generated'})`);
            return;
        }
        const moved: string[] = [];
        for (const name of ['.build', 'Package.resolved']) {
            const place = path.join(projectRoot, name);
            if (!fs.existsSync(place)) {
                continue;
            }
            const away = path.join(os.tmpdir(), `vsxcode-removed-${process.pid}-${Date.now()}-${name.replace(/^\./, '')}`);
            try {
                fs.renameSync(place, away);
                void fsp.rm(away, { recursive: true, force: true }).catch(() => undefined);
            } catch {
                await fsp.rm(place, { recursive: true, force: true }).catch(() => undefined);
            }
            moved.push(name);
        }
        log(`[package] what the removed Package.swift left is gone: ${moved.join(', ') || 'nothing was there'}`);
    };

    /** Also drops the user-level arguments the settings pass copied into the workspace and pre-3.12.1 `serverArguments` blocks. */
    const removeSettingsBlocks = async (): Promise<boolean> => {
        let removed = false;
        const swift = vscode.workspace.getConfiguration('swift');
        const build = swift.inspect<unknown>('buildArguments');
        const rest = destinationBuildArguments(build?.workspaceValue, build?.globalValue, undefined);
        if (build?.workspaceValue !== undefined && rest !== null && !sameArguments(build.workspaceValue, rest)) {
            try {
                await swift.update('buildArguments', rest, vscode.ConfigurationTarget.Workspace);
                removed = true;
            } catch (error) {
                log(`[package] could not write swift.buildArguments: ${(error as { message?: string }).message || String(error)}`);
            }
        }
        const lsp = vscode.workspace.getConfiguration('swift.sourcekit-lsp');
        const server = lsp.inspect<unknown>('serverArguments')?.workspaceValue;
        const serverOwn = withoutDestinationArguments(server);
        if (Array.isArray(server) && serverOwn !== null && serverOwn.length < server.length) {
            try {
                await lsp.update('serverArguments', serverOwn.length > 0 ? serverOwn : undefined, vscode.ConfigurationTarget.Workspace);
                removed = true;
            } catch (error) {
                log(`[package] could not write swift.sourcekit-lsp.serverArguments: ${(error as { message?: string }).message || String(error)}`);
            }
        }
        if (removed && !vscode.workspace.workspaceFile) {
            const settingsFile = path.join(projectRoot, '.vscode', 'settings.json');
            try {
                if (Object.keys(JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as object).length === 0) {
                    fs.rmSync(settingsFile);
                    if (fs.readdirSync(path.dirname(settingsFile)).length === 0) {
                        fs.rmdirSync(path.dirname(settingsFile));
                    }
                }
            } catch {
                // Not there, or not one VSXcode can read: it stays.
            }
        }
        return removed;
    };

    /** A removal under way: a second one (the command again, or the notice's Remove meanwhile) does nothing. */
    let removing = false;
    /** Refused while a file is unsaved: a reload lost an unsaved edit in a window running a development extension (measured). */
    const removeGeneratedPackage = async (from: 'notice' | 'command'): Promise<void> => {
        if (languageMode === 'in-memory') {
            const removed = await removeSettingsBlocks();
            log(`[package] remove generated package files: ${removed ? "VSXcode's settings block removed" : 'nothing of VSXcode\'s was left'}`);
            void vscode.window.showInformationMessage(removed
                ? "VSXcode removed the SourceKit-LSP settings it had written for the generated package."
                : 'Nothing VSXcode generated for a package is left in this workspace.');
            return;
        }
        if (removing) {
            log('[package] remove generated package files: a removal is already under way');
            return;
        }
        removing = true;
        try {
            await removeGeneratedPackageNow(from);
        } finally {
            removing = false;
        }
    };
    const removeGeneratedPackageNow = async (from: 'notice' | 'command'): Promise<void> => {
        const blocked = generatedPackageRemovalBlocked(rootManifest(projectRoot), swiftPMProjectsHere);
        if (blocked) {
            log(`[package] remove generated package files: nothing removed, ${blocked}`);
            void vscode.window.showInformationMessage(`Nothing was removed: ${blocked}.`);
            return;
        }
        if (from === 'command') {
            const probe = await probeLanguageToolchain();
            if ('unfit' in probe) {
                log(`[package] remove generated package files: nothing removed, ${probe.unfit}`);
                void vscode.window.showInformationMessage(
                    `Nothing was removed: ${probe.unfit}. With this toolchain the next window would generate the package again.`);
                return;
            }
        }
        // A notebook's cells are its own documents: the notebook is counted once.
        const unsaved = vscode.workspace.textDocuments.filter((document) => document.isDirty && document.uri.scheme !== 'vscode-notebook-cell').length
            + (vscode.workspace.notebookDocuments ?? []).filter((notebook) => notebook.isDirty).length;
        if (unsaved > 0) {
            log(`[package] remove generated package files: nothing removed, ${unsaved} file(s) unsaved`);
            void vscode.window.showWarningMessage(
                `${unsaved} file(s) have unsaved changes, which reloading the window would lose. Save or close them, then remove the generated package again (VSXcode: Remove Generated Package Files).`);
            return;
        }
        packageWritesStopped = true;
        await (packageGenerationChains.get(path.resolve(projectRoot)) ?? Promise.resolve());
        // Asked again now that no generation runs, and deleted with nothing awaited in between.
        const deletion = deleteGeneratedManifest(projectRoot, swiftPMProjectsHere);
        if (deletion.outcome === 'kept') {
            packageWritesStopped = false;
            log(`[package] remove generated package files: nothing removed, ${deletion.reason}`);
            void vscode.window.showWarningMessage(`The generated package was not removed: ${deletion.reason}.`);
            return;
        }
        await removeSettingsBlocks();
        await context.workspaceState.update(GENERATED_PACKAGE_REMOVED_KEY, true);
        log(deletion.outcome === 'deleted'
            ? "[package] removed the generated Package.swift and VSXcode's settings block; .build and Package.resolved go when the window starts again"
            : "[package] the generated Package.swift was already gone; VSXcode's settings block removed; .build and Package.resolved go when the window starts again");
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
    };

    /** The offer, once per workspace until it is answered with Keep: VSXcode's manifest, on a toolchain that serves the project from memory. */
    const offerRemoval = async (): Promise<void> => {
        if (context.workspaceState.get<boolean>(GENERATED_PACKAGE_KEPT_KEY)
            || generatedPackageRemovalBlocked(rootManifest(projectRoot), swiftPMProjectsHere)) {
            return;
        }
        const probe = await probeLanguageToolchain();
        if ('unfit' in probe || languageMode !== 'package' || packageWritesStopped || rootManifest(projectRoot) !== 'managed') {
            return;
        }
        log('[package] offering to remove the generated package: the selected Xcode needs nothing generated in the folder');
        const choice = await vscode.window.showInformationMessage(
            'This workspace uses file-based language support: a Package.swift that VSXcode generated. That is deprecated, and with this Xcode VSXcode needs nothing generated in the folder. Remove the generated package and reload the window?',
            'Remove and Reload', 'Keep'
        );
        if (choice === 'Keep') {
            await context.workspaceState.update(GENERATED_PACKAGE_KEPT_KEY, true);
            log('[package] the generated package is kept: the offer to remove it does not come again here (VSXcode: Remove Generated Package Files does it)');
        } else if (choice === 'Remove and Reload') {
            await removeGeneratedPackage('notice');
        }
    };

    /** Refreshes existing DerivedData and Runs workspace markers so another window's 30-day sweep keeps them, without creating folders or touching the workspace. */
    const refreshExistingWorkspaceMarkers = async (): Promise<void> => {
        const workspaceDerivedData = derivedDataWorkspacePath(projectRoot);
        let hasWorkspaceDerivedData = false;
        try {
            hasWorkspaceDerivedData = (await fsp.stat(workspaceDerivedData)).isDirectory();
        } catch { /* no build DerivedData tree for this workspace yet */ }
        if (hasWorkspaceDerivedData) {
            await writeWorkspaceMarker(workspaceDerivedData, projectRoot).catch((error) => {
                const message = (error as { message?: string }).message || String(error);
                log(`[derived-data] could not refresh workspace marker: ${message}`);
            });
        }
        const workspaceRuns = runsPathForWorkspace(projectRoot);
        let hasWorkspaceRuns = false;
        try {
            hasWorkspaceRuns = (await fsp.stat(workspaceRuns)).isDirectory();
        } catch { /* no Run Records tree for this workspace yet */ }
        if (hasWorkspaceRuns) {
            await writeWorkspaceMarker(workspaceRuns, projectRoot).catch((error) => {
                const message = (error as { message?: string }).message || String(error);
                log(`[run-records] could not refresh workspace marker: ${message}`);
            });
        }
    };

    // Once the workspace is managed, auto-configure, then generate Package.swift for the resolved
    // destination — sequenced so SourceKit-LSP matches the auto-picked device
    // (e.g. cleared to the host SDK for a macOS-only project). Non-blocking.
    void (async () => {
        // Before the in-memory mode starts: the events for what goes come before the window's first build.
        await removeLeftovers();
        // Refresh existing DerivedData and Runs markers before SwiftPM/mode branching so SwiftPM-kept workspaces keep active trees too.
        await refreshExistingWorkspaceMarkers();
        // Asked lazily: a workspace kept as a SwiftPM package is settled without it, so no probe runs there.
        let decided: Promise<LanguageModeDecision> | undefined;
        const decideMode = (): Promise<LanguageModeDecision> => {
            decided ??= (async () => {
                if (rootManifest(projectRoot) === 'managed') {
                    return decideLanguageMode('managed', undefined);
                }
                const probe = await probeLanguageToolchain();
                // Read again after the probe: a Generate command may have written the manifest meanwhile.
                return decideLanguageMode(rootManifest(projectRoot), probe);
            })();
            return decided;
        };
        // With no project at the root (one created deeper in the tree started this setup), there is nothing to ask about.
        const projectFile = firstXcodeProject();
        if (projectFile) {
            const decision = await decideSwiftPMProject(projectFile, false, async () => (await decideMode()).mode);
            if (!decision || decision.outcome === 'keep' || decision.outcome === 'dismissed') {
                // An earlier window's turning off of the Swift extension's server would leave this one with none.
                void takeBackServerOff('the workspace is not managed');
                return;
            }
        }
        // Before managing, whose file sync would otherwise regenerate Package.swift while the start is under way.
        const { mode, why, toolchain } = await decideMode();
        log(`[language] ${why}`);
        if (mode === 'package') {
            void offerRemoval().catch((error) => log(`[package] ${(error as { message?: string }).message || String(error)}`));
        }
        if (mode === 'in-memory' && toolchain) {
            languageToolchain = toolchain;
            languageMode = 'in-memory';
            // A synchronized folder gains and loses files without a project-file change, and any change makes the build
            // output older than the workspace: every path goes to the support, which knows what counts.
            const watcher = vscode.workspace.createFileSystemWatcher('**/*');
            const report = (kind: 'created' | 'changed' | 'deleted') => (uri: vscode.Uri): void => {
                void languageSupport?.then((running) => running?.diskChanged(uri.fsPath, kind));
                packageFoldersMayHaveChanged(uri.fsPath, kind);
            };
            diskWatcher = vscode.Disposable.from(
                watcher, watcher.onDidCreate(report('created')), watcher.onDidChange(report('changed')), watcher.onDidDelete(report('deleted'))
            );
            context.subscriptions.push(diskWatcher);
        }
        const selected = (): boolean => context.workspaceState.get<BuildTaskConfig>('buildTaskConfig') !== undefined;
        // Begun before the start, whose builds wait for it; nothing here does. Without a selection the setup picks from what exists.
        if (selected()) {
            destinationChecked ??= reconcileDestination();
        }
        // A stored selection lets the start run beside the setup; without one it waits for the setup's pick.
        const early = languageToolchain && selected() ? beginLanguageSupport(languageToolchain) : undefined;
        // The mode is decided, and a start with a stored selection has begun: the Testing view's source may answer.
        settleLanguageMode();
        await manageWorkspace();
        if (languageToolchain) {
            // A Generate command run meanwhile has ended the mode, and with it whatever had begun.
            if (languageMode !== 'in-memory') { return; }
            const start = early ?? (selected() ? beginLanguageSupport(languageToolchain) : undefined);
            if (!start) {
                log("[language] nothing is selected yet (a project, a target and a destination): VSXcode's language support starts once there is");
                laterStartArmed = true;
                // Until that start, the Swift extension's server is the only one: the start writes the setting again.
                void takeBackServerOff('nothing is selected yet');
                return;
            }
            await followStart(start.start, 'could not start', start.generation);
            return;
        }
        // Over a kept manifest no settings pass runs, which would take out the entries an in-memory window wrote here.
        let projectText: string | undefined;
        try { projectText = projectFile ? fs.readFileSync(definitionFileOf(path.join(projectRoot, projectFile)).path, 'utf8') : undefined; } catch { projectText = undefined; }
        if (keepsRootManifest(projectRoot, projectText)) {
            void removeSwiftExclusions(`${FILE_BASED_SUPPORT} over a Package.swift VSXcode did not write`).then(() => noteSwiftServerOff(log));
        }
        // A Generate command can switch the workspace to keep while build tasks are configured, so the run checks again.
        await generatePackageSwift(projectRoot, 'Debug', true, currentDestinationType(context.workspaceState), log, { onlyIf: () => workspaceManaged }).catch(() => {});
    })().finally(() => settleLanguageMode());

    function beginLanguageSupport(toolchain: LanguageToolchain): { start: Promise<LanguageSupport>; generation: number } {
        const generation = (supportGeneration += 1);
        resolvedLanguageSupport = undefined;
        const start = startInMemoryLanguageSupport(toolchain, generation);
        // Kept from the first moment: a window closed during the start stops what the start brings up, and a refresh
        // asked for meanwhile runs once it resolves.
        languageSupport = start.then(
            (running) => {
                if (generation === supportGeneration && !windowClosing && languageMode === 'in-memory') {
                    resolvedLanguageSupport = running;
                }
                return running;
            },
            () => undefined
        );
        return { start, generation };
    }

    beginLanguageSupportLater =(): void => {
        const toolchain = languageToolchain;
        if (!laterStartArmed || languageSupport || !toolchain || !workspaceManaged || languageMode !== 'in-memory'
            || !context.workspaceState.get<BuildTaskConfig>('buildTaskConfig')) {
            return;
        }
        laterStartArmed = false;
        const begun = beginLanguageSupport(toolchain);
        void followStart(begun.start, 'could not start', begun.generation);
    };

    /** Keeps the Swift extension off the packages once a start succeeds, beside the start; tells the user of one that fails. */
    async function followStart(start: Promise<LanguageSupport>, what: string, generation: number): Promise<void> {
        let failure: { error: unknown } | undefined;
        try {
            await start;
        } catch (error) {
            failure = { error };
        }
        // Superseded meanwhile (a newer start, a leave, the window's end): this start decides nothing and reports nothing.
        if (generation !== supportGeneration) { return; }
        // The mode can have ended while the start was under way (a Generate command, Keep): what ended it stops what
        // the start brought up, and a start that failed then is nobody's to hear of.
        if (languageMode !== 'in-memory') { return; }
        if (failure) {
            languageSupportFailed(failure.error, what);
            return;
        }
        ownClientRuns = true;
        void syncSwiftExclusions('the language support started');
        if (!unusedTreesLookedFor) {
            unusedTreesLookedFor = true;
            // Beside everything else: nothing waits for it.
            removeUnusedWorkspaceTrees({
                bases: [path.dirname(indexPathForWorkspace(projectRoot)), derivedSourcesBasePath(), derivedDataBasePath(), runsBasePath()],
                ownKey: workspaceKey(projectRoot),
                log
            }).catch((error) => log(`[workspace-trees] ${(error as { message?: string }).message || String(error)}`));
        }
    }

    /**
     * Generates nothing in its place: the Swift extension is optional, so a package may have no server behind it, and
     * the folder would keep generated files for good. The mode stays, with no client running.
     */
    function languageSupportFailed(error: unknown, what: string): void {
        const reason = (error as { message?: string }).message || String(error);
        ownClientRuns = false;
        // The Swift extension's server is then the only one that can answer for the packages.
        void removeSwiftExclusions(`the language support ${what}`);
        log(`[language] VSXcode's language support ${what}: ${reason}`);
        void vscode.window.showWarningMessage(
            `VSXcode's language support ${what}: ${reason}. Try again, or generate Package.swift to use the Swift extension's language server instead.`,
            'Try Again', 'Generate Package.swift'
        ).then((choice) => {
            if (choice === 'Try Again') {
                void vscode.commands.executeCommand('vsxcode.restartLanguageServer');
            } else if (choice === 'Generate Package.swift') {
                void vscode.commands.executeCommand('vsxcode.createFromXcodeproj');
            }
        });
    }

    /** The client library gave up on SourceKit-LSP: as after a failed start, the Swift extension's server answers for the packages. */
    function languageSupportGone(generation: number): void {
        if (generation !== supportGeneration || languageMode !== 'in-memory') { return; }
        resolvedLanguageSupport = undefined;
        ownClientRuns = false;
        void removeSwiftExclusions("VSXcode's SourceKit-LSP stopped and is not started again");
        log("[language] VSXcode's SourceKit-LSP stopped and the client library will not start it again: run VSXcode: Restart Language Server to start it");
    }

    /** Ends the in-memory mode in the calling step; resolves, to whether the window was in it, once its processes are gone. */
    async function leaveInMemoryMode(why: string): Promise<boolean> {
        if (languageMode !== 'in-memory') { return false; }
        const running = languageSupport;
        // A start under way, or a restart, decides nothing from here, and none begins.
        supportGeneration += 1;
        languageMode = 'package';
        languageSupport = undefined;
        resolvedLanguageSupport = undefined;
        laterStartArmed = false;
        ownClientRuns = false;
        diskWatcher?.dispose();
        diskWatcher = undefined;
        void removeSwiftExclusions(`${OWN_SERVER_SUPPORT} ends: ${why}`);
        log(`[language] ${OWN_SERVER_SUPPORT} ends: ${why}`);
        // The tree becomes the scan's.
        testController.refresh();
        // Kept while it runs: the window's end waits for it as for the support's own stop.
        const stop = (async (): Promise<void> => {
            await (await running)?.stop().catch((error) => log(`[language] stopping failed: ${(error as { message?: string }).message || String(error)}`));
        })();
        stopping = stop;
        await stop;
        return true;
    }

    /**
     * Stops the language support, runs `between` and starts it again; requests made meanwhile wait for the new start.
     * After a start that failed there is nothing to stop, and this starts. A start that fails is told to the user, as
     * at activation. Rejects with what `between` threw.
     */
    async function restartLanguageSupport(between: () => Promise<void>): Promise<void> {
        const toolchain = languageToolchain;
        const previous = languageSupport;
        // Nothing to restart in package mode, nor while no start was begun: nothing is selected, or activation has not got there.
        if (languageMode !== 'in-memory' || !toolchain || !previous) {
            await between();
            return;
        }
        let failure: { error: unknown } | undefined;
        const generation = (supportGeneration += 1);
        resolvedLanguageSupport = undefined;
        const restarted = (async (): Promise<LanguageSupport> => {
            await (await previous)?.stop().catch((error) => log(`[language] stopping failed: ${(error as { message?: string }).message || String(error)}`));
            try {
                await between();
            } catch (error) {
                failure = { error };
            }
            return startInMemoryLanguageSupport(toolchain, generation);
        })();
        languageSupport = restarted.then(
            (running) => {
                if (generation === supportGeneration && !windowClosing && languageMode === 'in-memory') {
                    resolvedLanguageSupport = running;
                }
                return running;
            },
            () => undefined
        );
        await followStart(restarted, 'could not start again', generation);
        if (failure) {
            throw (failure as { error: unknown }).error;
        }
    }

    /** Starts VSXcode's own build server and SourceKit-LSP client for the stored selection; rejects when there is none or the start fails. */
    async function startInMemoryLanguageSupport(toolchain: LanguageToolchain, generation: number): Promise<LanguageSupport> {
        const developerDir = (await toolchainAtActivation)?.developerDir;
        // Checked before the start, never after it: a support that came up is stopped by whatever superseded it.
        if (generation !== supportGeneration || windowClosing) {
            throw new Error('superseded by a newer start of the language support');
        }
        if (!developerDir) {
            throw new Error('no Xcode is selected');
        }
        const checked = destinationChecked;
        return languageClientModule().startLanguageSupport({
            workspaceFolder,
            // Read at the start and at every refresh: the picks only store.
            selection: (): LanguageSelection | undefined => {
                const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
                return config && {
                    projectFilePath: definitionFileOf(path.join(projectRoot, config.projectFile)).path,
                    destination: getDestinationType(config),
                    schemeName: config.schemeName,
                    targetName: config.targetName,
                    configuration: buildConfigurationOf(config)
                };
            },
            developerDir,
            toolchain,
            extensionVersion: (context.extension.packageJSON as { version: string }).version,
            userActivity,
            // Read when a build is about to start, as the selection is. Another scheme, for the file in front, keeps the
            // selection's project, simulator and configuration and takes its own kind of destination.
            editorBuild: (other) => {
                const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
                if (!config) { return undefined; }
                const used: BuildTaskConfig = other
                    ? { ...config, schemeName: other.schemeName, destinationType: other.destination, isPhysicalDevice: other.destination === 'device' }
                    : config;
                const derivedData = editorDerivedDataPath(workspaceFolder.uri.fsPath);
                return {
                    commandLineFor: (action, skipPackageUpdates) => editorBuildCommandLine(used, derivedData, action, skipPackageUpdates),
                    listingFor: (scheme, action) => editorListingCommandLine(config.projectFile, scheme, derivedData, action, buildConfigurationOf(config))
                };
            },
            selectionChecked: checked && (() => checked),
            log,
            testsChanged: () => testController.refresh(),
            serverGone: () => languageSupportGone(generation)
        });
    }

    // Seed the rename detector so the very next pbxproj edit can be
    // compared against the current value (otherwise the first watcher
    // fire after activation would just seed without notifying). Guard
    // against the watcher racing this IIFE: if pbxproj is saved during
    // the parse, the watcher handler may set lastKnownPbxBundleId to a
    // newer value first; only seed if still unset to avoid overwriting
    // with a stale snapshot.
    (async () => {
        const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!current) { return; }
        const projectFilePath = definitionFileIfAny(path.join(projectRoot, current.projectFile));
        if (!projectFilePath) { return; }
        const seed = await parseBundleIdFromPbxproj(projectFilePath, current.targetName, buildConfigurationOf(current));
        if (seed && lastKnownPbxBundleId === undefined) {
            lastKnownPbxBundleId = seed;
            lastKnownBundleIdConfiguration = buildConfigurationOf(current);
        }
    })();

    /** Selection fields the loaded sidebar data depends on: the leftover-install warning and the Bundle ID row read them. */
    const SELECTION_FIELDS_IN_DATA: ReadonlyArray<keyof BuildTaskConfig> = [
        'targetName', 'productName', 'simulatorDevice', 'simulatorUdid', 'isPhysicalDevice', 'deviceIdentifier', 'destinationType',
        'buildConfiguration'
    ];

    /** Stores a selection and shows it at once; only a change of project drops the sidebar's data. */
    async function updateConfig(patch: Partial<BuildTaskConfig>): Promise<void> {
        const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!current) { return; }
        const next = { ...current, ...patch };
        // The memento holds the new selection as soon as update() is called; its promise only settles the save. The reload
        // for that selection starts in the same synchronous step, before awaiting it, so a wait on the newest load (the
        // leftover-app uninstall's) never sees the new selection without a load for it.
        const persisted = context.workspaceState.update('buildTaskConfig', next);
        if (next.projectFile !== current.projectFile) {
            // Every row's data belongs to the old project: drop it and let the tree load the new one.
            sidebarProvider.refresh();
        } else {
            // The data covers every target, so redraw now; only the leftover-install warning needs a reload, done in place.
            sidebarProvider.notifyConfigChanged();
            if (SELECTION_FIELDS_IN_DATA.some((field) => next[field] !== current[field])) {
                sidebarProvider.loadProjectData(next).catch((error) => log(`[sidebar] reload failed: ${error}`));
            }
        }
        await persisted;
        refreshLanguageSupport('[selection]');
    }

    /** The selected target's literal bundle id in every configuration, from the project file as it is now; none when unreadable. */
    async function everyConfigurationBundleIdOf(config: BuildTaskConfig): Promise<string[]> {
        const file = definitionFileIfAny(path.join(projectRoot, config.projectFile));
        if (!file) { return []; }
        try {
            return bundleIdsInEveryConfiguration(await fsp.readFile(file, 'utf8'), config.targetName);
        } catch {
            return [];
        }
    }

    /** Rebases the rename detector on the selected configuration's id, read now so a rename saved right after a pick still counts. */
    async function reseedBundleIdBaseline(): Promise<void> {
        const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!current) { return; }
        const file = definitionFileIfAny(path.join(projectRoot, current.projectFile));
        if (!file) { return; }
        const configuration = buildConfigurationOf(current);
        const id = await parseBundleIdFromPbxproj(file, current.targetName, configuration);
        if (id) {
            lastKnownPbxBundleId = id;
            lastKnownBundleIdConfiguration = configuration;
        }
    }

    /**
     * Replaces a configuration the project doesn't define (xcodebuild would silently build its default one), then the
     * product name, which can predate a PRODUCT_NAME edit, be an earlier version's `productName`, or be another configuration's.
     */
    async function reconcileSelectionWithProject(): Promise<void> {
        const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) { return; }
        try {
            const file = definitionFileIfAny(path.join(projectRoot, config.projectFile));
            if (!file) { return; }
            const contents = await fsp.readFile(file, 'utf8');
            const names = projectConfigurationNames(contents);
            const configuration = configurationForProject(config.buildConfiguration, names) ?? buildConfigurationOf(config);
            // Without the target (after Change Project, say) the configuration is still put right.
            const target = parseNativeTargets(contents).find((candidate) => candidate.name === config.targetName);
            const productName = target ? resolveProductName(contents, target, config.projectFile, configuration) : undefined;
            // Read again after the file: a pick made meanwhile names another target or configuration, which this is not about.
            const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!current || current.targetName !== config.targetName || current.projectFile !== config.projectFile
                || current.buildConfiguration !== config.buildConfiguration) { return; }
            const patch: Partial<BuildTaskConfig> = {};
            if (configuration !== buildConfigurationOf(current)) {
                log(`[build-configuration] ${current.projectFile} defines no configuration ${buildConfigurationOf(current)}: ${configuration} is selected in its place`);
                patch.buildConfiguration = configuration;
            }
            if (productName !== undefined && productName !== current.productName) {
                log(`[build-tasks] ${current.targetName} builds ${productName}, not ${current.productName}: the stored selection follows`);
                patch.productName = productName;
            }
            if (Object.keys(patch).length > 0) {
                await updateConfig(patch);
            }
            if (patch.buildConfiguration !== undefined) {
                await reseedBundleIdBaseline();
            }
        } catch (error) {
            log(`[build-tasks] the selection could not be checked against the project file: ${(error as { message?: string }).message || String(error)}`);
        }
    }

    /** Replaces a stored simulator the selected Xcode no longer lists as available (an Xcode upgrade removes old ones). Never rejects. */
    async function reconcileDestination(): Promise<void> {
        const stored = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!stored || getDestinationType(stored) !== 'simulator') { return; }
        try {
            const available = await listAvailableSimulators();
            // Read again after the listing: a device picked meanwhile stays.
            const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!current || getDestinationType(current) !== 'simulator'
                || current.simulatorUdid !== stored.simulatorUdid || current.simulatorDevice !== stored.simulatorDevice) { return; }
            const replacement = replacementSimulator({ name: current.simulatorDevice, udid: current.simulatorUdid }, available);
            if (!replacement) { return; }
            log(`[build-tasks] the simulator ${current.simulatorDevice} (${current.simulatorUdid || 'no identifier stored'}) is not among the available ones: ${replacement.name} (${replacement.udid}) is selected in its place`);
            await updateConfig({ simulatorDevice: replacement.name, simulatorUdid: replacement.udid });
        } catch (error) {
            log(`[build-tasks] the stored simulator could not be checked: ${(error as { message?: string }).message || String(error)}`);
        }
    }

    // ── Package.swift commands ────────────────────────────────

    /** A SwiftPM-generated project asks first, and the answer then applies to the workspace. */
    const generateFromCommand = async (rootPath: string, configurationName: string): Promise<void> => {
        void context.workspaceState.update(GENERATED_PACKAGE_KEPT_KEY, true);
        const asked: { decision?: SwiftPMProjectDecision } = {};
        const generation = generatePackageSwift(rootPath, configurationName, false, currentDestinationType(context.workspaceState), log, {
            swiftPMChoice: async (projectFile) => {
                // A failed backup leaves the workspace as it was, like a dismissed dialog.
                // The command leads into package mode, so the question is about that mode's files.
                asked.decision = (await decideSwiftPMProject(projectFile, true, async () => 'package')) ?? { outcome: 'dismissed', backups: [] };
                // Keep applies before this run ends, so a regeneration queued behind it finds the workspace unmanaged.
                if (asked.decision.outcome === 'keep') { leaveWorkspaceUnmanaged(); }
                return asked.decision;
            },
            // VSXcode's manifest in the root is package mode: a window in in-memory mode leaves it here, for good.
            packageModeFrom: () => leaveInMemoryMode('Package.swift is generated on request, so this workspace uses the generated package from now on')
        });
        // Using VSXcode fully applies even when generation fails afterwards; the failure still reaches the command's error message.
        await generation.catch(() => undefined);
        if (asked.decision?.outcome === 'full') {
            await manageWorkspace();
            // As at activation, generate again once managed. This run reads the project fresh, so a change saved while the
            // dialog was open (whose own regeneration was skipped) is included, and it uses the destination that build
            // tasks may only now have picked.
            await generatePackageSwift(rootPath, configurationName, true, currentDestinationType(context.workspaceState), log, { onlyIf: () => workspaceManaged })
                .catch((error) => log(`[swiftpm] Package.swift regen failed: ${(error as { message?: string }).message || String(error)}`));
        }
        await generation;
    };

    const generateCommand = vscode.commands.registerCommand(
        'vsxcode.createFromXcodeproj',
        async () => {
            try {
                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (!workspaceFolders || workspaceFolders.length === 0) {
                    throw new Error('Open a workspace folder before running this command.');
                }
                await generateFromCommand(workspaceFolders[0].uri.fsPath, 'Debug');
            } catch (error) {
                const message = (error as { message?: string }).message as string;
                vscode.window.showErrorMessage(message);
            }
        }
    );

    const generateWithOptionsCommand = vscode.commands.registerCommand(
        'vsxcode.createFromXcodeprojWithOptions',
        async () => {
            try {
                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (!workspaceFolders || workspaceFolders.length === 0) {
                    throw new Error('Open a workspace folder before running this command.');
                }
                const config = await vscode.window.showQuickPick(['Debug', 'Release'], {
                    placeHolder: 'Select build configuration for settings extraction'
                });
                if (!config) { return; }
                await generateFromCommand(workspaceFolders[0].uri.fsPath, config);
            } catch (error) {
                const message = (error as { message?: string }).message as string;
                vscode.window.showErrorMessage(message);
            }
        }
    );

    // ── Restart Language Server ───────────────────────────────

    const removeGeneratedPackageCommand = vscode.commands.registerCommand('vsxcode.removeGeneratedPackageFiles', () => removeGeneratedPackage('command'));

    const restartLanguageServerCommand = vscode.commands.registerCommand(
        'vsxcode.restartLanguageServer',
        async () => {
            try {
                if (languageMode === 'in-memory') {
                    if (languageSupport) {
                        // Also after a start that failed: there is then nothing to stop, and this starts.
                        await restartLanguageSupport(async () => {});
                    } else if (context.workspaceState.get<BuildTaskConfig>('buildTaskConfig')) {
                        beginLanguageSupportLater();
                    } else {
                        vscode.window.showInformationMessage('VSXcode has no project, target and destination selected yet, so it runs no language server to restart.');
                    }
                    return;
                }
                // The generated package's language server, and a SwiftPM package's own, is the Swift extension's.
                if (vscode.extensions.getExtension(SWIFT_EXTENSION_ID)) {
                    await vscode.commands.executeCommand('swift.restartLSPServer');
                    return;
                }
                vscode.window.showInformationMessage("VSXcode runs no language server of its own in this workspace. Here that is the Swift extension's, which is not installed or not enabled.");
            } catch (error) {
                const message = (error as { message?: string }).message || String(error);
                vscode.window.showErrorMessage(`VSXcode could not restart the language server: ${message}`);
            }
        }
    );

    // ── The Swift extension's own server beside a root Package.swift ──

    const TURN_OFF = 'Turn Off';
    const turnOffFacts = (): Parameters<typeof turnOffRefusal>[0] => ({
        folders: vscode.workspace.workspaceFolders?.length ?? 0,
        swiftExtensionThere: vscode.extensions.getExtension(SWIFT_EXTENSION_ID) !== undefined,
        servedByVSXcode: servedByVSXcode(),
        rootManifest: rootManifest(projectRoot),
        alreadyOff: vscode.workspace.getConfiguration(SERVER_SECTION).get<unknown>(DISABLE_KEY) === true
    });
    const turnOffSwiftExtensionServerCommand = vscode.commands.registerCommand('vsxcode.turnOffSwiftExtensionServer', async () => {
        const refusal = turnOffRefusal(turnOffFacts());
        if (refusal) {
            void vscode.window.showInformationMessage(`VSXcode: ${refusal}`);
            return;
        }
        // VS Code writes workspace settings to a saved workspace file, an untitled one's own storage (no git), else .vscode.
        const workspaceFile = vscode.workspace.workspaceFile;
        const savedWorkspace = workspaceFile?.scheme === 'file' ? workspaceFile.fsPath : undefined;
        const settingsFile = workspaceFile ? savedWorkspace : path.join(projectRoot, '.vscode', 'settings.json');
        const shown = savedWorkspace ? path.basename(savedWorkspace) : workspaceFile ? "the untitled workspace's settings" : path.join('.vscode', 'settings.json');
        const { message, detail } = turnOffDialog(shown, settingsFile ? await isTrackedByGit(settingsFile, projectRoot) : null);
        if (await vscode.window.showWarningMessage(message, { modal: true, detail }, TURN_OFF) !== TURN_OFF) { return; }
        exclusionsChain = exclusionsChain.then(async () => {
            // The window can have changed while the question was open: VSXcode's own client stopped, say.
            const now = turnOffRefusal(turnOffFacts());
            if (now) {
                void vscode.window.showInformationMessage(`VSXcode: ${now}`);
                return;
            }
            const failed = await writeDisable(true, log);
            if (failed !== undefined) {
                void vscode.window.showWarningMessage(`VSXcode could not turn the Swift extension's language server off. ${failed}`);
                return;
            }
            await context.workspaceState.update(SERVER_STATE_KEY, { wanted: true, written: true });
            log(`[swift-extension] the Swift extension's language server is off in this workspace, as asked (${DISABLE_SETTING} in ${shown})`);
        }).catch((error) => log(`[swift-extension] ${(error as { message?: string }).message || String(error)}`));
        await exclusionsChain;
    });
    const turnOnSwiftExtensionServerCommand = vscode.commands.registerCommand('vsxcode.turnOnSwiftExtensionServer', async () => {
        exclusionsChain = exclusionsChain.then(async () => {
            if (workspaceDisable() !== true) {
                await context.workspaceState.update(SERVER_STATE_KEY, undefined);
                const inUserSettings = vscode.workspace.getConfiguration(SERVER_SECTION).inspect<unknown>(DISABLE_KEY)?.globalValue === true;
                void vscode.window.showInformationMessage(inUserSettings
                    ? "VSXcode: the Swift extension's language server is turned off in your user settings, which VSXcode leaves alone."
                    : "VSXcode: the Swift extension's language server is not turned off in this workspace.");
                return;
            }
            const failed = await writeDisable(undefined, log);
            if (failed !== undefined) {
                void vscode.window.showWarningMessage(`VSXcode could not turn the Swift extension's language server back on. ${failed}`);
                return;
            }
            await context.workspaceState.update(SERVER_STATE_KEY, undefined);
            log(`[swift-extension] the Swift extension's language server is on again in this workspace, as asked (removed ${DISABLE_SETTING})`);
            void vscode.window.showInformationMessage("VSXcode: the Swift extension's language server is on again in this workspace.");
        }).catch((error) => log(`[swift-extension] ${(error as { message?: string }).message || String(error)}`));
        await exclusionsChain;
    });

    // ── Manual configure command (fallback) ───────────────────

    const generateBuildTasksCommand = vscode.commands.registerCommand(
        'vsxcode.generateBuildTasks',
        async () => {
            try {
                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (!workspaceFolders || workspaceFolders.length === 0) {
                    throw new Error('Open a workspace folder before running this command.');
                }
                await configureBuildTasks(workspaceFolders[0].uri.fsPath, context.workspaceState, log, () => workspaceManaged);
                sidebarProvider.refresh();
            } catch (error) {
                const message = (error as { message?: string }).message as string;
                vscode.window.showErrorMessage(message);
            }
        }
    );

    // ── Sidebar commands ──────────────────────────────────────

    const changeProjectCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeProject',
        async () => {
            const data = await sidebarProvider.ensureProjectData(context.workspaceState.get<BuildTaskConfig>('buildTaskConfig'));
            if (!data || data.xcodeProjects.length <= 1) { return; }
            const pick = await vscode.window.showQuickPick(data.xcodeProjects, {
                placeHolder: 'Select Xcode project'
            });
            if (pick) {
                await updateConfig({ projectFile: pick });
                sidebarProvider.refresh();
                await reconcileSelectionWithProject();
            }
        }
    );

    const changeTargetCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeTarget',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            const data = await sidebarProvider.ensureProjectData(config);
            if (!data || !config) { return; }
            type TargetPick = vscode.QuickPickItem & { targetName: string };
            const picks: TargetPick[] = data.targets.map((t) => ({
                label: t.name,
                description: formatProductType(t.productType),
                targetName: t.name,
            }));
            const activePick = picks.find(p => p.targetName === config.targetName);
            const pick = await new Promise<TargetPick | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick<TargetPick>();
                qp.items = picks;
                qp.placeholder = 'Select target';
                if (activePick) { qp.activeItems = [activePick]; }
                qp.onDidAccept(() => { resolve(qp.selectedItems[0]); qp.dispose(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (pick) {
                const target = data.targets.find((t) => t.name === pick.targetName)!;
                const rootPath = vscode.workspace.workspaceFolders![0].uri.fsPath;
                let productName = productNameGuess(target);
                try {
                    const pbxContents = await fsp.readFile(definitionFileOf(path.join(rootPath, config.projectFile)).path, 'utf8');
                    productName = resolveProductName(pbxContents, target, config.projectFile, buildConfigurationOf(config));
                } catch { /* the target's own fields */ }
                await updateConfig({ targetName: pick.targetName, productName });
            }
        }
    );

    const changeSchemeCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeScheme',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            const data = await sidebarProvider.ensureProjectData(config);
            if (!data || !config || data.schemes.length === 0) { return; }
            const active = data.schemes.find(s => s === config.schemeName);
            const pick = await new Promise<string | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick();
                qp.items = data.schemes.map(s => ({ label: s }));
                qp.placeholder = 'Select scheme';
                if (active) { qp.activeItems = qp.items.filter(i => i.label === active); }
                qp.onDidAccept(() => { resolve(qp.selectedItems[0]?.label); qp.dispose(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (pick) {
                await updateConfig({ schemeName: pick });
            }
        }
    );

    const changeBuildConfigurationCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeBuildConfiguration',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            const data = await sidebarProvider.ensureProjectData(config);
            if (!data || !config) { return; }
            // The project file as it is now: the choices are the configurations it defines.
            let contents: string | undefined;
            try {
                const file = definitionFileIfAny(path.join(projectRoot, config.projectFile));
                contents = file ? await fsp.readFile(file, 'utf8') : undefined;
            } catch (error) {
                log(`[build-configuration] ${config.projectFile} could not be read: ${(error as { message?: string }).message || String(error)}`);
            }
            const names = contents === undefined ? [] : projectConfigurationNames(contents);
            const offered = names.filter((name) => name.length > 0);
            if (offered.length === 0) {
                log(`[build-configuration] ${config.projectFile} gives no build configuration to pick`);
                vscode.window.showWarningMessage(`VSXcode couldn't read the build configurations of ${config.projectFile}.`);
                return;
            }
            const current = buildConfigurationOf(config);
            const pick = await new Promise<string | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick();
                qp.items = offered.map((name) => ({ label: name, description: name === current ? 'current' : undefined }));
                qp.placeholder = 'Select the build configuration Build and Build & Run build';
                const active = qp.items.find((item) => item.label === current);
                if (active) { qp.activeItems = [active]; }
                qp.onDidAccept(() => { resolve(qp.selectedItems[0]?.label); qp.dispose(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (!pick || pick === current) { return; }
            // The app is looked for by its product name, which can differ per configuration.
            const target = data.targets.find((candidate) => candidate.name === config.targetName);
            const productName = target && contents !== undefined
                ? resolveProductName(contents, target, config.projectFile, pick) : config.productName;
            log(`[build-configuration] Build and Build & Run build ${pick}`);
            await updateConfig({ buildConfiguration: pick, productName });
            await reseedBundleIdBaseline();
        }
    );

    /**
     * Sets a build setting in every configuration of a target. The read, edit and write run on the sync's write queue, so a
     * sync job can't interleave; the text is written only when it changed, and only into the file it was read from.
     */
    async function setTargetBuildSetting(projectFile: string, targetName: string, configurationListId: string, key: string, value: string): Promise<void> {
        const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!rootPath) { return; }
        const bundlePath = path.join(rootPath, projectFile);
        let declined: string | undefined;
        let unwritten: string | undefined;
        let written = false;
        let failed = false;
        try {
            await enqueueWrite(async () => {
                const definition = definitionFileOf(bundlePath);
                const original = await fsp.readFile(definition.path, 'utf8');
                let text = original;
                for (const configId of resolveConfigurationListId(original, configurationListId)) {
                    text = updateBuildSetting(text, configId, key, value, (reason) => { declined ??= reason; });
                }
                if (text === original) {
                    log(`[settings] ${key} already holds that value in ${path.basename(definition.path)}; reloading the sidebar`);
                    return;
                }
                // A skipped write logs why; the same words go into the warning.
                written = await writeProjectFile(bundlePath, definition.format, text, (message) => {
                    log(message);
                    unwritten = message.replace(/^\[project-file\] /, '');
                });
                if (!written) { unwritten ??= `${path.basename(definition.path)} wasn't written`; }
            });
        } catch (e) {
            failed = true;
            vscode.window.showErrorMessage(`Failed to update ${key}: ${(e as Error).message}`);
        }
        // A written value shows at once; the reload its file change starts confirms it. No write means no watcher refresh, so
        // reload in place: unlike refresh(), the current data stays for commands started meanwhile.
        if (written) {
            sidebarProvider.applyWrittenSetting(targetName, key, value);
        } else {
            sidebarProvider.loadProjectData(context.workspaceState.get<BuildTaskConfig>('buildTaskConfig'))
                .catch((error) => log(`[settings] sidebar reload failed: ${error}`));
        }
        if (failed) { return; }
        if (unwritten !== undefined) {
            log(`[settings] ${key} not written: ${unwritten}`);
            vscode.window.showWarningMessage(`VSXcode didn't change ${key}: ${unwritten}.`);
        } else if (declined !== undefined) {
            log(`[settings] ${key} not changed in every configuration: ${declined}`);
            vscode.window.showWarningMessage(`VSXcode couldn't change ${key} in the project file: ${declined}`);
        }
    }

    const changeBundleIdCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeBundleId',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) { return; }
            const data = await sidebarProvider.ensureProjectData(config);
            const currentValue = data?.bundleIdByTarget[config.targetName] || '';
            const resolved = data?.builtBundleIdByTarget[config.targetName];
            const input = await vscode.window.showInputBox({
                prompt: resolved ? `Bundle Identifier · Resolved: ${resolved}` : 'Bundle Identifier',
                value: currentValue,
                placeHolder: 'com.example.MyApp',
            });
            if (input === undefined || input === currentValue) { return; }

            const target = data?.targets.find(t => t.name === config.targetName);
            if (!target?.buildConfigurationListId) { return; }
            await setTargetBuildSetting(config.projectFile, config.targetName, target.buildConfigurationListId, 'PRODUCT_BUNDLE_IDENTIFIER', input);
        }
    );

    // The suffix hits every target, so an extension's id no longer nests inside its
    // host's — warn once instead of letting it surface as a signing failure.
    const DEV_BUNDLE_ID_EXTENSION_NOTICE_KEY = 'devBundleIdExtensionNoticeShown';
    async function warnIfProjectHasExtensions(): Promise<void> {
        if (context.workspaceState.get<boolean>(DEV_BUNDLE_ID_EXTENSION_NOTICE_KEY)) { return; }
        const targets = sidebarProvider.getProjectData()?.targets || [];
        // watchapp2 is an embedded *application*, not an extension, but carries
        // the same host-prefix requirement.
        const embedded = targets.filter((t) =>
            t.productType.includes('extension') ||
            t.productType.includes('watchkit') ||
            t.productType.includes('watchapp')
        );
        if (embedded.length === 0) { return; }
        await context.workspaceState.update(DEV_BUNDLE_ID_EXTENSION_NOTICE_KEY, true);
        const names = embedded.map((t) => t.name).join(', ');
        vscode.window.showWarningMessage(
            `Dev Bundle ID appends "${DEV_BUNDLE_ID_SUFFIX}" to every target in the scheme, including embedded targets (${names}). Their bundle ids must stay prefixed by the app's, so those targets may fail to build or install.`
        );
    }

    const toggleDevBundleIdCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.toggleDevBundleId',
        async (enabled?: boolean) => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) { return; }
            const current = config.devBundleId === true;
            // An explicit argument makes a stale render unable to invert the result; bare invocations flip.
            const next = typeof enabled === 'boolean' ? enabled : !current;
            if (next === current) { return; }
            await context.workspaceState.update('buildTaskConfig', { ...config, devBundleId: next });
            // Redraw, not reload — no cached project data is keyed on this flag.
            sidebarProvider.notifyConfigChanged();
            const projectData = sidebarProvider.getProjectData();
            const base = projectData?.builtBundleIdByTarget[config.targetName] ?? projectData?.bundleIdByTarget[config.targetName];
            const built = base ? effectiveBundleId(base, next) : `(from the project file)${next ? DEV_BUNDLE_ID_SUFFIX : ''}`;
            log(`[dev-bundle-id] ${next ? 'enabled' : 'disabled'} — builds install as ${built}`);
            if (next) { await warnIfProjectHasExtensions(); }
        }
    );

    // An inline slot binds an icon to a command, not to a state, so the toggle needs
    // two commands whose `when` clauses select on the row's contextValue.
    const enableDevBundleIdCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.enableDevBundleId',
        () => vscode.commands.executeCommand('vsxcode.sidebar.toggleDevBundleId', true),
    );
    const disableDevBundleIdCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.disableDevBundleId',
        () => vscode.commands.executeCommand('vsxcode.sidebar.toggleDevBundleId', false),
    );

    const uninstallStaleAppsCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.uninstallStaleAppsOnSimulator',
        async () => {
            // The leftover list is the newest reload's; re-read the selection after it, since a pick may land during the wait.
            const data = await sidebarProvider.settledProjectData();
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config || !data) { return; }
            const stale = data.staleSimulatorInstalls;
            if (stale.length === 0) {
                vscode.window.showInformationMessage('No stale apps detected on the selected simulator.');
                return;
            }
            const summary = stale.map(s => `"${s.displayName || s.bundleName || s.bundleId}" (${s.bundleId})`).join(', ');
            const choice = await vscode.window.showWarningMessage(
                `Uninstall ${stale.length} orphan app(s) from ${config.simulatorDevice}? ${summary}`,
                'Uninstall',
                'Cancel',
            );
            if (choice !== 'Uninstall') { return; }
            for (const app of stale) {
                log(`[stale-uninstall] uninstalling "${app.bundleId}" from simulator ${config.simulatorUdid}`);
                await execFile('xcrun', simctlUninstallArgs(config.simulatorUdid, app.bundleId)).catch(() => undefined);
            }
            sidebarProvider.refresh();
        }
    );

    const selectSimulatorCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.selectSimulator',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) { return; }
            // The project data alongside the listings: during a reload it would be missing, and My Mac with it.
            const [simulators, physicalDevices, projectData] = await Promise.all([
                listAvailableSimulators(),
                listPhysicalDevices(),
                sidebarProvider.ensureProjectData(config),
            ]);
            const macSupported = !!projectData?.macSupportByTarget?.[config.targetName];
            const macDest = macSupported ? await getMyMacDestination() : null;
            if (simulators.length === 0 && physicalDevices.length === 0 && !macDest) {
                // An empty list may mean Xcode setup is pending, not truly no devices — offer the fix.
                if (!(await isXcodeFirstLaunchComplete())) {
                    promptXcodeFirstLaunch(true);
                } else {
                    vscode.window.showWarningMessage('No devices found.');
                }
                return;
            }
            type DevicePick = vscode.QuickPickItem & { udid: string; deviceIdentifier: string; destinationType: DestinationType };
            const picks: DevicePick[] = [];
            let activePick: DevicePick | undefined;
            if (macDest) {
                picks.push({ label: 'My Mac', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'mac' });
                const item: DevicePick = {
                    label: 'My Mac',
                    description: `${macDest.name} · ${macDest.arch}`,
                    udid: '',
                    deviceIdentifier: '',
                    destinationType: 'mac',
                };
                if (getDestinationType(config) === 'mac') {
                    activePick = item;
                }
                picks.push(item);
            }
            if (physicalDevices.length > 0) {
                picks.push({ label: 'Physical Devices', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'device' });
                for (const d of physicalDevices) {
                    const transport = d.connectionType === 'wired' ? 'USB' : d.connectionType === 'localNetwork' ? 'Wi-Fi' : d.connectionType;
                    const item: DevicePick = {
                        label: d.name,
                        description: `iOS ${d.osVersion} (${transport})`,
                        udid: d.udid,
                        deviceIdentifier: d.deviceIdentifier,
                        destinationType: 'device',
                    };
                    if (getDestinationType(config) === 'device' && (d.udid === config.simulatorUdid || d.deviceIdentifier === config.deviceIdentifier)) {
                        activePick = item;
                    }
                    picks.push(item);
                }
            }
            if (simulators.length > 0) {
                picks.push({ label: 'Simulators', kind: vscode.QuickPickItemKind.Separator, udid: '', deviceIdentifier: '', destinationType: 'simulator' });
                for (const s of simulators) {
                    const runtime = sidebarProvider.formatRuntime(s.runtime);
                    const booted = s.state === 'Booted' ? ' (Booted)' : '';
                    const item: DevicePick = {
                        label: s.name,
                        description: `${runtime}${booted}`,
                        udid: s.udid,
                        deviceIdentifier: '',
                        destinationType: 'simulator',
                    };
                    if (getDestinationType(config) === 'simulator' && s.udid === config.simulatorUdid) {
                        activePick = item;
                    }
                    picks.push(item);
                }
            }
            sidebarProvider.updatePhysicalDevices(physicalDevices);
            const pick = await new Promise<DevicePick | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick<DevicePick>();
                qp.items = picks;
                qp.placeholder = 'Select device';
                if (activePick) {
                    qp.activeItems = [activePick];
                }
                qp.onDidAccept(() => {
                    resolve(qp.selectedItems[0]);
                    qp.dispose();
                });
                qp.onDidHide(() => {
                    resolve(undefined);
                    qp.dispose();
                });
                qp.show();
                sidebarProvider.notifyConfigChanged();
            });
            if (pick) {
                await updateConfig({
                    simulatorDevice: pick.label,
                    simulatorUdid: pick.udid,
                    deviceIdentifier: pick.deviceIdentifier,
                    isPhysicalDevice: pick.destinationType === 'device',
                    destinationType: pick.destinationType,
                });
                const updated = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
                // A workspace kept as a SwiftPM package can hold a selection from before: store the pick, write no settings.
                if (updated && workspaceManaged) { await reconfigureSourceKitLSP(projectRoot, updated, log); }
            }
        }
    );

    const changeSwiftVersionCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeSwiftVersion',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) { return; }
            const data = await sidebarProvider.ensureProjectData(config);
            const currentVersion = data?.swiftVersionByTarget[config.targetName] || '';
            const normalizedCurrent = currentVersion.replace(/\.0$/, '');

            const versions = data?.supportedSwiftVersions || [];
            if (versions.length === 0) { return; }
            const picks = versions.map(v => ({ label: `Swift ${v}`, version: v }));
            const active = picks.find(p => p.version === normalizedCurrent);
            const pick = await new Promise<typeof picks[0] | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick<typeof picks[0]>();
                qp.items = picks;
                qp.placeholder = 'Swift Language Version';
                if (active) { qp.activeItems = [active]; }
                qp.onDidAccept(() => { resolve(qp.selectedItems[0]); qp.dispose(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (!pick || pick.version === normalizedCurrent) { return; }

            const target = data?.targets.find(t => t.name === config.targetName);
            if (!target?.buildConfigurationListId) { return; }
            const projectValue = pick.version.includes('.') ? pick.version : `${pick.version}.0`;
            await setTargetBuildSetting(config.projectFile, config.targetName, target.buildConfigurationListId, 'SWIFT_VERSION', projectValue);
        }
    );

    const changeStrictConcurrencyCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.changeStrictConcurrency',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) { return; }
            const data = await sidebarProvider.ensureProjectData(config);
            const currentValue = data?.strictConcurrencyByTarget[config.targetName] || '';

            const options = [
                { label: 'Minimal', value: 'minimal' },
                { label: 'Targeted', value: 'targeted' },
                { label: 'Complete', value: 'complete' },
            ];
            const active = options.find(o => o.value === currentValue);
            const pick = await new Promise<typeof options[0] | undefined>((resolve) => {
                const qp = vscode.window.createQuickPick<typeof options[0]>();
                qp.items = options;
                qp.placeholder = 'Strict Concurrency Checking';
                if (active) { qp.activeItems = [active]; }
                qp.onDidAccept(() => { resolve(qp.selectedItems[0]); qp.dispose(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (!pick || pick.value === currentValue) { return; }

            const target = data?.targets.find(t => t.name === config.targetName);
            if (!target?.buildConfigurationListId) { return; }
            await setTargetBuildSetting(config.projectFile, config.targetName, target.buildConfigurationListId, 'SWIFT_STRICT_CONCURRENCY', pick.value);
        }
    );

    const buildCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.build',
        async () => {
            const runId = await cancelActiveRun();
            if (runId !== currentRunId) { return; }
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            // Without the data a test target would be built as an app; during a reload this waits for it.
            const data = await sidebarProvider.ensureProjectData(config);
            if (runId !== currentRunId) { return; }
            const target = data?.targets.find(t => t.name === config?.targetName);
            // Test target: build-for-testing (compiles test target without running)
            if (target && isTestTarget(target.productType)) {
                const task = buildTaskProvider.createBuildForTestingTask();
                if (task) {
                    await executeTaskAndWait(task, (exec) => {
                        if (runId !== currentRunId) { exec.terminate(); return; }
                        buildExecution = exec;
                    });
                } else {
                    vscode.window.showErrorMessage('Build task not available. Check configuration.');
                }
                return;
            }
            const tasks = await vscode.tasks.fetchTasks({ type: TASK_TYPE });
            if (runId !== currentRunId) { return; }
            const buildTask = tasks.find((t) => t.name === 'Build');
            if (buildTask) {
                await executeTaskAndWait(buildTask, (exec) => {
                    if (runId !== currentRunId) { exec.terminate(); return; }
                    buildExecution = exec;
                });
            } else {
                vscode.window.showErrorMessage('Build task not available. Check configuration.');
            }
        }
    );

    async function recordInstallFailure(
        config: BuildTaskConfig,
        bundleId: string | undefined,
        stage: 'simulator' | 'device',
        error: unknown
    ): Promise<void> {
        const err = error as { message?: unknown; code?: unknown; stdout?: unknown; stderr?: unknown } | null | undefined;
        const message = typeof err?.message === 'string' && err.message.length > 0 ? err.message : String(error);
        const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
        const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
        const rawCode = err?.code;
        const exitCode = typeof rawCode === 'number' && Number.isSafeInteger(rawCode) && rawCode !== 0 ? rawCode : 1;
        const prefix = stage === 'simulator' ? '[simulator-debug]' : '[physical-debug]';
        log(`${prefix} install failed: ${message}`);
        const installSession = startRun({
            kind: 'launch',
            workspacePath: projectRoot,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration: buildConfigurationOf(config),
            destination: runDestinationFromConfig(config),
            bundleId,
            devBundleId: config.devBundleId === true,
            xcodeVersion: formatXcodeVersion(currentXcodeToolchain()),
            log,
        });
        installSession.appendLog(`App install failed (${stage}): ${message}\n`);
        if (stdout) {
            installSession.appendLog(`${stdout}\n`);
        }
        if (stderr && !message.includes(stderr)) {
            installSession.appendLog(`${stderr}\n`);
        }
        await trackFinalizer(installSession.finish({ status: 'failed', exitCode }));
        printToSharedPanel('** APP INSTALL FAILED **', '31');
        vscode.window.showErrorMessage(
            stage === 'simulator'
                ? 'Failed to install app on simulator. Check the output log for details.'
                : 'Failed to install app. Make sure your device is connected and unlocked, then try again.'
        );
    }

    // ── Debug orchestration ─────────────────────────────────────
    async function buildAndDebugSimulator(config: BuildTaskConfig, runId: number): Promise<void> {
        // When first-launch is pending, simulator builds fail with a cryptic exit 70
        // ("no device matched the destination") — prompt up front instead.
        const firstLaunchComplete = await isXcodeFirstLaunchComplete();
        if (runId !== currentRunId) { return; }
        if (!firstLaunchComplete) {
            log('[simulator-debug] Xcode first-launch incomplete — simulator build unavailable');
            printToSharedPanel('** Xcode setup incomplete — simulators and devices are unavailable. Finish Xcode setup, then try again. **', '33');
            promptXcodeFirstLaunch();
            return;
        }

        activeBuildAndRuns++;
        try {
            // 1. Fetch and execute build task, wait for completion
            const tasks = await vscode.tasks.fetchTasks({ type: TASK_TYPE });
            if (runId !== currentRunId) return;
            const buildTask = tasks.find((t) => t.name === 'Build');
            if (!buildTask) {
                vscode.window.showErrorMessage('Build task not available. Check configuration.');
                return;
            }

            // Use shared panel so build output and console share the same terminal
            buildTask.presentationOptions = {
                reveal: vscode.TaskRevealKind.Always,
                panel: vscode.TaskPanelKind.Shared,
                showReuseMessage: false,
                clear: true,
            };

            log('[simulator-debug] starting build...');
            const exitCode = await executeTaskAndWait(buildTask, (exec) => {
                if (runId !== currentRunId) { exec.terminate(); return; }
                buildExecution = exec;
            });
            if (runId !== currentRunId) return;
            if (exitCode !== 0) {
                log(`[simulator-debug] build failed with exit code ${exitCode}`);
                return;
            }
            log('[simulator-debug] build succeeded');

            const udid = config.simulatorUdid || config.simulatorDevice;
            const appPath = builtAppPath(config, projectRoot);

            const resolved = await resolveBundleIdForLaunch({
                appPath,
                pbxprojPath: definitionFileIfAny(path.join(projectRoot, config.projectFile)),
                targetName: config.targetName,
                configurationName: buildConfigurationOf(config),
                devBundleId: config.devBundleId,
            });
            if (runId !== currentRunId) return;
            if (!resolved) {
                log('[simulator-debug] ERROR: could not resolve bundle id (no Info.plist, no project file)');
                vscode.window.showErrorMessage('Could not resolve bundle id for launch. Check the build output.');
                return;
            }
            const bundleId = resolved.bundleId;

            // Not awaited so the prompt can't gate install/launch; the orphan's bundle id differs, so removing it can't touch this build.
            everyConfigurationBundleIdOf(config)
                .then((ids) => offerSimulatorTwinUninstall(log, context.workspaceState, udid, appPath, bundleId, ids))
                .then((didUninstall) => {
                    // The post-install refresh usually runs before the prompt resolves, leaving a stale orphan warning behind.
                    if (didUninstall) { sidebarProvider.refresh(); }
                })
                .catch((error) => log(`[simulator-debug] twin uninstall check failed: ${error}`));

            // 2. Boot simulator and install app
            const cp = await import('child_process');
            log(`[simulator-debug] installing ${appPath} (bundleId=${bundleId}, source=${resolved.source})`);
            try {
                await new Promise<void>((resolve, reject) => {
                    cp.exec(simulatorInstallCommandLine(udid, bundleId, appPath), (error, stdout, stderr) => {
                        if (error) {
                            const enriched = error as Error & { stdout?: string; stderr?: string };
                            if (stdout) { enriched.stdout = stdout; }
                            if (stderr) { enriched.stderr = stderr; }
                            reject(enriched);
                        } else {
                            resolve();
                        }
                    });
                });
            } catch (error) {
                if (runId !== currentRunId) return;
                await recordInstallFailure(config, bundleId, 'simulator', error);
                return;
            }
            if (runId !== currentRunId) return;
            // The app is installed either way, so a simulator that won't show is reported, not fatal.
            try {
                await revealSimulator(udid);
            } catch (error) {
                const message = (error as { message?: string }).message || String(error);
                log(`[simulator-debug] could not reveal the simulator: ${message}`);
                // A notification, not the shared panel: the console task claims that panel next.
                vscode.window.showWarningMessage('VSXcode could not open the simulator window. The app is installed and will still launch.');
            }
            if (runId !== currentRunId) return;
            sidebarProvider.refresh();
            const mtimeInfo = await getInstalledAppExecutableMtime(udid, bundleId);
            if (mtimeInfo) {
                log(`[simulator-debug] install succeeded — executable mtime ${formatMtime(mtimeInfo.mtimeMs)} (${path.basename(mtimeInfo.executablePath)})`);
            } else {
                log('[simulator-debug] install succeeded');
            }
            log(`[simulator-debug] launching ${bundleId}`);

            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!folder) {
                vscode.window.showErrorMessage('No workspace folder found.');
                return;
            }

            // 3. Snapshot processes already alive, so the pid attached to afterwards is
            //    provably the one this run launched rather than a leftover.
            const processQuery: SimulatorAppQuery = {
                udid,
                productName: config.productName,
                executablePath: mtimeInfo?.executablePath,
            };
            const preLaunchPids = new Set(
                (await listSimulatorAppProcesses(processQuery)).map((p) => p.pid)
            );
            if (preLaunchPids.size > 0) {
                log(`[simulator-debug] ${preLaunchPids.size} pre-existing process(es) on this simulator will be ignored: ${[...preLaunchPids].join(', ')}`);
            }
            if (runId !== currentRunId) return;

            // 4. Launch app with console streaming via task. --wait-for-debugger leaves
            //    the process suspended indefinitely, so attaching after launch is safe.
            // From this run's selection: a pick made since the build began must not send the launch to another products folder.
            const launchFolder = vscode.workspace.workspaceFolders?.[0];
            if (!launchFolder) {
                log('[simulator-debug] ERROR: no workspace folder for the Run and Debug task');
                return;
            }
            const launchTask = buildTaskProvider.createRunAndDebugTask(config, launchFolder, { bundleId, expectsDebuggerAttach: true });
            log('[simulator-debug] starting console task...');

            // 5. Wait for the suspended process, racing this exact console execution so a failed
            //    launch surfaces immediately instead of burning the whole timeout.
            const abortOnConsoleExit = new AbortController();
            const preEndedExecs = new Set<vscode.TaskExecution>();
            let myConsoleExecution: vscode.TaskExecution | undefined;
            const consoleExitListener = vscode.tasks.onDidEndTaskProcess((event) => {
                if (myConsoleExecution === undefined) {
                    preEndedExecs.add(event.execution);
                } else if (event.execution === myConsoleExecution) {
                    abortOnConsoleExit.abort();
                }
            });
            const consoleEndListener = vscode.tasks.onDidEndTask((event) => {
                if (myConsoleExecution === undefined) {
                    preEndedExecs.add(event.execution);
                } else if (event.execution === myConsoleExecution) {
                    abortOnConsoleExit.abort();
                }
            });
            let appProcess: SimulatorAppProcess | undefined;
            try {
                myConsoleExecution = await vscode.tasks.executeTask(launchTask);
                if (runId !== currentRunId) {
                    myConsoleExecution.terminate();
                    return;
                }
                consoleExecution = myConsoleExecution;
                if (preEndedExecs.has(myConsoleExecution)) {
                    abortOnConsoleExit.abort();
                }
                appProcess = await waitForNewSimulatorAppProcess(processQuery, preLaunchPids, {
                    signal: abortOnConsoleExit.signal,
                });
            } finally {
                consoleExitListener.dispose();
                consoleEndListener.dispose();
            }
            if (runId !== currentRunId) return;
            if (!appProcess) {
                if (abortOnConsoleExit.signal.aborted) {
                    log('[simulator-debug] ERROR: console task exited before the app process appeared');
                    // The console pty closed with the task, so writeToConsole would be dropped.
                    printToSharedPanel('** APP LAUNCH FAILED **', '31');
                } else {
                    log('[simulator-debug] ERROR: timed out waiting for the app process');
                    buildTaskProvider.writeToConsole('\r\n\x1b[31m** APP LAUNCH FAILED **\x1b[0m\r\n\r\n');
                    buildTaskProvider.markActiveLaunchFailed();
                    myConsoleExecution.terminate();
                }
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
                return;
            }
            log(`[simulator-debug] app process pid ${appProcess.pid} (stat ${appProcess.stat})`);
            buildTaskProvider.updateActiveLaunch({ pid: appProcess.pid });

            // 6. Attach to that exact pid.
            const debugConfig: vscode.DebugConfiguration = {
                type: 'lldb-dap',
                request: 'attach',
                name: `Debug ${config.productName}`,
                stopOnEntry: false,
                attachCommands: [
                    `process attach --pid ${appProcess.pid}`,
                ]
            };
            log('[simulator-debug] starting debug session...');
            const attachHandle = buildTaskProvider.attachActiveLaunch();
            const pendingEntry: PendingAppAttach | undefined = attachHandle
                ? { name: debugConfig.name, config, handle: attachHandle }
                : undefined;
            if (pendingEntry) {
                pendingAppAttach = pendingEntry;
            }
            // A cancel inside this await lands before the session registers, so only an owned reference can reap it.
            let startedSession: vscode.DebugSession | undefined;
            const sessionCapture = vscode.debug.onDidStartDebugSession((session) => {
                if (!startedSession && session.name === debugConfig.name
                    && ((pendingEntry && (pendingEntry.claimedSession === session || pendingAppAttach === pendingEntry))
                        || (!pendingEntry && runId === currentRunId))) {
                    startedSession = session;
                }
            });
            let started = false;
            let startError: unknown;
            try {
                started = await vscode.debug.startDebugging(folder, debugConfig);
            } catch (error) {
                startError = error;
            } finally {
                sessionCapture.dispose();
                if (pendingEntry && pendingAppAttach === pendingEntry) {
                    pendingAppAttach = undefined;
                }
            }
            const debugSession = pendingEntry?.claimedSession ?? startedSession;
            if (runId !== currentRunId) {
                if (pendingEntry?.claimedSession) {
                    activeAppAttachSessions.delete(pendingEntry.claimedSession.id);
                    pendingEntry.observer?.onSessionEnd({ cancelled: true });
                }
                if (debugSession) {
                    log('[simulator-debug] run cancelled during attach — stopping orphaned session');
                    await Promise.resolve().then(() => vscode.debug.stopDebugging(debugSession)).catch(() => {});
                }
                myConsoleExecution.terminate();
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
                return;
            }
            if (startError !== undefined || !started) {
                const errMsg = startError !== undefined
                    ? ((startError as { message?: string }).message || String(startError))
                    : undefined;
                log(errMsg ? `[simulator-debug] debug session failed to start: ${errMsg}` : '[simulator-debug] debug session failed to start');
                buildTaskProvider.writeToConsole('\r\n\x1b[31m** APP LAUNCH FAILED **\x1b[0m\r\n\r\n');
                if (attachHandle) {
                    attachHandle.markAttachFailed(errMsg);
                } else {
                    buildTaskProvider.markActiveLaunchFailed();
                }
                if (pendingEntry?.claimedSession) {
                    activeAppAttachSessions.delete(pendingEntry.claimedSession.id);
                    pendingEntry.observer?.onSessionEnd();
                }
                myConsoleExecution.terminate();
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
            } else if (!pendingEntry?.observer?.hasEnded) {
                log('[simulator-debug] debug session started');
                buildTaskProvider.writeToConsole('\r\n\x1b[32m** APP LAUNCH SUCCEEDED **\x1b[0m\r\n\r\n');
                attachHandle?.markRunning();
                activeDebugSession = debugSession;
                activeDebugConfig = config;
            }
        } finally {
            activeBuildAndRuns--;
        }
    }

    async function buildAndDebugMac(config: BuildTaskConfig, runId: number): Promise<void> {
        if (runId !== currentRunId) { return; }

        activeBuildAndRuns++;
        try {
            // 1. Fetch and execute build task, wait for completion
            const tasks = await vscode.tasks.fetchTasks({ type: TASK_TYPE });
            if (runId !== currentRunId) return;
            const buildTask = tasks.find((t) => t.name === 'Build');
            if (!buildTask) {
                vscode.window.showErrorMessage('Build task not available. Check configuration.');
                return;
            }

            // Use shared panel so build output and the launch banner share a terminal
            buildTask.presentationOptions = {
                reveal: vscode.TaskRevealKind.Always,
                panel: vscode.TaskPanelKind.Shared,
                showReuseMessage: false,
                clear: true,
            };

            log('[mac-debug] starting build...');
            const exitCode = await executeTaskAndWait(buildTask, (exec) => {
                if (runId !== currentRunId) { exec.terminate(); return; }
                buildExecution = exec;
            });
            if (runId !== currentRunId) return;
            if (exitCode !== 0) {
                log(`[mac-debug] build failed with exit code ${exitCode}`);
                return;
            }
            log('[mac-debug] build succeeded');

            // 2. Locate the built .app and its executable. macOS bundles keep
            //    Info.plist (and the Mach-O) under Contents/, unlike iOS where
            //    Info.plist sits at the bundle root.
            const appPath = builtAppPath(config, projectRoot);
            const infoPlist = path.join(appPath, 'Contents', 'Info.plist');
            const executableName = (await readInfoPlistExecutable(infoPlist)) || config.productName;
            const program = path.join(appPath, 'Contents', 'MacOS', executableName);
            let bundleId = await readInfoPlistBundleId(infoPlist);
            if (!bundleId) {
                const pbxPath = definitionFileIfAny(path.join(projectRoot, config.projectFile));
                if (pbxPath) {
                    const fromPbx = await parseBundleIdFromPbxproj(pbxPath, config.targetName, buildConfigurationOf(config));
                    if (fromPbx) {
                        bundleId = effectiveBundleId(fromPbx, config.devBundleId);
                    }
                }
            }
            if (runId !== currentRunId) return;

            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!folder) {
                vscode.window.showErrorMessage('No workspace folder found.');
                return;
            }

            // 3. Launch under lldb-dap directly. lldb owns the process lifecycle,
            //    streams stdout/stderr to the Debug Console, and terminates it when
            //    the session ends — no simctl/devicectl, install, or console task.
            const debugConfig: vscode.DebugConfiguration = {
                type: 'lldb-dap',
                request: 'launch',
                name: `Debug ${config.productName}`,
                program,
                args: [],
                env: {},
                cwd: folder.uri.fsPath,
                stopOnEntry: false,
            };
            const launchSession = startRun({
                kind: 'launch',
                workspacePath: projectRoot,
                projectFile: config.projectFile,
                schemeName: config.schemeName,
                targetName: config.targetName,
                configuration: buildConfigurationOf(config),
                destination: runDestinationFromConfig(config),
                bundleId,
                devBundleId: config.devBundleId === true,
                xcodeVersion: formatXcodeVersion(currentXcodeToolchain()),
                log,
            });
            const launchObserver = createDapLaunchObserver(launchSession);
            const pendingEntry: PendingMacLaunch = {
                program,
                name: debugConfig.name,
                session: launchSession,
                observer: launchObserver,
            };
            if (pendingMacLaunch) {
                const stale = pendingMacLaunch;
                pendingMacLaunch = undefined;
                void trackFinalizer(stale.observer.finalize({ cancelled: true }));
            }
            pendingMacLaunch = pendingEntry;

            log(`[mac-debug] launching ${program}`);
            let startedSession: vscode.DebugSession | undefined;
            const terminatedSessionIds = new Set<string>();
            const sessionCapture = vscode.debug.onDidStartDebugSession((s) => {
                if (!startedSession && s.name === debugConfig.name
                    && (activeMacLaunches.get(s.id)?.observer === launchObserver || pendingMacLaunch === pendingEntry)) {
                    startedSession = s;
                }
            });
            const sessionEndCapture = vscode.debug.onDidTerminateDebugSession((s) => {
                terminatedSessionIds.add(s.id);
            });
            let started = false;
            let startError: unknown;
            try {
                started = await vscode.debug.startDebugging(folder, debugConfig);
            } catch (error) {
                startError = error;
            } finally {
                sessionCapture.dispose();
                sessionEndCapture.dispose();
            }
            const ownedSession = pendingEntry.claimedSession ?? startedSession;
            if (runId !== currentRunId) {
                // Superseded after launch: finalize with user stop before stopping so teardown errors can't override status,
                // and stop only a session provably owned by this run (never a superseding run's session).
                if (pendingMacLaunch === pendingEntry) {
                    pendingMacLaunch = undefined;
                }
                for (const [id, entry] of activeMacLaunches) {
                    if (entry.observer === launchObserver) {
                        activeMacLaunches.delete(id);
                    }
                }
                void trackFinalizer(launchObserver.finalize({ cancelled: true }));
                if (ownedSession) {
                    await Promise.resolve().then(() => vscode.debug.stopDebugging(ownedSession)).catch(() => {});
                }
                return;
            }
            if (startError !== undefined || !started) {
                if (pendingMacLaunch === pendingEntry) {
                    pendingMacLaunch = undefined;
                }
                for (const [id, entry] of activeMacLaunches) {
                    if (entry.observer === launchObserver) {
                        activeMacLaunches.delete(id);
                    }
                }
                if (startError !== undefined) {
                    const errMsg = (startError as { message?: string }).message || String(startError);
                    launchObserver.markFailed(errMsg);
                    log(`[mac-debug] debug session failed to start: ${errMsg}`);
                } else {
                    log('[mac-debug] debug session failed to start');
                }
                await trackFinalizer(launchObserver.finalize());
                printToSharedPanel('** APP LAUNCH FAILED **', '31');
                return;
            }
            if (launchObserver.hasEnded) {
                return;
            }
            if (pendingMacLaunch === pendingEntry) {
                pendingMacLaunch = undefined;
                if (!ownedSession) {
                    await trackFinalizer(launchObserver.finalize({ cancelled: true }));
                    return;
                }
                if (terminatedSessionIds.has(ownedSession.id)) {
                    launchObserver.markRunning();
                    await trackFinalizer(launchObserver.finalize({ cancelled: true }));
                    return;
                }
                activeMacLaunches.set(ownedSession.id, { session: ownedSession, observer: launchObserver, tracked: false });
                launchObserver.markRunning();
            }
            log('[mac-debug] debug session started');
            printToSharedPanel('** APP LAUNCH SUCCEEDED **', '32');
            activeDebugSession = ownedSession;
            activeDebugConfig = config;
        } finally {
            activeBuildAndRuns--;
        }
    }

    /**
     * The Symbols folder to hand lldb for the run's device, preparing it with xcodebuild when it is
     * missing; undefined means attaching without symbols. Preparation is one job per folder shared
     * by every run that needs it — a run only waits on it, so a re-run after a build fix joins the
     * copy instead of killing it.
     */
    async function ensureDeviceSymbols(config: BuildTaskConfig, deviceId: string): Promise<string | undefined> {
        const matches = (d: PhysicalDevice) => d.udid === config.simulatorUdid || d.deviceIdentifier === config.deviceIdentifier;
        let device = sidebarProvider.getProjectData()?.physicalDevices.find(matches);
        let symbolsPath = device ? await findDeviceSymbols(device) : undefined;
        if (!symbolsPath) {
            // The sidebar's record may predate an iOS update (a new build spells a new folder), or the
            // sidebar may not have loaded; devicectl knows the current version either way.
            const devices = await listPhysicalDevices();
            if (devices.length > 0) {
                // An empty list is a devicectl failure (or Xcode's first launch pending), not an empty Mac; keep what the sidebar has.
                sidebarProvider.updatePhysicalDevices(devices);
            }
            const fresh = devices.find(matches);
            if (fresh) {
                device = fresh;
                log(`[physical-debug] device record refreshed: iOS ${fresh.osVersion} (${fresh.osBuildVersion})`);
                symbolsPath = await findDeviceSymbols(fresh);
            }
        }
        if (symbolsPath) {
            log(`[physical-debug] found cached symbols at ${symbolsPath}`);
            return symbolsPath;
        }
        const folderName = device ? deviceSupportFolderName(device) : undefined;
        if (!device || !folderName) {
            log('[physical-debug] device record unavailable; attaching without symbols');
            return undefined;
        }
        if (!(await canPrepareDeviceSupport())) {
            // Xcode 26.5 and earlier: xcodebuild has no -prepareDeviceSupport, and Xcode's Devices window still copies symbols.
            log(`[physical-debug] no cached symbols for ${folderName}; this Xcode's xcodebuild cannot prepare them`);
            vscode.window.showWarningMessage(
                `No cached device symbols for iOS ${device.osVersion}. Debugging will be slower. Open Xcode with this device connected to download symbols.`,
                'Open Xcode'
            ).then((action) => {
                if (action === 'Open Xcode') {
                    execFile('open', ['-a', 'Xcode'], { encoding: 'utf8' }).catch(() => {});
                }
            });
            return undefined;
        }
        let job = symbolPreparation;
        if (job?.folderName === folderName) {
            log(`[physical-debug] joining the symbol preparation already running for ${folderName}`);
        } else {
            const started: SymbolPreparation = { folderName, done: prepareSymbolsWithProgress(device, deviceId, folderName) };
            const clear = () => { if (symbolPreparation === started) { symbolPreparation = undefined; } };
            started.done.then(clear, clear);
            symbolPreparation = started;
            job = started;
        }
        await job.done;
        const prepared = await findDeviceSymbols(device);
        log(prepared ? `[physical-debug] found prepared symbols at ${prepared}` : `[physical-debug] symbols still missing for ${folderName}; attaching without them`);
        return prepared;
    }

    /** Runs xcodebuild under a cancellable notification and reports a failure or Cancel once, here. */
    function prepareSymbolsWithProgress(device: PhysicalDevice, deviceId: string, folderName: string): Thenable<boolean> {
        log(`[physical-debug] no cached symbols for ${folderName}; running xcodebuild -prepareDeviceSupport`);
        return vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Preparing debug symbols for iOS ${device.osVersion} (${device.osBuildVersion})…`,
                cancellable: true,
            },
            async (progress, token) => {
                const abort = new AbortController();
                token.onCancellationRequested(() => abort.abort());
                let loggedPhase: string | undefined;
                let loggedDevice = false;
                try {
                    const result = await prepareDeviceSupport(deviceId, {
                        signal: abort.signal,
                        onProgress: (state) => {
                            if (state.deviceName && !loggedDevice) {
                                loggedDevice = true;
                                log(`[physical-debug] xcodebuild located ${state.deviceName}`);
                            }
                            if (state.phase !== 'copying' && state.phase !== 'extracting') {
                                return;
                            }
                            const label = state.phase === 'copying' ? 'Copying' : 'Extracting';
                            progress.report({ message: `${label} ${state.percent}%` });
                            if (loggedPhase !== state.phase) {
                                loggedPhase = state.phase;
                                log(`[physical-debug] ${label.toLowerCase()} shared cache symbols…`);
                            }
                        },
                    });
                    log(`[physical-debug] symbols ${result.outcome === 'existing' ? 'already prepared' : 'prepared'} for ${folderName}`);
                    return true;
                } catch (error) {
                    if (error instanceof PrepareAbortedError) {
                        log(`[physical-debug] symbol preparation cancelled for ${folderName}`);
                        vscode.window.showWarningMessage(`Debug symbols for iOS ${device.osVersion} weren't prepared. Debugging will be slower.`);
                    } else {
                        const reason = (error as { message?: string }).message || String(error);
                        log(`[physical-debug] symbol preparation failed for ${folderName}: ${reason}`);
                        vscode.window.showWarningMessage(`Debug symbols for iOS ${device.osVersion} couldn't be prepared: ${reason}. Debugging will be slower.`);
                    }
                    return false;
                }
            }
        );
    }

    async function buildAndDebugPhysicalDevice(config: BuildTaskConfig, runId: number): Promise<void> {
        if (runId !== currentRunId) { return; }

        activeBuildAndRuns++;
        try {
            // 1. Fetch and execute build task, wait for completion
            const tasks = await vscode.tasks.fetchTasks({ type: TASK_TYPE });
            if (runId !== currentRunId) return;
            const buildTask = tasks.find((t) => t.name === 'Build');
            if (!buildTask) {
                vscode.window.showErrorMessage('Build task not available. Check configuration.');
                return;
            }

            // Use shared panel so build output and console share the same terminal
            buildTask.presentationOptions = {
                reveal: vscode.TaskRevealKind.Always,
                panel: vscode.TaskPanelKind.Shared,
                showReuseMessage: false,
                clear: true,
            };

            log('[physical-debug] starting build...');
            const exitCode = await executeTaskAndWait(buildTask, (exec) => {
                if (runId !== currentRunId) { exec.terminate(); return; }
                buildExecution = exec;
            });
            if (runId !== currentRunId) return;
            if (exitCode !== 0) {
                log(`[physical-debug] build failed with exit code ${exitCode}`);
                vscode.window.showErrorMessage('Build failed. Make sure your device is connected and unlocked, then try again.');
                return;
            }
            log('[physical-debug] build succeeded');

            const devId = config.deviceIdentifier || config.simulatorUdid || config.simulatorDevice;
            const appPath = builtAppPath(config, projectRoot);

            const resolved = await resolveBundleIdForLaunch({
                appPath,
                pbxprojPath: definitionFileIfAny(path.join(projectRoot, config.projectFile)),
                targetName: config.targetName,
                configurationName: buildConfigurationOf(config),
                devBundleId: config.devBundleId,
            });
            if (runId !== currentRunId) return;
            if (!resolved) {
                log('[physical-debug] ERROR: could not resolve bundle id (no Info.plist, no project file)');
                vscode.window.showErrorMessage('Could not resolve bundle id for launch. Check the build output.');
                return;
            }

            // 2. Device symbols, before anything else uses the device link: a shared-cache copy is
            //    minutes over Wi-Fi, and the install would only slow it down.
            const symbolsPath = await ensureDeviceSymbols(config, devId);
            if (runId !== currentRunId) return;

            // 3. Install app on device
            try {
                log(`[physical-debug] installing ${appPath} (bundleId=${resolved.bundleId}, source=${resolved.source}) on device...`);
                await devicectlInstall(devId, appPath);
                if (runId !== currentRunId) return;
                log('[physical-debug] install succeeded');
            } catch (error) {
                if (runId !== currentRunId) return;
                await recordInstallFailure(config, resolved.bundleId, 'device', error);
                return;
            }

            // 4. Verify device is unlocked before launching
            const folder = vscode.workspace.workspaceFolders?.[0];
            if (!folder) {
                vscode.window.showErrorMessage('No workspace folder found.');
                return;
            }

            log('[physical-debug] checking device readiness...');
            const initialCheck = await checkDeviceReady(devId);
            if (runId !== currentRunId) return;
            if (!initialCheck.ready) {
                log(`[physical-debug] device not ready: ${initialCheck.message}`);
                const unlocked = await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: 'Device is locked. Waiting for unlock…',
                        cancellable: true,
                    },
                    async (_progress, token) => {
                        while (!token.isCancellationRequested && runId === currentRunId) {
                            await new Promise<void>((resolve) => {
                                const timeout = setTimeout(resolve, 3000);
                                token.onCancellationRequested(() => { clearTimeout(timeout); resolve(); });
                            });
                            if (token.isCancellationRequested || runId !== currentRunId) return false;
                            const check = await checkDeviceReady(devId);
                            if (check.ready) return true;
                        }
                        return false;
                    }
                );
                if (runId !== currentRunId) return;
                if (!unlocked) {
                    log('[physical-debug] cancelled waiting for device unlock');
                    printToSharedPanel('** APP LAUNCH CANCELLED **');
                    return;
                }
                log('[physical-debug] device unlocked');
            }

            // 5. Launch app with console streaming via task
            const debugConsoleTask = buildTaskProvider.createPhysicalDebugTask(config, folder, {
                bundleId: resolved.bundleId,
                expectsDebuggerAttach: true,
            });
            log('[physical-debug] starting debug console task...');

            // 6. Wait for console task to settle — detect early failures (locked device, etc.)
            const preEndedExits = new Map<vscode.TaskExecution, number>();
            let myConsoleExecution: vscode.TaskExecution | undefined;
            let resolveEarlyExit: ((code: number) => void) | undefined;
            const earlyExitPromise = new Promise<number>((resolve) => { resolveEarlyExit = resolve; });
            const consoleExitListener = vscode.tasks.onDidEndTaskProcess((event) => {
                const code = event.exitCode ?? 1;
                if (myConsoleExecution === undefined) {
                    preEndedExits.set(event.execution, code);
                } else if (event.execution === myConsoleExecution) {
                    resolveEarlyExit?.(code);
                }
            });
            const consoleEndListener = vscode.tasks.onDidEndTask((event) => {
                if (myConsoleExecution === undefined) {
                    if (!preEndedExits.has(event.execution)) {
                        preEndedExits.set(event.execution, 1);
                    }
                } else if (event.execution === myConsoleExecution) {
                    resolveEarlyExit?.(1);
                }
            });
            let settleTimer: NodeJS.Timeout | undefined;
            let earlyExit: number | null;
            try {
                myConsoleExecution = await vscode.tasks.executeTask(debugConsoleTask);
                if (runId !== currentRunId) {
                    myConsoleExecution.terminate();
                    return;
                }
                consoleExecution = myConsoleExecution;
                if (preEndedExits.has(myConsoleExecution)) {
                    earlyExit = preEndedExits.get(myConsoleExecution)!;
                } else {
                    earlyExit = await Promise.race<number | null>([
                        earlyExitPromise,
                        new Promise<null>((resolve) => {
                            settleTimer = setTimeout(() => resolve(null), 3000);
                        }),
                    ]);
                }
            } finally {
                if (settleTimer) { clearTimeout(settleTimer); }
                consoleExitListener.dispose();
                consoleEndListener.dispose();
            }

            if (runId !== currentRunId) return;
            if (earlyExit !== null) {
                log(`[physical-debug] console task exited early with code ${earlyExit}`);
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
                buildTaskProvider.writeToConsole('\r\n\x1b[33m** APP LAUNCH EXITED **\x1b[0m\r\n\r\n');
                return;
            }
            log('[physical-debug] console task is running');
            buildTaskProvider.writeToConsole('\r\n\x1b[32m** APP LAUNCH SUCCEEDED **\x1b[0m\r\n\r\n');

            // 7. Attach debugger by name (--waitfor finds the --start-stopped process)
            const initCommands = [
                'platform select remote-ios',
            ];
            if (symbolsPath) {
                initCommands.push(`settings append target.exec-search-paths "${symbolsPath}"`);
            }
            const debugConfig: vscode.DebugConfiguration = {
                type: 'lldb-dap',
                request: 'attach',
                name: `Debug ${config.productName} (Device)`,
                program: appPath,
                stopOnEntry: false,
                initCommands,
                attachCommands: [
                    `device select ${devId}`,
                    `device process attach --name ${lldbQuoted(config.productName)} --waitfor --include-existing`,
                ],
            };
            log('[physical-debug] starting debug session...');
            const attachHandle = buildTaskProvider.attachActiveLaunch();
            const pendingEntry: PendingAppAttach | undefined = attachHandle
                ? { name: debugConfig.name, config, handle: attachHandle }
                : undefined;
            if (pendingEntry) {
                pendingAppAttach = pendingEntry;
            }
            let startedSession: vscode.DebugSession | undefined;
            const sessionCapture = vscode.debug.onDidStartDebugSession((session) => {
                if (!startedSession && session.name === debugConfig.name
                    && ((pendingEntry && (pendingEntry.claimedSession === session || pendingAppAttach === pendingEntry))
                        || (!pendingEntry && runId === currentRunId))) {
                    startedSession = session;
                }
            });
            let started = false;
            let startError: unknown;
            try {
                started = await vscode.debug.startDebugging(folder, debugConfig);
            } catch (error) {
                startError = error;
            } finally {
                sessionCapture.dispose();
                if (pendingEntry && pendingAppAttach === pendingEntry) {
                    pendingAppAttach = undefined;
                }
            }
            const debugSession = pendingEntry?.claimedSession ?? startedSession;
            if (runId !== currentRunId) {
                if (pendingEntry?.claimedSession) {
                    activeAppAttachSessions.delete(pendingEntry.claimedSession.id);
                    pendingEntry.observer?.onSessionEnd({ cancelled: true });
                }
                if (debugSession) {
                    log('[physical-debug] run cancelled during attach — stopping orphaned session');
                    await Promise.resolve().then(() => vscode.debug.stopDebugging(debugSession)).catch(() => {});
                }
                myConsoleExecution.terminate();
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
                return;
            }
            if (startError !== undefined || !started) {
                const errMsg = startError !== undefined
                    ? ((startError as { message?: string }).message || String(startError))
                    : undefined;
                log(errMsg ? `[physical-debug] debug session failed to start: ${errMsg}` : '[physical-debug] debug session failed to start');
                buildTaskProvider.writeToConsole('\r\n\x1b[31m** APP LAUNCH FAILED **\x1b[0m\r\n\r\n');
                if (attachHandle) {
                    attachHandle.markAttachFailed(errMsg);
                } else {
                    buildTaskProvider.markActiveLaunchFailed();
                }
                if (pendingEntry?.claimedSession) {
                    activeAppAttachSessions.delete(pendingEntry.claimedSession.id);
                    pendingEntry.observer?.onSessionEnd();
                }
                myConsoleExecution.terminate();
                if (consoleExecution === myConsoleExecution) {
                    consoleExecution = undefined;
                }
            } else if (!pendingEntry?.observer?.hasEnded) {
                attachHandle?.markRunning();
                activeDebugSession = debugSession;
                activeDebugConfig = config;
            }
        } finally {
            activeBuildAndRuns--;
        }
    }

    const buildAndRunCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.buildAndRun',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            if (!config) {
                vscode.window.showErrorMessage(
                    'No build configuration found. Run "Swift: Configure Build Tasks" first.',
                    'Configure'
                ).then((action) => {
                    if (action === 'Configure') {
                        vscode.commands.executeCommand('vsxcode.generateBuildTasks');
                    }
                });
                return;
            }
            const runId = await cancelActiveRun();
            if (runId !== currentRunId) { return; }
            // Test target: run tests instead of build-install-run; waits for the data during a reload.
            const data = await sidebarProvider.ensureProjectData(config);
            if (runId !== currentRunId) { return; }
            const target = data?.targets.find(t => t.name === config.targetName);
            if (target && isTestTarget(target.productType)) {
                const tasks = await vscode.tasks.fetchTasks({ type: TASK_TYPE });
                if (runId !== currentRunId) { return; }
                const testTask = tasks.find((t) => t.name === 'Test');
                if (testTask) {
                    await executeTaskAndWait(testTask, (exec) => {
                        if (runId !== currentRunId) { exec.terminate(); return; }
                        buildExecution = exec;
                    });
                } else {
                    vscode.window.showErrorMessage('Test task not available. Check configuration.');
                }
                return;
            }
            // The flow's own tasks bracket their builds; installing and running use the user's build folder, which
            // nothing of the editor's touches.
            switch (getDestinationType(config)) {
                case 'device':
                    await buildAndDebugPhysicalDevice(config, runId);
                    break;
                case 'mac':
                    await buildAndDebugMac(config, runId);
                    break;
                case 'simulator':
                    await buildAndDebugSimulator(config, runId);
                    break;
            }
        }
    );

    const refreshCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.refresh',
        async () => {
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            await sidebarProvider.loadProjectData(config);
            sidebarProvider.refresh();
        }
    );

    const copyAgentPromptCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.copyAgentPrompt',
        async () => {
            const { version, repository } = context.extension.packageJSON as { version: string; repository?: { url?: string } };
            const guideUrl = agentGuideUrl(repository?.url, version);
            if (!guideUrl) {
                vscode.window.showErrorMessage('VSXcode: the agent guide link couldn\'t be built from the extension\'s repository URL.');
                return;
            }
            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            await vscode.env.clipboard.writeText(agentGuidePrompt({
                guideUrl,
                version,
                projectFile: config?.projectFile,
                schemeName: config?.schemeName,
            }));
            vscode.window.showInformationMessage('VSXcode: copied a prompt for your AI agent. Paste it into the agent\'s chat.');
        }
    );

    const copyFailureContextCmd = vscode.commands.registerCommand(
        'vsxcode.copyFailureContext',
        async () => {
            const selected = await readSelectedRunForContext(projectRoot);
            if (!selected) {
                vscode.window.showInformationMessage('VSXcode: no build, test, or launch run recorded for this workspace yet.');
                return;
            }
            const markdown = formatFailureContext(selected.record, { reason: selected.reason });
            await vscode.env.clipboard.writeText(markdown);
            const prefix = selected.reason === 'failure' ? 'failed' : 'latest';
            vscode.window.showInformationMessage(
                `VSXcode: copied ${prefix} ${selected.record.kind} context (${selected.record.schemeName}) to the clipboard.`
            );
        }
    );

    const cleanDerivedDataCmd = vscode.commands.registerCommand(
        'vsxcode.sidebar.cleanDerivedData',
        async () => {
            // Deleting the tree under a live build/test/debug run would fail it mid-write.
            const buildOrRunActive = (): boolean =>
                vscode.tasks.taskExecutions.some((exec) => exec.task.definition.type === TASK_TYPE)
                || vscode.debug.activeDebugSession !== undefined
                || activeMacLaunches.size > 0
                || activeAppAttachSessions.size > 0
                || testController.isBusy
                || activeBuildAndRuns > 0
                || pendingRunFinalizers.size > 0;
            const warnBusy = (): void => {
                vscode.window.showWarningMessage(
                    'Cannot clean DerivedData while a build, test run, or debug session is active. Stop it and try again.'
                );
            };
            if (buildOrRunActive()) {
                warnBusy();
                return;
            }

            const base = derivedDataBasePath();
            const ownKey = workspaceKey(projectRoot);
            const workspaceDerivedData = derivedDataWorkspacePath(projectRoot);
            let schemeDirs: string[] = [];
            try {
                schemeDirs = (await fsp.readdir(workspaceDerivedData, { withFileTypes: true }))
                    .filter((entry) => entry.isDirectory())
                    .map((entry) => entry.name);
            } catch { /* no workspace DerivedData folder yet */ }

            // Pre-4.1.0 DerivedData folders lived directly under DerivedData/<scheme> with no workspace.json marker.
            const legacyDirs: string[] = [];
            try {
                const topDirs = (await fsp.readdir(base, { withFileTypes: true }))
                    .filter((entry) => entry.isDirectory() && entry.name !== ownKey && !entry.name.endsWith('.gone'))
                    .map((entry) => entry.name)
                    .sort();
                for (const dir of topDirs) {
                    if (await isLegacyDerivedDataRoot(path.join(base, dir))) {
                        legacyDirs.push(dir);
                    }
                }
            } catch { /* base doesn't exist yet */ }

            // The codegen tree is derived state too, so cleaning covers it; in package mode the regen below keeps the live manifest valid.
            const derivedSourcesTree = derivedSourcesPathForWorkspace(projectRoot);
            let hasDerivedSources = false;
            try {
                hasDerivedSources = (await fsp.stat(derivedSourcesTree)).isDirectory();
            } catch { /* no codegen tree for this workspace */ }

            // What VSXcode keeps for this workspace's editor: the editor's own build folder and the index SourceKit-LSP
            // keeps. Looked for in either mode: a window in package mode can find a tree an earlier one left.
            const inMemory = languageMode === 'in-memory';
            const indexTree = indexPathForWorkspace(projectRoot);
            let hasIndex = false;
            try {
                hasIndex = (await fsp.stat(indexTree)).isDirectory();
            } catch { /* nothing kept for this workspace's editor yet */ }

            const runsTree = runsPathForWorkspace(projectRoot);
            let hasRuns = false;
            try {
                hasRuns = (await fsp.stat(runsTree)).isDirectory();
            } catch { /* no saved run records for this workspace yet */ }

            if (schemeDirs.length === 0 && legacyDirs.length === 0 && !hasDerivedSources && !hasIndex && !hasRuns) {
                vscode.window.showInformationMessage('VSXcode DerivedData is already clean.');
                return;
            }

            const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            const currentSchemeFolder = config && schemeDirs.includes(schemeFolderName(config.schemeName))
                ? schemeFolderName(config.schemeName)
                : undefined;
            const currentSchemeDisplay = currentSchemeFolder !== undefined && config ? config.schemeName : undefined;

            const sizes = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: 'Measuring DerivedData…' },
                () => directorySizesBytes([
                    ...schemeDirs.map((dir) => path.join(workspaceDerivedData, dir)),
                    ...legacyDirs.map((dir) => path.join(base, dir)),
                    ...(hasDerivedSources ? [derivedSourcesTree] : []),
                    ...(hasIndex ? [indexTree] : []),
                    ...(hasRuns ? [runsTree] : [])
                ])
            );
            const derivedSourcesBytes = hasDerivedSources ? sizes.get(derivedSourcesTree) : undefined;
            const runsBytes = hasRuns ? sizes.get(runsTree) : undefined;
            const schemesBytes = schemeDirs.map((dir) => sizes.get(path.join(workspaceDerivedData, dir))).filter((bytes): bytes is number => bytes !== undefined);
            const legacyBytesList = legacyDirs.map((dir) => sizes.get(path.join(base, dir))).filter((bytes): bytes is number => bytes !== undefined);
            // Workspace picks also wipe the codegen tree, so each carries its bytes; legacy and run-records picks leave codegen untouched.
            const withDerivedSourcesBytes = (bytes: number | undefined): number | undefined =>
                bytes === undefined && derivedSourcesBytes === undefined
                    ? undefined
                    : (bytes ?? 0) + (derivedSourcesBytes ?? 0);

            // The user's builds and the editor's are apart, so each pick removes only what it names: cleaning a scheme
            // to mend one's own build leaves the editor its modules and index, and the editor's tree is a pick of its own.
            type CleanPickKind = 'workspace-schemes' | 'editor' | 'codegen' | 'legacy' | 'runs';
            type CleanPick = vscode.QuickPickItem & { cleanKind: CleanPickKind; schemes: string[]; legacyDirs: string[]; bytes: number | undefined; noun: string };
            const picks: CleanPick[] = [];
            if (currentSchemeFolder && currentSchemeDisplay) {
                const bytes = withDerivedSourcesBytes(sizes.get(path.join(workspaceDerivedData, currentSchemeFolder)));
                picks.push({
                    label: `Clean "${currentSchemeDisplay}"`,
                    description: bytes === undefined ? undefined : formatBytes(bytes),
                    detail: path.join(workspaceDerivedData, currentSchemeFolder),
                    cleanKind: 'workspace-schemes',
                    schemes: [currentSchemeFolder],
                    legacyDirs: [],
                    bytes,
                    noun: `scheme "${currentSchemeDisplay}"`,
                });
            }
            if (hasIndex) {
                // After the selected scheme's own pick; first where that scheme has no build folder of the user's.
                // In in-memory mode the codegen tree is the editor's too, and is named with the rest; in package mode it is
                // the generated package's, and only said to be regenerated.
                const withCodegen = hasDerivedSources && inMemory;
                const bytes = withDerivedSourcesBytes(sizes.get(indexTree));
                picks.push({
                    label: withCodegen ? "Clean the Editor's Build Folder, Index and Core Data Codegen" : "Clean the Editor's Build Folder and Index",
                    description: bytes === undefined ? undefined : formatBytes(bytes),
                    detail: indexTree,
                    cleanKind: 'editor',
                    schemes: [],
                    legacyDirs: [],
                    bytes,
                    noun: withCodegen ? "the editor's build folder, index and Core Data codegen" : "the editor's build folder and index",
                });
            }
            if (schemeDirs.length > 1 || (!currentSchemeFolder && schemeDirs.length > 0)) {
                const bytes = withDerivedSourcesBytes(schemesBytes.length === 0 ? undefined : schemesBytes.reduce((sum, value) => sum + value, 0));
                picks.push({
                    label: `Clean All Schemes in This Workspace (${schemeDirs.length})`,
                    description: bytes === undefined ? undefined : formatBytes(bytes),
                    detail: workspaceDerivedData,
                    cleanKind: 'workspace-schemes',
                    schemes: schemeDirs,
                    legacyDirs: [],
                    bytes,
                    noun: schemeDirs.length === 1 ? `scheme "${decodeSchemeFolderName(schemeDirs[0])}"` : `all ${schemeDirs.length} schemes in this workspace`,
                });
            }
            if (schemeDirs.length === 0 && !hasIndex && hasDerivedSources) {
                // Neither a workspace scheme folder nor anything of the editor's: the codegen tree alone (never hidden by legacy or run-records folders).
                picks.push({
                    label: 'Clean Core Data Codegen',
                    description: derivedSourcesBytes === undefined ? undefined : formatBytes(derivedSourcesBytes),
                    detail: derivedSourcesTree,
                    cleanKind: 'codegen',
                    schemes: [],
                    legacyDirs: [],
                    bytes: derivedSourcesBytes,
                    noun: 'Core Data codegen',
                });
            }
            if (hasRuns) {
                picks.push({
                    label: 'Clean Run Records',
                    description: runsBytes === undefined ? undefined : formatBytes(runsBytes),
                    detail: runsTree,
                    cleanKind: 'runs',
                    schemes: [],
                    legacyDirs: [],
                    bytes: runsBytes,
                    noun: 'saved run records and logs for this workspace',
                });
            }
            if (legacyDirs.length > 0) {
                const bytes = legacyBytesList.length === 0 ? undefined : legacyBytesList.reduce((sum, value) => sum + value, 0);
                picks.push({
                    label: `Clean Legacy Build Folders (${legacyDirs.length})`,
                    description: bytes === undefined ? undefined : formatBytes(bytes),
                    detail: base,
                    cleanKind: 'legacy',
                    schemes: [],
                    legacyDirs,
                    bytes,
                    noun: legacyDirs.length === 1 ? `legacy build folder "${legacyDirs[0]}"` : `${legacyDirs.length} legacy build folders`,
                });
            }
            const pick = picks.length === 1
                ? picks[0]
                : await vscode.window.showQuickPick(picks, { placeHolder: 'Clean DerivedData for…' });
            if (!pick) { return; }

            const formatLegacyList = (dirs: string[]): string => {
                const shown = dirs.slice(0, 5).map((dir) => `"${dir}"`);
                const rest = dirs.length - shown.length;
                return rest > 0 ? `${shown.join(', ')}, and ${rest} more` : shown.join(', ');
            };
            const sizeNote = pick.bytes === undefined ? '' : ` This frees ${formatBytes(pick.bytes)}.`;
            const codegenNote = hasDerivedSources ? ' Core Data codegen will be regenerated automatically.' : '';
            const question = pick.cleanKind === 'legacy'
                ? (pick.legacyDirs.length === 1
                    ? `Delete ${pick.noun} from before workspace isolation?${sizeNote} Current workspaces' build folders and Core Data codegen stay.`
                    : `Delete ${pick.noun} (${formatLegacyList(pick.legacyDirs)}) from before workspace isolation?${sizeNote} Current workspaces' build folders and Core Data codegen stay.`)
                : pick.cleanKind === 'runs'
                    ? `Delete ${pick.noun}?${sizeNote} Your build folders, Core Data codegen, and editor index stay.`
                    : pick.cleanKind === 'editor'
                        ? `Delete ${pick.noun} of this workspace?${sizeNote}`
                            + (inMemory ? ' The editor builds and indexes again.' : ` A window with ${OWN_SERVER_SUPPORT} left them; this window does not use them.`)
                            + ` Your own build folders stay.${hasDerivedSources && !inMemory ? codegenNote : ''}`
                        : `Delete DerivedData for ${pick.noun}?${sizeNote} The next build will start from scratch.${codegenNote}`;
            const confirmed = await vscode.window.showWarningMessage(question, { modal: true }, 'Delete');
            if (confirmed !== 'Delete') { return; }

            // Re-check: a build or test run can start while the prompts are up.
            if (buildOrRunActive()) {
                warnBusy();
                return;
            }

            const wipesCodegen = pick.cleanKind !== 'legacy' && pick.cleanKind !== 'runs' && hasDerivedSources;
            const deletions = async (): Promise<void> => {
                if (pick.cleanKind === 'legacy') {
                    for (const dir of pick.legacyDirs) {
                        await fsp.rm(path.join(base, dir), { recursive: true, force: true });
                    }
                    return;
                }
                if (pick.cleanKind === 'runs') {
                    await fsp.rm(runsTree, { recursive: true, force: true });
                    return;
                }
                for (const scheme of pick.schemes) {
                    await fsp.rm(path.join(workspaceDerivedData, scheme), { recursive: true, force: true });
                }
                if (pick.schemes.length > 0) {
                    try {
                        const remaining = (await fsp.readdir(workspaceDerivedData, { withFileTypes: true }))
                            .filter((entry) => entry.isDirectory());
                        if (remaining.length === 0) {
                            await fsp.rm(workspaceDerivedData, { recursive: true, force: true });
                        }
                    } catch { /* already gone */ }
                }
                if (wipesCodegen) {
                    await fsp.rm(derivedSourcesTree, { recursive: true, force: true });
                }
                if (pick.cleanKind === 'editor') {
                    await fsp.rm(indexTree, { recursive: true, force: true });
                }
            };
            try {
                await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: 'Cleaning DerivedData…' },
                    // In in-memory mode SourceKit-LSP holds the index, reads the codegen tree and a build of the editor's
                    // may be writing into its folder: for a deletion of any of these the language support is stopped and
                    // started again afterwards, which also generates the classes anew. A scheme's folder alone is the
                    // user's, which nothing of the editor's reads, and legacy/run-records folders belong to no live index.
                    () => (pick.cleanKind === 'editor' || wipesCodegen ? restartLanguageSupport(deletions) : deletions())
                );
            } catch (error) {
                const message = (error as { message?: string }).message || String(error);
                vscode.window.showErrorMessage(`VSXcode: failed to clean DerivedData — ${message}`);
                return;
            }
            const freed = pick.bytes === undefined ? '' : ` — freed ${formatBytes(pick.bytes)}`;
            if (pick.cleanKind === 'legacy') {
                log(`[clean-derived-data] removed ${pick.legacyDirs.length} legacy build folder(s) under ${base}`);
                vscode.window.showInformationMessage(`Cleaned ${pick.noun}${freed}.`);
            } else if (pick.cleanKind === 'runs') {
                log(`[clean-derived-data] removed run records under ${runsTree}`);
                vscode.window.showInformationMessage(`Cleaned ${pick.noun}${freed}.`);
            } else {
                const cleanedParts: string[] = [];
                if (pick.schemes.length > 0) {
                    cleanedParts.push(`${pick.schemes.length} scheme tree(s) under ${workspaceDerivedData}`);
                }
                if (wipesCodegen) {
                    cleanedParts.push('the Core Data codegen tree');
                }
                if (pick.cleanKind === 'editor') {
                    cleanedParts.push("the editor's build folder and index");
                }
                log(`[clean-derived-data] removed ${cleanedParts.join(' and ')}`);
                vscode.window.showInformationMessage(pick.cleanKind === 'editor' ? `Cleaned ${pick.noun}${freed}.` : `Cleaned DerivedData for ${pick.noun}${freed}.`);
            }
            if (wipesCodegen && !inMemory) {
                // The live manifest points at absolute paths inside the wiped tree. In in-memory mode the new start covers it.
                regeneratePackageSwift('[clean-derived-data]');
            }
        }
    );

    // ── File watcher ──────────────────────────────────────────

    // A change to a project file refreshes everything, in either format, as it always has. Creating or deleting the workspace
    // project's definition file matters only when it changes what the bundle resolves to: a format switch, or a second file
    // that Xcode would refuse. An atomic save, which can arrive as a create, resolves as before and does nothing more.
    const onProjectFileChanged = (): void => {
        sidebarProvider.refresh();
        testController.refresh();
        regeneratePackageSwift('[file-watcher]');
        void reconcileSelectionWithProject();
        // Not awaited: the prompt can sit unanswered indefinitely.
        handlePossibleBundleIdRename(log, context.workspaceState, projectRoot)
            .then((didUninstall) => { if (didUninstall) { sidebarProvider.refresh(); } })
            .catch((error) => log(`[pbxproj-watcher] rename check failed: ${error}`));
    };

    const definitionFileNames = new Set<string>(Object.values(PROJECT_FILE_NAMES));
    const lastResolutions = new Map<string, ProjectFileResolution>();
    const activationBundle = workspaceProjectBundle(context.workspaceState);
    if (activationBundle) {
        const resolution = resolveProjectFile(activationBundle);
        lastResolutions.set(canonicalPath(activationBundle), resolution);
        if ('error' in resolution && resolution.error === 'both') { reportBothDefinitionFiles(activationBundle); }
        if (!('error' in resolution) && resolution.format === 'xcproj') {
            void toolchainAtActivation.then((toolchain) => {
                if (toolchain) { warnIfXcodeCantOpenJSON(activationBundle, toolchain, log); }
            });
        }
    }
    const onDefinitionFileCreatedOrDeleted = (uri: vscode.Uri): void => {
        // Read when the event arrives, so a project picked since activation is the one followed.
        const bundle = workspaceProjectBundle(context.workspaceState);
        if (!bundle || !definitionFileNames.has(path.basename(uri.fsPath))) { return; }
        // Only the workspace project's own files: a project inside a package checkout under the workspace isn't it.
        const key = canonicalPath(bundle);
        if (canonicalPath(path.dirname(uri.fsPath)) !== key) { return; }
        const resolution = resolveProjectFile(bundle);
        const previous = lastResolutions.get(key);
        if (sameResolution(previous, resolution)) { return; }
        lastResolutions.set(key, resolution);
        log(`[file-watcher] ${'error' in resolution ? describeResolution(bundle, resolution) : `${path.basename(bundle)} now uses ${path.basename(resolution.path)}`}`);
        if ('error' in resolution) {
            if (resolution.error === 'both') { reportBothDefinitionFiles(bundle); }
        } else if (resolution.format === 'xcproj' && (previous === undefined || 'error' in previous || previous.format !== 'xcproj')) {
            // A switch to JSON: the selected Xcode may be too old to open it.
            detectXcodeToolchain().then(
                (toolchain) => warnIfXcodeCantOpenJSON(bundle, toolchain, log),
                (error) => log(`[xcode] toolchain detection failed: ${error}`)
            );
        }
        onProjectFileChanged();
    };
    const projectWatchers = ['**/*.pbxproj', '**/*.xcproj'].map((glob) => vscode.workspace.createFileSystemWatcher(glob));
    const projectWatcherListeners = projectWatchers.flatMap((projectWatcher) => [
        projectWatcher.onDidChange(onProjectFileChanged),
        projectWatcher.onDidCreate(onDefinitionFileCreatedOrDeleted),
        projectWatcher.onDidDelete(onDefinitionFileCreatedOrDeleted)
    ]);

    // ── Sync Files command ────────────────────────────────────

    const syncProjectFilesCmd = vscode.commands.registerCommand('vsxcode.syncProjectFiles', async () => {
        try {
            const summary = await reconcileProjectFiles(true);
            vscode.window.showInformationMessage(
                summary ?? 'VSXcode: project files are already in sync.'
            );
        } catch (error) {
            const message = (error as { message?: string }).message || String(error);
            vscode.window.showErrorMessage(`VSXcode: sync failed — ${message}`);
        }
    });
    context.subscriptions.push(syncProjectFilesCmd);

    // ── Auto-continue past debugger-internal stops ──────────────
    //
    // Physical-device launches with --start-stopped generate stops that must be
    // silently continued; utils/debugStops.ts holds the rules that tell them from
    // the user's own stops.
    //
    // Gate: auto-continue only fires AFTER the `configurationDone` response
    // is sent by the adapter. Stops arriving before that are part of
    // lldb-dap's launch sequence — resuming them there races the adapter's
    // state machine and triggers "Expected process to be stopped" errors
    // (observed on USB, where low latency causes `stopped` events to
    // arrive before configurationDone; Wi-Fi latency usually hides it).
    //
    // The tracker also watches the client's requests, because a user pause is
    // indistinguishable from the launch SIGSTOP without knowing what was asked for.

    const dyldTracker = vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', {
        createDebugAdapterTracker(session) {
            // macOS uses request:'launch' with stopOnEntry:false and has none of
            // the --start-stopped/attach artifacts this tracker exists to skip.
            // Scope it to attach sessions so it can never auto-continue a real
            // launch stop.
            if (session.configuration.request === 'launch') {
                return undefined;
            }
            let configDoneAck = false;
            let pending: PendingUserStop = null;
            let observer: DapAttachObserver | undefined;
            if (pendingAppAttach && session.name === pendingAppAttach.name) {
                const claimed = pendingAppAttach;
                pendingAppAttach = undefined;
                claimed.handle.arm();
                observer = createDapAttachObserver({
                    onUserStop: () => claimed.handle.markUserStop(),
                    onAttachFailed: (reason) => claimed.handle.markAttachFailed(reason),
                    onPid: (pid) => claimed.handle.setPid(pid),
                    onCrash: (reason) => claimed.handle.markCrashed(reason),
                    onExited: (code) => claimed.handle.markExited(code),
                    onSessionEnd: (state) => claimed.handle.markSessionEnded(state),
                });
                claimed.observer = observer;
                claimed.claimedSession = session;
                activeAppAttachSessions.set(session.id, {
                    session,
                    config: claimed.config,
                    handle: claimed.handle,
                    observer,
                });
            }
            const endAttachObserver = (): void => {
                observer?.onSessionEnd();
            };
            return {
                onWillReceiveMessage(message: any) {
                    observer?.onClientMessage(message);
                    // The tracker's own `continue` passes through here too and clears the mark, as intended.
                    if (message.type === 'request' && typeof message.command === 'string') {
                        pending = pendingUserStopAfterRequest(message.command, pending);
                    }
                },
                onDidSendMessage(message: any) {
                    observer?.onAdapterMessage(message);
                    // Unlock auto-continue once lldb-dap confirms configurationDone.
                    if (message.type === 'response' && message.command === 'configurationDone' && message.success) {
                        configDoneAck = true;
                        return;
                    }

                    if (message.type !== 'event' || message.event !== 'stopped') return;

                    // Pre-launch stops are owned by lldb-dap. Leave them alone.
                    if (!configDoneAck) return;

                    const body: StoppedEventBody = message.body || {};
                    const verdict = classifyStop(body, pending);
                    // A mark applies to exactly the next stop.
                    pending = null;
                    if (verdict.action === 'leave') {
                        observer?.onStopped(body);
                        if (verdict.kind === 'unrecognized') {
                            log(`[debug-tracker] leaving stop alone (${verdict.why})`);
                        }
                        return;
                    }
                    log(`[debug-tracker] auto-continuing past ${verdict.why}`);
                    Promise.resolve(session.customRequest('continue', {
                        threadId: body.threadId ?? 1,
                    })).catch(() => {});
                },
                onWillStopSession() {
                    endAttachObserver();
                },
                onError() {
                    endAttachObserver();
                },
                onExit() {
                    endAttachObserver();
                },
            };
        },
    });

    // Read-only macOS launch observer, separate from dyldTracker so it never auto-continues 'stopped' events.
    const macLaunchTracker = vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', {
        createDebugAdapterTracker(session) {
            if (session.configuration.request !== 'launch') {
                return undefined;
            }
            if (!pendingMacLaunch
                || session.configuration.program !== pendingMacLaunch.program
                || session.name !== pendingMacLaunch.name) {
                return undefined;
            }
            const claimed = pendingMacLaunch;
            pendingMacLaunch = undefined;
            claimed.claimedSession = session;
            const observer = claimed.observer;
            activeMacLaunches.set(session.id, { session, observer, tracked: true });
            const finalize = (): void => {
                activeMacLaunches.delete(session.id);
                void trackFinalizer(observer.finalize());
            };
            return {
                onWillReceiveMessage(message: unknown) {
                    observer.onClientMessage(message);
                },
                onDidSendMessage(message: unknown) {
                    observer.onAdapterMessage(message);
                },
                onWillStopSession() {
                    finalize();
                },
                onError() {
                    finalize();
                },
                onExit() {
                    finalize();
                },
            };
        },
    });

    // ── Debug cleanup ──────────────────────────────────────────

    const onDebugEnd = vscode.debug.onDidTerminateDebugSession(async (session) => {
        // Finalize before the activeDebugSession guard so fast-exiting macOS binaries are still recorded.
        const macEntry = activeMacLaunches.get(session.id);
        if (macEntry) {
            activeMacLaunches.delete(session.id);
            void trackFinalizer(macEntry.observer.finalize(macEntry.tracked ? undefined : { cancelled: true }));
        }
        // Settle Simulator/Device attach observers before the activeDebugSession guard too so fast crashes/exits are recorded.
        const attachEntry = activeAppAttachSessions.get(session.id);
        if (attachEntry) {
            activeAppAttachSessions.delete(session.id);
            attachEntry.observer.onSessionEnd();
        }
        const isCurrentSession = session === activeDebugSession;
        const runConfig = isCurrentSession ? activeDebugConfig : undefined;
        if (isCurrentSession) {
            activeDebugSession = undefined;
            activeDebugConfig = undefined;
        }
        const shouldTeardown = isCurrentSession || (attachEntry !== undefined && attachEntry.handle.isCurrent());
        if (!shouldTeardown) return;

        // Physical device: killing the console process (devicectl --console) terminates the app.
        // Next launch uses --terminate-existing as a safety net.
        // The run's own selection: one picked during the session names another products folder than the app it launched.
        const config = runConfig ?? attachEntry?.config ?? context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        const dest = config ? getDestinationType(config) : 'simulator';

        // macOS: lldb-dap owns the launched process; ending the session already
        // terminated it. There is no console task or simctl app to clean up.
        if (dest === 'mac') {
            log('[debug-end] mac launch session ended');
            return;
        }

        // Silence non-zero pipeline teardown on the task terminal without setting entry.stopping when attachEntry already classified the exit.
        if (attachEntry) {
            attachEntry.handle.markTerminalStopping();
        } else {
            buildTaskProvider.markActiveLaunchStopping();
        }

        // Simulator: terminate the app first, then kill the console process.
        // simctl terminate tells the simulator runtime to stop the app (which is
        // a separate process not in our group), then killConsoleProcess ends the
        // monitoring process (simctl launch --console-pty) and completes the task.
        if (config && dest === 'simulator') {
            const appPath = builtAppPath(config, projectRoot);
            const resolved = await resolveBundleIdForLaunch({
                appPath,
                pbxprojPath: definitionFileIfAny(path.join(projectRoot, config.projectFile)),
                targetName: config.targetName,
                configurationName: buildConfigurationOf(config),
                devBundleId: config.devBundleId,
            });
            if (resolved && (!attachEntry || !attachEntry.handle.isSuperseded())) {
                const udid = config.simulatorUdid || config.simulatorDevice;
                log(`[debug-end] terminating app "${resolved.bundleId}" on simulator`);
                await execFile('xcrun', simctlTerminateArgs(udid, resolved.bundleId)).catch(() => undefined);
            }
        }

        log('[debug-end] killing console process');
        if (attachEntry) {
            attachEntry.handle.killConsoleProcess();
        } else {
            buildTaskProvider.killConsoleProcess();
        }
    });

    const onDebugStart = vscode.debug.onDidStartDebugSession((session) => {
        const config = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        const target = config ? getDestinationType(config) : 'simulator';
        log(`[run-and-debug] ${session.name} — debugger active on ${target}`);
    });

    // Terminating a finished task logs "Task to terminate not found", so drop
    // handles as they end. Match on identity, never name: a killed task's end
    // event can land after the next same-named execution is stored, and clearing
    // that live handle would leave it unterminatable.
    const onTaskEnd = vscode.tasks.onDidEndTask((event) => {
        if (event.execution === buildExecution) { buildExecution = undefined; }
        if (event.execution === consoleExecution) { consoleExecution = undefined; }
    });

    // ── Register all disposables ──────────────────────────────

    context.subscriptions.push(
        generateCommand, generateWithOptionsCommand, generateBuildTasksCommand, restartLanguageServerCommand, removeGeneratedPackageCommand,
        turnOffSwiftExtensionServerCommand, turnOnSwiftExtensionServerCommand,
        taskProvider, debugProvider, treeView, testController,
        changeProjectCmd, changeTargetCmd, changeSchemeCmd, changeBuildConfigurationCmd, changeBundleIdCmd,
        toggleDevBundleIdCmd, enableDevBundleIdCmd, disableDevBundleIdCmd, uninstallStaleAppsCmd,
        selectSimulatorCmd, changeSwiftVersionCmd, changeStrictConcurrencyCmd, buildCmd, buildAndRunCmd, refreshCmd,
        cleanDerivedDataCmd, copyAgentPromptCmd, copyFailureContextCmd,
        ...projectWatchers, ...projectWatcherListeners, dyldTracker, macLaunchTracker, onDebugStart, onDebugEnd, onTaskEnd
    );

    const windowBridgeHost: WindowBridgeHost = {
        workspacePath: projectRoot,
        isTrusted: () => vscode.workspace.isTrusted === true,
        getBuildConfig: () => context.workspaceState.get<BuildTaskConfig>('buildTaskConfig'),
        getLanguageStatus: () => resolvedLanguageSupport?.status(),
        runLspDiagnostics: async (filePaths, signal) => resolvedLanguageSupport?.diagnostics(filePaths, signal),
        getFormatInfo: () => swiftFormatProvider.getAgentFormatInfo(projectRoot),
        runBuild: (request, signal) => buildTaskProvider.runAgentBuild(request, signal),
        listTests: (signal) => testController.listTests(signal),
        runTests: (request, signal) => testController.runTestsForAgent(request, signal),
        confirmSensitiveSetting: async (details) => {
            const scopeLabel = [details.target, details.configuration].filter(Boolean).join(' / ') || 'project';
            const choice = await vscode.window.showWarningMessage(
                `An AI agent wants to change sensitive build setting ${details.key} = "${details.value}" (${scopeLabel}) in ${details.projectFile}. Allow this change?`,
                { modal: true },
                'Allow'
            );
            return choice === 'Allow';
        },
        applySelection: async (nextConfig, changed) => {
            const current = context.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
            const persisted = context.workspaceState.update('buildTaskConfig', nextConfig);
            if (!current) {
                void vscode.commands.executeCommand('setContext', 'vsxcode.buildTasksConfigured', true);
                sidebarProvider.refresh();
            } else if (nextConfig.projectFile !== current.projectFile) {
                sidebarProvider.refresh();
            } else {
                sidebarProvider.notifyConfigChanged();
                if (SELECTION_FIELDS_IN_DATA.some((field) => nextConfig[field] !== current[field])) {
                    sidebarProvider.loadProjectData(nextConfig).catch((error) => log(`[sidebar] reload failed: ${error}`));
                }
            }
            await persisted;
            if (windowClosing) { return; }
            refreshLanguageSupport('[selection]');
            if (changed.seeded || changed.configurationChanged || changed.targetChanged || changed.projectChanged) {
                await reseedBundleIdBaseline();
            }
            if (windowClosing) { return; }
            if ((changed.seeded || changed.destinationChanged) && workspaceManaged && languageMode === 'package') {
                await reconfigureSourceKitLSP(projectRoot, nextConfig, log);
            }
            if (windowClosing) { return; }
            if (changed.seeded || changed.projectChanged || changed.schemeChanged) {
                testController.refresh();
            }
        },
        onProjectMutated: () => {
            if (windowClosing) { return; }
            refreshLanguageSupport('[project-sync]');
            sidebarProvider.refresh();
        }
    };

    const previousSocketStart = windowSocketStart;
    resolvedWindowSocket = undefined;
    const socketGen = (windowSocketGeneration += 1);
    const agentBackend = createWindowToolBackend(windowBridgeHost);
    windowSocketStart = (async (): Promise<WorkspaceSocketServer | undefined> => {
        if (previousSocketStart) {
            await previousSocketStart.then((srv) => srv?.dispose()).catch(() => undefined);
        }
        if (windowClosing || socketGen !== windowSocketGeneration) {
            return undefined;
        }
        try {
            const server = await startWorkspaceSocketServer(projectRoot, agentBackend, {
                extensionVersion
            });
            if (windowClosing || socketGen !== windowSocketGeneration) {
                await server.dispose().catch(() => undefined);
                return undefined;
            }
            resolvedWindowSocket = server;
            log(`[agent] workspace MCP socket listening at ${server.socketPath}`);
            return server;
        } catch (error) {
            log(`[agent] failed to start workspace MCP socket: ${(error as Error)?.message || String(error)}`);
            return undefined;
        }
    })();
    void swiftFormatProvider.materializeEffectiveConfig(projectRoot);
    const launcherShimReady: Promise<string | undefined> = extRoot
        ? ensureLauncherShim({
            cliScriptPath: path.join(extRoot, 'out', 'cli', 'vsxcodeCli.js'),
            vscodeExecPath: process.execPath,
            extensionVersion
        }).then(
            ({ launcherPath, updated }) => {
                if (!windowClosing && updated) {
                    log(`[agent] updated CLI launcher shim at ${launcherPath}`);
                }
                return launcherPath;
            },
            (error: unknown) => {
                if (!windowClosing) {
                    log(`[agent] failed to update CLI launcher shim: ${error instanceof Error ? error.message : String(error)}`);
                }
                return undefined;
            }
        )
        : Promise.resolve(undefined);

    const previousCursorMcp = cursorMcpHandle;
    const cursorGen = (cursorMcpGeneration += 1);
    cursorMcpHandle = startCursorMcpRegistration(vscode, {
        projectRoot,
        launcherShimReady: previousCursorMcp
            ? previousCursorMcp.dispose().catch(() => undefined).then(() => launcherShimReady)
            : launcherShimReady,
        isCancelled: () => windowClosing || cursorGen !== cursorMcpGeneration,
        log
    });

    const connectAgentCmd = vscode.commands.registerCommand('vsxcode.connectAgent', async () => {
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady,
            isTrusted: () => vscode.workspace.isTrusted === true,
            isCursorMcpRegistered: () => cursorMcpHandle?.isRegistered() === true,
            log
        });
    });
    context.subscriptions.push(connectAgentCmd);

    // One-time migration notice for users with old file-based build tasks
    const oldScriptsExist = fs.existsSync(path.join(projectRoot, '.vscode', 'scripts', 'build.sh'));
    const noticeShown = context.workspaceState.get<boolean>('migrationNoticeShown');
    if (oldScriptsExist && !noticeShown) {
        vscode.window.showInformationMessage(
            'VSXcode now uses integrated build tasks. You can safely delete .vscode/scripts/ and the build entries in tasks.json/launch.json.'
        );
        context.workspaceState.update('migrationNoticeShown', true);
    }

    } // end setupFullExtension
}

export function deactivate(): Promise<void> {
    // VS Code waits for this, within the time it gives a closing window. Mark closing and abort the workspace socket
    // before cancelling active runs so no late RPC starts work after run cleanup begins, and any in-flight RPC drains.
    currentRunId += 1;
    windowClosing = true;
    supportGeneration += 1;
    windowSocketGeneration += 1;
    cursorMcpGeneration += 1;

    const channel = outputChannel;
    const activeSocket = resolvedWindowSocket;
    resolvedWindowSocket = undefined;
    const socketStart = windowSocketStart;
    windowSocketStart = undefined;
    const socketStop = (activeSocket
        ? activeSocket.dispose()
        : socketStart?.then((srv) => srv?.dispose()))
        ?.catch((error: unknown) => {
            channel?.appendLine(`[${new Date().toLocaleTimeString()}] [agent] stopping workspace MCP socket failed: ${error instanceof Error ? error.message : String(error)}`);
        });

    const provider = activeTaskProvider;
    activeTaskProvider = undefined;
    const controller = activeTestController;
    activeTestController = undefined;
    activeDebugSession = undefined;
    activeDebugConfig = undefined;

    // Terminate task handles before cancelling active run records so detached child processes exit before temp bundles are removed.
    provider?.markActiveLaunchStopping();
    pendingAppAttach = undefined;
    for (const entry of activeAppAttachSessions.values()) {
        entry.handle.markUserStop();
        entry.observer.onSessionEnd({ cancelled: true });
    }
    activeAppAttachSessions.clear();
    if (consoleExecution) {
        consoleExecution.terminate();
        consoleExecution = undefined;
    }
    if (buildExecution) {
        buildExecution.terminate();
        buildExecution = undefined;
    }

    const runFinalizers: Promise<unknown>[] = [];
    if (provider) {
        runFinalizers.push(provider.cancelActiveRuns());
    }
    if (controller) {
        runFinalizers.push(controller.cancelActiveRuns());
    }
    if (pendingMacLaunch) {
        const pending = pendingMacLaunch;
        pendingMacLaunch = undefined;
        runFinalizers.push(trackFinalizer(pending.observer.finalize({ cancelled: true })));
    }
    for (const entry of activeMacLaunches.values()) {
        runFinalizers.push(trackFinalizer(entry.observer.finalize({ cancelled: true })));
    }
    activeMacLaunches.clear();

    const support = languageSupport;
    languageSupport = undefined;
    resolvedLanguageSupport = undefined;
    const activeCursorMcp = cursorMcpHandle;
    cursorMcpHandle = undefined;
    const cursorMcpStop = activeCursorMcp
        ?.dispose()
        .catch((error: unknown) => {
            channel?.appendLine(`[${new Date().toLocaleTimeString()}] [agent] stopping Cursor MCP registration failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    return Promise.allSettled([stopping, support?.then((running) => running?.stop()), socketStop, cursorMcpStop, ...runFinalizers, ...pendingRunFinalizers])
        .then((results) => {
            for (const result of results) {
                if (result.status === 'rejected') {
                    const error: unknown = result.reason;
                    channel?.appendLine(`[${new Date().toLocaleTimeString()}] [language] stopping the language support failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        })
        .finally(() => {
            outputChannel = undefined;
            channel?.dispose();
        });
}
