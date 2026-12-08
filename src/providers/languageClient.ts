import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type {
    ClientCapabilities, DocumentSelector, DynamicFeature, ErrorHandler, FeatureState, LanguageClient, LanguageClientOptions,
    ServerCapabilities, ServerOptions, StaticFeature
} from 'vscode-languageclient/node';

import type { DestinationType } from '../types/interfaces';
import { buildGraph } from '../buildServer/buildGraph';
import type { BuildGraphTarget } from '../buildServer/buildGraph';
import { createPrepare, runBackgroundBuild } from '../buildServer/prepare';
import { holdsSharedSource, oneHolderPerSource } from '../buildServer/sharedSources';
import { createFrontScheme, DWELL_MS, hasDwelt } from '../buildServer/frontScheme';
import { changesSchemes, readSchemeFiles } from '../parsers/schemes';
import { findLocalPackageFolders } from '../parsers/packages';
import { createPackageSchemes, isManifestName, packageBuildVerdict, packageOfFile } from '../buildServer/packageSchemes';
import type { PackageBuildVerdict } from '../buildServer/packageSchemes';
import type { BackgroundBuild, BuildOutcome, BuildOutput } from '../buildServer/prepare';
import { createStandIns, triedTargets, withStandIns } from '../buildServer/standInModules';
import type { StandInTarget } from '../buildServer/standInModules';
import type { EditorBuildAction } from '../generators/buildTasks';
import { editorTranslatedSettings } from '../generators/buildTasks';
import { applyRecord, createArgumentsStore, createDriverReader, emptyRecord, packageTargets, productsFolderOf, translationFingerprint } from '../buildServer/xcodeArguments';
import type { ArgumentsRecord, ModelTarget } from '../buildServer/xcodeArguments';
import { startBuildServer } from '../buildServer/server';
import type { BuildServer, BuildServerModel, BuildServerTarget } from '../buildServer/server';
import { MANIFEST_NAME, isPackageManifest, manifestFirstLine, manifestTarget, manifestTargetName, manifestToolchain, packageEventOf, packageFolders, readToolsVersion } from '../buildServer/packageManifests';
import { OPAQUE_DIR_EXTENSIONS, RECONCILE_SKIP_DIRS, walkTargetDirectory } from '../sync/pbxprojSync';
import {
    currentCoreDataSources, derivedSourcesPathForWorkspace, generateCoreDataClasses, pruneStaleDerivedSources, workspaceKey, writeWorkspaceMarker
} from '../utils/coreDataCodegen';
import type { CoreDataTarget } from '../utils/coreDataCodegen';
import { editorBuildStampPath, editorDerivedDataPath, editorProductsRoot, indexPathForWorkspace, productDirForDestination, registeredAppsRecordPath } from '../utils/destination';
import type { UserActivity } from '../utils/userActivity';
import type { LanguageToolchain } from '../utils/languageMode';
import { isXcodeFirstLaunchComplete } from '../utils/version';
import type { LanguageTests, SourceKitTestItem, TestTargetSources } from '../utils/testTree';
import { createUriSerializer, runLspDiagnostics } from '../agent/lspDiagnostics';
import type { LspDocumentDiagnosticReport, LspOpenDocumentInfo } from '../agent/lspDiagnostics';
import type { DiagnosticsResult } from '../agent/tools';
import type { LanguageSupportStatus } from '../agent/windowBridge';

/** SourceKit-LSP's scheme for the documents it generates (interfaces, macro expansions). */
const SERVER_SCHEME = 'sourcekit-lsp';
/** Their scheme in the editor: VSXcode's own, since the Swift extension's content provider owns `sourcekit-lsp`. */
const REFERENCE_DOCUMENT_SCHEME = 'vsxcode-sourcekit-lsp';
const FORMATTING_METHODS: ReadonlySet<string> = new Set([
    'textDocument/formatting', 'textDocument/rangeFormatting', 'textDocument/onTypeFormatting'
]);
/** How long SourceKit-LSP gets to shut down; a closing window gives deactivation 5 s in all. */
const STOP_TIMEOUT_MS = 2000;
/** How long its process gets to exit after that before it is killed. */
const EXIT_WAIT_MS = 1000;
/** Disk events become one refresh this long after the last one, and no later than the cap after the first. */
const DISK_QUIET_MS = 300;
const DISK_CAP_MS = 2000;
/** When the active document is named to the server again after a change notice, unless a prepare request came meanwhile. */
const LOOK_AGAIN_MS = [250, 1000];
/**
 * How long a request for the tests waits for the server's first `workspace/tests/refresh`. Until it, a server that knows
 * the client takes refreshes answers `workspace/tests` with nothing (measured: 6.2 to 14.1 s after the start for 2,080
 * tests); one that never sends a refresh (a project without tests) is asked anyway after this.
 */
const TESTS_READY_CAP_MS = 30000;
/** What a build's output for the editor doesn't depend on: changes there don't make it older (xcodebuild reads none of VS Code's settings, tasks or launch files). */
const NOT_BUILD_INPUT_FOLDERS: ReadonlySet<string> = new Set(['.git', 'xcuserdata', '.vscode']);
const NOT_BUILD_INPUT_FILES: ReadonlySet<string> = new Set(['.DS_Store']);

/** Whether a changed path is in an asset catalog or is a string catalog, from which Xcode generates Swift sources. */
function feedsGeneratedSources(parts: readonly string[]): boolean {
    return parts[parts.length - 1].toLowerCase().endsWith('.xcstrings') || parts.some((part) => part.toLowerCase().endsWith('.xcassets'));
}

/** What the build graph is computed for. */
export interface LanguageSelection {
    /** The selected project's definition file. */
    projectFilePath: string;
    destination: DestinationType;
    /** The selected scheme, which the editor's build builds. */
    schemeName: string;
    /** The selected target. */
    targetName: string;
    /** The selected build configuration, which the graph, the editor's builds and their folders follow. */
    configuration: string;
}

export interface LanguageSupportOptions {
    workspaceFolder: vscode.WorkspaceFolder;
    /** The stored selection, read at the start and at every refresh; undefined when there is none. */
    selection: () => LanguageSelection | undefined;
    /** The selected Xcode's developer folder. */
    developerDir: string;
    toolchain: LanguageToolchain;
    /** The extension's version, reported to SourceKit-LSP by the build server. */
    extensionVersion: string;
    /** The builds and test runs the user has under way; the support listens to them while it runs. */
    userActivity: UserActivity;
    /**
     * The build VSXcode runs for the editor, for the stored selection or, given `other`, for that scheme and kind of
     * destination: its command line for an action, with or without updating the packages first. Nothing when there is
     * no selection.
     */
    editorBuild: (other?: { schemeName: string; destination: DestinationType }) => {
        commandLineFor(action: EditorBuildAction, skipPackageUpdates: boolean): string;
        /** xcodebuild's own list of a scheme's targets for an action, as the editor's folder holds them. */
        listingFor(scheme: string, action: EditorBuildAction): string;
    } | undefined;
    /**
     * Settles once the stored selection has been checked against what exists (a simulator that is gone is replaced
     * when the window opens): no build of the editor's starts before it, or before the coordinator's limit for it.
     * Absent where nothing was checked.
     */
    selectionChecked?: () => Promise<void>;
    log: (message: string) => void;
    /**
     * SourceKit-LSP's `workspace/tests/refresh` only; never at the client's start, since a `workspace/tests` beside the
     * first diagnostics delays them.
     */
    testsChanged?: () => void;
    /**
     * The library gave up on SourceKit-LSP (it crashed too often, a restart failed, or its connection kept failing):
     * nothing serves until the support is started again. Called once.
     */
    serverGone?: () => void;
}

export interface LanguageSupport {
    /**
     * Computes the build graph again for the stored selection and tells the server when it differs. Requests made
     * while one runs are folded into one more run. Never rejects: a failure is logged and the model stays.
     */
    refresh(reason: string): Promise<void>;
    /**
     * A path was created, changed or deleted in the workspace. Each makes the build output older than the workspace,
     * unless nothing built depends on the path. A created or deleted one also refreshes shortly when that can change
     * a target's files; a changed one does nothing more.
     */
    diskChanged(path: string, kind: 'created' | 'changed' | 'deleted'): void;
    /**
     * Stops a background build, lets a running refresh finish, stops SourceKit-LSP and removes the build server's
     * folder; settles once the build's and the server's processes are gone, within the time a closing window gives,
     * whatever each part came to: a part that failed is rethrown only after the server's process is gone.
     */
    stop(): Promise<void>;
    /**
     * SourceKit-LSP's `workspace/tests` answer with the test targets as the build graph gives them, before a shared file is
     * kept by one of its holders. `'stopped'` when the client stopped while the request was under way (a restart, or the
     * library restarting a server that crashed); undefined when nothing serves, the server doesn't offer the request, or it
     * failed otherwise.
     */
    workspaceTests(): Promise<LanguageTests | 'stopped' | undefined>;
    status(): LanguageSupportStatus;
    /** Pulls live diagnostics, or returns `undefined` if the server is unavailable or disconnects mid-request. */
    diagnostics(filePaths: readonly string[], signal?: AbortSignal): Promise<DiagnosticsResult | undefined>;
}

// vscode.Uri does not round-trip a query that holds both `=` and `%3D`, which SourceKit-LSP's URIs do; Node's URL does.
const uriConverters = {
    protocol2Code(value: string): vscode.Uri {
        if (!value.startsWith(`${SERVER_SCHEME}:`)) {
            return vscode.Uri.parse(value);
        }
        const url = new URL(value);
        return vscode.Uri.from({
            scheme: REFERENCE_DOCUMENT_SCHEME,
            authority: url.host,
            path: url.pathname,
            query: url.search.replace(/^\?/, ''),
            fragment: url.hash.replace(/^#/, '')
        });
    },
    code2Protocol(value: vscode.Uri): string {
        if (value.scheme !== REFERENCE_DOCUMENT_SCHEME) {
            return value.toString();
        }
        const url = new URL(`${SERVER_SCHEME}://`);
        url.host = value.authority;
        url.pathname = value.path;
        url.search = value.query ? `?${value.query}` : '';
        url.hash = value.fragment ? `#${value.fragment}` : '';
        return url.toString();
    }
};

/** Declares one of SourceKit-LSP's own capabilities, in the form Swift 6.3 and later read. */
function declare(capabilities: ClientCapabilities, name: string, options: Record<string, unknown> = {}): void {
    capabilities.experimental = { ...(capabilities.experimental as Record<string, unknown> | undefined), [name]: { supported: true, ...options } };
}

function messageOf(error: unknown): string {
    return (error as { message?: string }).message || String(error);
}

/** Generated interfaces and macro expansions as read-only documents: their text comes from the server on request. */
class ReferenceDocuments implements StaticFeature {
    private registration: vscode.Disposable | undefined;

    constructor(private readonly client: LanguageClient) {}

    fillClientCapabilities(capabilities: ClientCapabilities): void {
        declare(capabilities, 'workspace/getReferenceDocument');
    }

    initialize(): void {
        this.registration = vscode.workspace.registerTextDocumentContentProvider(REFERENCE_DOCUMENT_SCHEME, {
            provideTextDocumentContent: async (uri, token) => {
                const result = await this.client.sendRequest<{ content?: string } | null>(
                    'workspace/getReferenceDocument', { uri: this.client.code2ProtocolConverter.asUri(uri) }, token
                );
                return result?.content ?? 'Unable to retrieve the document from SourceKit-LSP.';
            }
        });
    }

    getState(): FeatureState {
        return { kind: 'static' };
    }

    clear(): void {
        this.registration?.dispose();
        this.registration = undefined;
    }
}

interface PeekDocumentsParams {
    uri: string;
    position: { line: number; character: number };
    locations: Array<string | { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }>;
}

/** What the server sends for Expand Macro: documents to show in a peek view at a position. */
class PeekDocuments implements StaticFeature {
    private registration: vscode.Disposable | undefined;

    constructor(private readonly client: LanguageClient) {}

    fillClientCapabilities(capabilities: ClientCapabilities): void {
        declare(capabilities, 'workspace/peekDocuments', { peekLocation: true });
    }

    initialize(): void {
        this.registration = this.client.onRequest('workspace/peekDocuments', async (params: PeekDocumentsParams) => {
            const converter = this.client.protocol2CodeConverter;
            const uri = converter.asUri(params.uri);
            const position = new vscode.Position(params.position.line, params.position.character);
            const locations = params.locations.map((location) => (typeof location === 'string'
                ? new vscode.Location(converter.asUri(location), new vscode.Position(0, 0))
                : converter.asLocation(location)));
            // A peek already open here would close instead of showing the new documents: a placeholder beside it closes it first.
            const beside = new vscode.Position(position.line, position.character === 0 ? 1 : position.character - 1);
            const placeholder = [new vscode.Location(vscode.Uri.parse(''), new vscode.Position(0, 0))];
            await vscode.commands.executeCommand('editor.action.peekLocations', uri, beside, placeholder, 'peek');
            await vscode.commands.executeCommand('editor.action.peekLocations', uri, position, locations, 'peek');
            return { success: true };
        });
    }

    getState(): FeatureState {
        return { kind: 'static' };
    }

    clear(): void {
        this.registration?.dispose();
        this.registration = undefined;
    }
}

/**
 * SourceKit-LSP's request that the client ask for the tests again, which it sends only to a client that declares it, when
 * the list of tests changed and once after its first indexing (measured with Xcode 27.2's).
 */
class TestsRefresh implements StaticFeature {
    private registration: vscode.Disposable | undefined;

    constructor(private readonly client: LanguageClient, private readonly changed: () => void) {}

    fillClientCapabilities(capabilities: ClientCapabilities): void {
        declare(capabilities, 'workspace/tests/refresh');
    }

    initialize(): void {
        this.registration = this.client.onRequest('workspace/tests/refresh', () => {
            this.changed();
            return null;
        });
    }

    getState(): FeatureState {
        return { kind: 'static' };
    }

    clear(): void {
        this.registration?.dispose();
        this.registration = undefined;
    }
}

/** Tells the server which document is in front, which it prepares first; one the client doesn't serve is reported as none. */
class ActiveDocument implements StaticFeature {
    private subscription: vscode.Disposable | undefined;
    private last: string | null | undefined;

    constructor(
        private readonly client: LanguageClient,
        private readonly serves: (document: vscode.TextDocument) => boolean,
        private readonly log: (message: string) => void
    ) {}

    fillClientCapabilities(capabilities: ClientCapabilities): void {
        declare(capabilities, 'window/didChangeActiveDocument');
    }

    initialize(capabilities: ServerCapabilities): void {
        // Offered as `{ version: 1 }`.
        const offered = (capabilities.experimental as Record<string, { version?: unknown } | undefined> | undefined)?.['window/didChangeActiveDocument'];
        if (typeof offered?.version !== 'number' || offered.version < 1) {
            return;
        }
        this.subscription = vscode.window.onDidChangeActiveTextEditor((editor) => this.send(editor?.document));
        this.send(vscode.window.activeTextEditor?.document);
    }

    getState(): FeatureState {
        return { kind: 'static' };
    }

    clear(): void {
        this.subscription?.dispose();
        this.subscription = undefined;
        this.last = undefined;
    }

    /**
     * Names the document in front to the server once more, which makes it prepare that document's target when it
     * takes the target for out of date. Nothing when the server doesn't take the notification or no served document
     * is in front.
     */
    resend(): void {
        const document = vscode.window.activeTextEditor?.document;
        if (this.subscription && document && this.serves(document)) {
            this.last = undefined;
            this.send(document);
        }
    }

    private send(document: vscode.TextDocument | undefined): void {
        const identifier = document && this.serves(document) ? this.client.code2ProtocolConverter.asTextDocumentIdentifier(document) : null;
        const uri = identifier?.uri ?? null;
        if (uri === this.last) {
            return;
        }
        this.last = uri;
        this.client.sendNotification('window/didChangeActiveDocument', { textDocument: identifier })
            .then(undefined, (error) => this.log(`[language] could not report the active document: ${messageOf(error)}`));
    }
}

/** momc takes the language's major version. */
function momcSwiftVersion(target: BuildGraphTarget): string {
    return (target.swiftLanguageVersion ?? '5').split('.')[0];
}

/** Every file under a folder with its size and modification time, in name order. */
async function fileStamps(folder: string, relative = ''): Promise<Array<[string, number, number]>> {
    const stamps: Array<[string, number, number]> = [];
    const entries = await fsp.readdir(path.join(folder, relative), { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            stamps.push(...await fileStamps(folder, place));
        } else {
            const stat = await fsp.stat(path.join(folder, place));
            stamps.push([place, stat.size, stat.mtimeMs]);
        }
    }
    return stamps;
}

/** What a target's Core Data classes are generated from, recorded with the output: an unchanged model then costs no momc run. */
async function coreDataInputs(target: BuildGraphTarget): Promise<unknown> {
    return {
        module: target.moduleName,
        platform: target.platform,
        deploymentTarget: target.deploymentTarget,
        swiftVersion: momcSwiftVersion(target),
        models: await Promise.all(target.dataModels.map(async (model) => ({ path: model, files: await fileStamps(model).catch(() => []) })))
    };
}

/**
 * The generated Core Data classes of the graph's targets, by target name: the outputs that still stand, and with
 * `generate` the ones momc has to make again, after which outputs no target has any more are pruned. Without
 * `generate` (the start, which never waits for momc) `pending` says some are missing.
 */
async function coreDataClasses(
    root: string,
    graph: readonly BuildGraphTarget[],
    generate: boolean,
    log: (message: string) => void
): Promise<{ generated: Map<string, string[]>; pending: boolean }> {
    const tree = derivedSourcesPathForWorkspace(root);
    const withModels = graph.filter((target) => target.dataModels.length > 0);
    const generated = new Map<string, string[]>();
    const stale: CoreDataTarget[] = [];
    for (const target of withModels) {
        const inputs = await coreDataInputs(target);
        const current = await currentCoreDataSources(path.join(tree, target.name), inputs);
        if (current === undefined) {
            stale.push({
                name: target.name, moduleName: target.moduleName, modelPaths: target.dataModels, platform: target.platform,
                deploymentTarget: target.deploymentTarget, swiftVersion: momcSwiftVersion(target), inputs
            });
        } else if (current.length > 0) {
            generated.set(target.name, current);
        }
    }
    if (!generate) {
        return { generated, pending: stale.length > 0 };
    }
    for (const [name, files] of await generateCoreDataClasses(root, stale, log)) {
        generated.set(name, files);
    }
    await pruneStaleDerivedSources(root, new Set(withModels.map((target) => target.name)), (message) => log(`[codegen] ${message}`))
        .catch((error) => log(`[codegen] prune failed: ${messageOf(error)}`));
    return { generated, pending: false };
}

/** Resolves once the process is gone: at once when it has exited, else after up to a second, then after a kill. */
function exited(child: ChildProcess | undefined): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const kill = setTimeout(() => child.kill('SIGKILL'), EXIT_WAIT_MS);
        // A kill ends any process; this only keeps a lost event from holding up a closing window.
        const giveUp = setTimeout(resolve, EXIT_WAIT_MS + 1000);
        child.once('exit', () => {
            clearTimeout(kill);
            clearTimeout(giveUp);
            resolve();
        });
    });
}

/** The channel the library writes to, and the end of its writes. */
export interface GuardedChannel {
    channel: vscode.LogOutputChannel;
    close(): void;
}

/**
 * A view of `target` for the library, whose writes do nothing after `close()`. A disposed channel throws, and the
 * library writes as its connection closes (an error, on a killed server), which can come after the process's exit.
 */
export function guardedChannel(target: vscode.LogOutputChannel): GuardedChannel {
    let open = true;
    const when = <A extends unknown[]>(write: (...args: A) => void) => (...args: A): void => {
        if (open) {
            write(...args);
        }
    };
    const channel: vscode.LogOutputChannel = {
        get name() { return target.name; },
        get logLevel() { return target.logLevel; },
        onDidChangeLogLevel: (listener, thisArgs, disposables) => target.onDidChangeLogLevel(listener, thisArgs, disposables),
        trace: when((message: string, ...args: unknown[]) => target.trace(message, ...args)),
        debug: when((message: string, ...args: unknown[]) => target.debug(message, ...args)),
        info: when((message: string, ...args: unknown[]) => target.info(message, ...args)),
        warn: when((message: string, ...args: unknown[]) => target.warn(message, ...args)),
        error: when((error: string | Error, ...args: unknown[]) => target.error(error, ...args)),
        append: when((value: string) => target.append(value)),
        appendLine: when((value: string) => target.appendLine(value)),
        replace: when((value: string) => target.replace(value)),
        clear: when(() => target.clear()),
        show: when((...args: unknown[]) => (target.show as (...shown: unknown[]) => void)(...args)),
        hide: () => target.hide(),
        dispose: () => target.dispose()
    };
    return { channel, close: () => { open = false; } };
}

/** What `endClient` needs of a client: the library's own, with VSXcode's switch for its popups. */
type EndableClient = LanguageClient & { ending?: boolean };

/**
 * Ends a client in whatever state the library holds it, by `deadline`, and then its channel. A restart under way is
 * waited for until it settles (the library's `stop()` throws while Starting, and a kill then fails its `initialize`);
 * what came up is stopped, anything else killed. From the start, the library's errors go to the log without a popup.
 * `starting` is the library's `State.Starting`: the library is loaded only where a client runs.
 */
async function endClient(client: EndableClient, starting: number, output: vscode.LogOutputChannel, guard: GuardedChannel, deadline: number, log: (message: string) => void): Promise<void> {
    client.ending = true;
    try {
        if (client.state === starting) {
            await new Promise<void>((resolve) => {
                const done = (): void => {
                    clearTimeout(timer);
                    listener.dispose();
                    resolve();
                };
                const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
                const listener = client.onDidChangeState((event) => {
                    if (event.newState !== starting) {
                        done();
                    }
                });
            });
        }
        // Taken now: the library drops its own handle in the stop.
        const serverProcess = client.serverProcess;
        if (client.isRunning()) {
            await client.stop(Math.max(1, deadline - Date.now())).then(undefined, (error) => log(`[language] stopping SourceKit-LSP: ${messageOf(error)}`));
        } else {
            // Still starting at the deadline, or ended by the library: whatever process it left is killed.
            serverProcess?.kill();
        }
        // A stop that timed out mid-index leaves the process alive; the caller may delete its index next.
        await exited(serverProcess);
    } finally {
        guard.close();
        output.dispose();
    }
}

/** One form for comparing paths the file system holds case-insensitively and in either Unicode form. */
function pathKey(file: string): string {
    return file.normalize('NFC').toLowerCase();
}

/**
 * Starts SourceKit-LSP on the workspace folder, found through `XDG_DATA_HOME` by an in-process build server serving the
 * selection's build graph. Rejects when any part fails, after taking down what had started; nothing restarts it then.
 * The start never runs momc: Core Data classes that are missing or out of date follow with a refresh it asks for.
 */
export async function startLanguageSupport(options: LanguageSupportOptions): Promise<LanguageSupport> {
    const { workspaceFolder, toolchain, log } = options;
    const root = workspaceFolder.uri.fsPath;
    const indexRoot = indexPathForWorkspace(root);

    // The graph says the same things at every refresh: each is logged once.
    const noted = new Set<string>();
    const note = (message: string): void => {
        if (!noted.has(message)) {
            noted.add(message);
            log(message);
        }
    };

    // Xcode's own arguments, read from the output of the editor's builds and kept in the editor's build folder.
    const derivedData = editorDerivedDataPath(root);
    const moduleCachePath = path.join(indexRoot, 'ModuleCache');
    const hostArchitecture = os.arch() === 'x64' ? 'x86_64' : 'arm64';

    // The manifests of the workspace's packages: a target each, not buildable, with the arguments SwiftPM checks one with.
    const manifestTool = manifestToolchain(options.developerDir, hostArchitecture);
    /** The walk's skipped folders, for the events it would not reach either. */
    const skipsFolder = (name: string): boolean => RECONCILE_SKIP_DIRS.has(name) || OPAQUE_DIR_EXTENSIONS.has(path.extname(name).toLowerCase());
    const walkManifests = async (): Promise<string[]> => packageFolders(root, await walkTargetDirectory(root, isPackageManifest));
    /** Begun here, beside the start's other reads; the first model waits for it, so it holds the manifests from the start. */
    const manifestsWalked = walkManifests().catch((): string[] => []);
    /** The package folders, relative to the workspace folder. */
    let manifestFolders: string[] = [];
    /** Each package folder's first manifest line when the model was last computed: a save that keeps it changes nothing. */
    let servedLines = new Map<string, string | undefined>();
    /** The names of the manifests' targets in the model: a request naming only these needs no build. */
    let manifestNames = new Set<string>();
    let manifestsLogged = '';
    /** The manifests' targets for a model whose other targets are given: after the rule for shared files, which never weighs them. */
    const manifestTargetsFor = (others: readonly BuildServerTarget[]): BuildServerTarget[] => {
        const taken = new Set(others.map((target) => target.name));
        // A manifest a project target holds stays that target's: the manifests never change which target keeps a file.
        const held = new Map(others.flatMap((target) => target.sources.map((source): [string, string] => [pathKey(source), target.name])));
        const lines = new Map<string, string | undefined>();
        const made: BuildServerTarget[] = [];
        const described: string[] = [];
        for (const folder of manifestFolders) {
            const line = manifestFirstLine(path.join(root, folder, MANIFEST_NAME));
            lines.set(folder, line);
            if (line === undefined) {
                // Gone since the walk: the next walk leaves its folder out.
                continue;
            }
            const tools = readToolsVersion(line);
            const target = tools ? manifestTarget(root, folder, line, manifestTool, moduleCachePath) : undefined;
            if (!tools || !target) {
                note(`[manifests] ${manifestTargetName(folder)} gets no target: its first line is no tools version SwiftPM reads`);
                continue;
            }
            if (taken.has(target.name)) {
                note(`[manifests] ${target.name} gets no target: a target of the project has that name`);
                continue;
            }
            const holder = held.get(pathKey(target.sources[0]));
            if (holder !== undefined) {
                note(`[manifests] ${target.name} gets no target: ${holder} holds it among its sources`);
                continue;
            }
            made.push(target);
            described.push(`${target.name} (tools ${tools.major}.${tools.minor}.${tools.patch})`);
        }
        servedLines = lines;
        manifestNames = new Set(made.map((target) => target.name));
        const summary = described.join(', ');
        if (summary !== manifestsLogged) {
            manifestsLogged = summary;
            log(`[manifests] serves ${made.length} package manifest(s)${made.length > 0 ? `: ${summary}` : ''}`);
        }
        return made;
    };
    const recorded = createArgumentsStore(indexRoot, workspaceKey(root), log);
    /** Counts the builds whose lines changed a record: what was read from the disk for a record holds until then. */
    let recordings = 0;
    let packagesHeld: { key: string; targets: ModelTarget[] } | undefined;
    /** What VSXcode translates from the project file, as of the last computation: the model before Xcode's arguments. */
    let translated: BuildGraphTarget[] = [];
    /** The graph without VSXcode's own Core Data classes, which Xcode's build does not read: what the build's output follows. */
    let translation = '';
    /** How many of the model's targets have Xcode's arguments, as of the last computation. */
    let fromXcode = 0;
    /** The workspace project's name as Xcode's lines give it. */
    const projectNameOf = (projectFilePath: string): string => path.basename(path.dirname(projectFilePath), '.xcodeproj');

    /** The targets modules are made for, as they are served, each with the products folder it is built for. */
    let standInTargets: StandInTarget[] = [];

    /**
     * The scheme built for the file in front where it is not the selected one, with the target it builds (for a package's
     * scheme, the file it was taken for, also in `file`, and its package) and the selected destination and configuration
     * it was taken under.
     */
    let front: { scheme: string; destination: DestinationType; target: string; under: DestinationType; underConfiguration: string; file?: string; folder?: string } | undefined;
    /** The file in front and since when; a look is taken when it has been there for the dwell. */
    let inFront: { file: string; since: number } | undefined;
    let dwellTimer: ReturnType<typeof setTimeout> | undefined;
    /** As of the last model: each served file's target, the graph's targets with their dependencies and products folders. */
    let keeperOf = new Map<string, string>();
    let graphDependencies = new Map<string, readonly string[]>();
    let graphFolders = new Map<string, string | undefined>();
    /** The graph's targets a build has compiled, as of the last model (`applyRecord`'s `built`). */
    let builtTargets = new Set<string>();
    /** Whether some file is held by several targets: an answer of the selected scheme's listing can then move a keeper. */
    let sharedFiles = false;
    /** The test targets with every file they hold, as of the last model: the Testing view places a shared file under each. */
    let heldTestTargets: TestTargetSources[] = [];
    /** The stored selection, none where reading it throws (a bundle with both definition files or neither); the start's own reads keep the throw. */
    const selectionIfAny = (): LanguageSelection | undefined => {
        try {
            return options.selection();
        } catch {
            return undefined;
        }
    };
    /** Whether the server process running now has sent its first `workspace/tests/refresh`, and who waits for it. */
    let testsListed = false;
    let testsListedWaiters: Array<() => void> = [];
    const testsRefreshed = (): void => {
        testsListed = true;
        const waiting = testsListedWaiters;
        testsListedWaiters = [];
        waiting.forEach((resolve) => resolve());
        options.testsChanged?.();
    };
    /** The selection the last model was computed for: another scheme forgets what was listed. */
    let listedFor: string | undefined;
    /** The prepare requests of SourceKit-LSP, counted here: with another scheme in front some are answered without the coordinator. */
    let requestCount = 0;
    /** The commands the coordinator was handed, with what they are for. */
    const handedOut = new Map<string, { scheme: string; destination: DestinationType; configuration: string; target?: string; file?: string }>();
    /** The project's local packages listed as folders, as of the last model: a file of one that nothing serves may get one of its schemes. */
    let localPackages: string[] = [];
    /** The package targets served from the Mac's folder under another destination, as of the last model: their files are unserved for it. */
    let hostServed = new Set<string>();
    /** The destination and configuration the last model was computed for: another forgets what was dropped for a package's files. */
    let destinationFor: string | undefined;
    /** What the last completed build of a package's scheme said, by its command line. */
    const verdicts = new Map<string, PackageBuildVerdict>();
    /** A look after the changes the watcher reports while a package's scheme is in front: no request comes for a file no target lists. */
    let packageLookTimer: ReturnType<typeof setTimeout> | undefined;
    let packageLookSince: number | undefined;
    let schemeFiles: Map<string, Set<string>> | undefined;
    const userName = (): string => {
        try {
            return os.userInfo().username;
        } catch {
            return process.env.USER ?? '';
        }
    };
    const schemes = createFrontScheme({
        list: async (scheme, action, signal) => {
            const command = options.editorBuild();
            // As a build waits for Xcode to be set up; asked again at the next look.
            if (!command || !(await isXcodeFirstLaunchComplete()) || signal.aborted) {
                return { exitCode: null, output: '', stopped: true };
            }
            const chunks: Buffer[] = [];
            const result = await runBackgroundBuild(command.listingFor(scheme, action), root, signal, (bytes) => chunks.push(bytes),
                { ...process.env, DEVELOPER_DIR: options.developerDir });
            return { exitCode: result.exitCode, output: Buffer.concat(chunks).toString('utf8'), stopped: result.stopped };
        },
        mayList: () => {
            const selection = selectionIfAny();
            return !stopped && selection !== undefined && !preparing.building && !options.userActivity.active
                && fs.existsSync(editorBuildStampPath(root, selection.schemeName, selection.destination, selection.configuration));
        },
        schemeFiles: () => {
            const selection = selectionIfAny();
            schemeFiles ??= selection ? readSchemeFiles(path.dirname(selection.projectFilePath), userName()) : new Map();
            return schemeFiles;
        },
        dependencies: () => graphDependencies,
        learnt: (scheme) => {
            const selection = selectionIfAny();
            if (selection && scheme === selection.schemeName && sharedFiles) {
                // The selected scheme's targets come first among a file's holders: a keeper can move.
                void refreshFor('[scheme]');
            }
            lookAtFront();
        },
        // A change made a listing's answer stale: the next listing starts at the look its end brings.
        abandoned: () => lookAtFront(),
        log
    });
    const packageSchemes = createPackageSchemes({ user: userName, key: pathKey, log });
    /** Everything the schemes list is asked anew; the old answers decide meanwhile. A package's are read anew. */
    const schemesChanged = (): void => {
        schemes.askAnew();
        schemeFiles = undefined;
        packageSchemes.forget();
    };
    /** A file of a package is unserved for the destination: no target lists it, or one taken from the Mac's folder under another destination. */
    const unservedFor = (file: string): boolean => {
        const keeper = keeperOf.get(pathKey(file));
        return keeper === undefined || hostServed.has(keeper);
    };
    /** The editor's command line for a scheme and destination, as a build would get it. */
    const commandLineOf = (scheme: string, destination: DestinationType): string | undefined =>
        options.editorBuild({ schemeName: scheme, destination })?.commandLineFor('build-for-testing', false);
    const destinationOf = (productsFolder: string | undefined, selected: DestinationType, configuration: string): DestinationType =>
        productsFolder === productDirForDestination('mac', configuration) ? 'mac'
            : productsFolder === productDirForDestination('device', configuration) ? 'device'
                : productsFolder === productDirForDestination('simulator', configuration) ? 'simulator' : selected;
    /**
     * Looks at the file in front: a source of a target the selected scheme does not build, once it has been in front
     * for the dwell, gets a scheme that builds it; one of the selected scheme's targets gets the selected scheme back
     * at once; a file of a local package that nothing serves for the destination gets one of the package's own schemes;
     * anything else changes nothing. A scheme other than the selected one is the front only for the destination it was
     * taken under, and only while the selected scheme has been built for it. The coordinator is settled when the command
     * changes, and while a package's scheme is out of date for the unserved file it was taken for.
     */
    let lookAtFront = (): void => undefined;
    const look = (): void => {
        if (stopped) {
            return;
        }
        const selection = selectionIfAny();
        const stamped = selection !== undefined && fs.existsSync(editorBuildStampPath(root, selection.schemeName, selection.destination, selection.configuration));
        if (front && (!selection || !stamped || front.under !== selection.destination || front.underConfiguration !== selection.configuration)) {
            // Before anything else, whatever file is in front: the selected scheme is built for the destination first.
            log(`[schemes] ${front.scheme} is no longer built for the file in front: ${selection && front.under !== selection.destination
                ? 'another destination is selected' : selection && front.underConfiguration !== selection.configuration
                    ? 'another configuration is selected' : 'the selected scheme is not built for the destination yet'}`);
            front = undefined;
            preparing.settle();
        }
        const document = vscode.window.activeTextEditor?.document;
        const file = document?.uri.scheme === 'file' ? document.uri.fsPath : undefined;
        const target = file === undefined ? undefined : keeperOf.get(pathKey(file));
        // A file of a local package that nothing serves for the destination: one of the package's own schemes may.
        const inPackage = selection && file !== undefined && unservedFor(file) ? packageOfFile(file, localPackages, root, pathKey) : undefined;
        if (front?.file !== undefined && file !== undefined && pathKey(front.file) === pathKey(file) && !inPackage) {
            packageSchemes.served(front.scheme, front.file, path.relative(root, front.file));
        }
        if (!selection || file === undefined || (!inPackage && (target === undefined || !graphDependencies.has(target)))) {
            // Nothing of the project in front: the command stays what it was, and the dwell starts again.
            inFront = undefined;
            if (dwellTimer) {
                clearTimeout(dwellTimer);
                dwellTimer = undefined;
            }
            return;
        }
        if (inFront?.file !== file) {
            inFront = { file, since: Date.now() };
            if (dwellTimer) {
                clearTimeout(dwellTimer);
            }
            dwellTimer = setTimeout(() => {
                dwellTimer = undefined;
                lookAtFront();
            }, DWELL_MS + 50);
        }
        let next: typeof front;
        let display: string;
        if (inPackage) {
            display = path.relative(root, file);
            if (!stamped || !hasDwelt(inFront.since, Date.now())) {
                return;
            }
            const scheme = packageSchemes.decide(inPackage, file, display);
            if (scheme !== undefined) {
                const commandLine = commandLineOf(scheme, selection.destination);
                const verdict = commandLine === undefined ? undefined : verdicts.get(commandLine);
                if (commandLine !== undefined && preparing.currentFor(commandLine) && (verdict === 'built' || verdict === 'refused')) {
                    // Its last build is the judge, once that build's lines are filed and served; then the look comes again.
                    const judged = filed;
                    void judged.then(() => {
                        if (!stopped && preparing.currentFor(commandLine) && unservedFor(file)) {
                            packageSchemes.dropped(scheme, file, display);
                        }
                        lookAtFront();
                    });
                    return;
                }
                next = { scheme, destination: selection.destination, target: file, under: selection.destination, underConfiguration: selection.configuration, file, folder: inPackage.folder };
            } else {
                next = undefined;
            }
        } else {
            display = target ?? '';
            if (!stamped || target === undefined) {
                next = undefined;
            } else {
                // The selected scheme's own targets get it back at once; what it builds is asked whenever a source is in front.
                schemes.want(selection.schemeName);
                const inSelected = schemes.selectedTargets(selection.schemeName);
                if (!inSelected || inSelected.has(target)) {
                    next = undefined;
                } else {
                    // A file passed by asks nothing and builds nothing: the timer looks again once the dwell has passed.
                    if (!hasDwelt(inFront.since, Date.now())) {
                        return;
                    }
                    const decision = schemes.decide(target, selection.schemeName);
                    if (decision.kind === 'pending') {
                        // A listing it needs is under way: the command stays what it was until the answer has come.
                        return;
                    }
                    next = decision.kind === 'selected' ? undefined
                        : {
                            scheme: decision.scheme, destination: destinationOf(graphFolders.get(target), selection.destination, selection.configuration),
                            target, under: selection.destination, underConfiguration: selection.configuration
                        };
                }
            }
        }
        const same = next?.scheme === front?.scheme && next?.destination === front?.destination && next?.target === front?.target && next?.file === front?.file;
        if (!same) {
            front = next;
            log(next
                ? next.file !== undefined
                    ? `[schemes] ${display} of the package ${path.basename(next.folder ?? '')} is in front, which nothing serves for the destination: the editor builds ${next.scheme} for it`
                    : `[schemes] ${display} is in front, which ${selection.schemeName} does not build: the editor builds ${next.scheme} for it`
                : `[schemes] ${display} is in front: the editor builds the selected scheme, ${selection.schemeName}`);
            preparing.settle();
        } else if (next?.file !== undefined) {
            // A package's scheme for the unserved file in front: nothing asks for its build, so each look brings it where it is out of date.
            const commandLine = commandLineOf(next.scheme, next.destination);
            if (commandLine !== undefined && !preparing.currentFor(commandLine)) {
                preparing.settle();
            }
        }
    };
    /** Resolves once the last build's lines are filed and, where they changed the record, served. */
    let filed: Promise<void> = Promise.resolve();
    const standIns = createStandIns({
        modulesRoot: path.join(derivedData, 'VSXcode', 'Modules'),
        productsRoot: editorProductsRoot(root),
        // Never beside a build: the coordinator's next build says anew what is delivered.
        mayMake: () => preparing.current && !options.userActivity.active,
        served: () => filed,
        swiftc: path.join(path.dirname(toolchain.sourcekitLSP), 'swiftc'),
        cwd: root,
        environment: () => ({ ...process.env, DEVELOPER_DIR: options.developerDir }),
        log
    });

    /**
     * The server's model for the stored selection: the graph, with the Core Data classes `coreDataClasses` gives, and
     * with Xcode's arguments in place of the translated ones where a build recorded them and they still hold.
     */
    const computeModel = async (generate: boolean): Promise<{ model: BuildServerModel; destination: DestinationType; pending: boolean }> => {
        const selection = options.selection();
        if (!selection) {
            throw new Error('no project, scheme and destination are selected');
        }
        const contents = await fsp.readFile(selection.projectFilePath, 'utf8');
        const graphWith = (generatedSources?: ReadonlyMap<string, readonly string[]>): BuildGraphTarget[] => {
            const graph = buildGraph({
                contents,
                projectDir: root,
                projectName: projectNameOf(selection.projectFilePath),
                configurationName: selection.configuration,
                // What the editor's build is given on its command line, where VSXcode's translation reads it.
                commandLineSettings: editorTranslatedSettings(selection.configuration),
                destination: selection.destination,
                developerDir: options.developerDir,
                productsRoot: editorProductsRoot(root),
                moduleCachePath,
                toolchainSwiftVersion: toolchain.swiftVersion,
                hostArchitecture,
                generatedSources,
                logger: note
            });
            if (typeof graph === 'string') {
                throw new Error(`the project file can't be read (${graph})`);
            }
            return graph;
        };
        let graph = graphWith();
        const withoutClasses = JSON.stringify(graph);
        const classes = await coreDataClasses(root, graph, generate, log);
        if (classes.generated.size > 0) {
            graph = graphWith(classes.generated);
        }
        translated = graph;
        translation = withoutClasses;
        localPackages =findLocalPackageFolders(contents, root).map((found) => found.folder);
        const record: ArgumentsRecord = recorded.record(derivedData) ?? emptyRecord();
        const applying = {
            projectName: projectNameOf(selection.projectFilePath),
            productsRoot: editorProductsRoot(root),
            destinationFolder: productDirForDestination(selection.destination, selection.configuration),
            hostFolder: productDirForDestination('mac', selection.configuration),
            hostArchitecture,
            moduleCachePath,
            workspaceFolder: root
        };
        // Which of a record's package files exist is looked at when the record or the destination changes, not at every refresh.
        const key = [derivedData, applying.destinationFolder, recordings].join('\n');
        if (packagesHeld?.key !== key) {
            packagesHeld = { key, targets: packageTargets(record, applying) };
        }
        hostServed = new Set(packagesHeld.targets.filter((target) => target.productsFolder !== applying.destinationFolder).map((target) => target.name));
        const applied = applyRecord(graph, record, packagesHeld.targets, applying);
        fromXcode = applied.fromXcode;
        const folders = new Map(graph.map((target) => [target.name, productsFolderOf(target, applying.productsRoot)]));
        const served = withStandIns(applied.targets, {
            packageNames: new Set(packagesHeld.targets.map((target) => target.name)),
            folderOf: (name) => folders.get(name),
            destinationFolder: applying.destinationFolder,
            fromXcode: applied.recorded,
            folderFor: (productsFolder) => standIns.folderFor(productsFolder)
        });
        standInTargets = served.standIns;
        const selectionKey = `${selection.projectFilePath}\n${selection.schemeName}`;
        if (listedFor !== selectionKey) {
            // Another scheme is selected: what was listed is forgotten, and the file in front is looked at anew.
            if (listedFor !== undefined) {
                schemes.forget();
                schemeFiles = undefined;
                packageSchemes.forget();
                front = undefined;
                // What other schemes' builds left is forgotten too: the new scheme's next build decides.
                standIns.keepSchemes(new Set([selection.schemeName]));
            }
            listedFor = selectionKey;
        }
        const servedFor = `${selection.destination}\n${selection.configuration}`;
        if (destinationFor !== servedFor) {
            if (destinationFor !== undefined) {
                // What a package's candidates did for another destination or configuration says nothing of this one; the
                // front goes at the next look.
                packageSchemes.forget();
            }
            destinationFor = servedFor;
        }
        builtTargets = applied.built;
        graphDependencies = new Map(graph.map((target) => [target.name, target.dependencies]));
        graphFolders = folders;
        sharedFiles = holdsSharedSource(served.targets);
        heldTestTargets = served.targets.filter((target) => target.isTest)
            .map((target) => ({ name: target.name, moduleName: target.moduleName, sources: target.sources }));
        // After withStandIns, whose targets need every source; a package target is in the model only from a build's lines.
        const targets = oneHolderPerSource(served.targets, {
            compiled: new Set([...applied.built, ...packagesHeld.targets.map((target) => target.name)]),
            selected: selection.targetName,
            inScheme: schemes.selectedTargets(selection.schemeName)
        });
        const all: BuildServerTarget[] = [...targets, ...manifestTargetsFor(targets)];
        keeperOf = new Map(all.flatMap((target) => target.sources.map((source): [string, string] => [pathKey(source), target.name])));
        return { model: { projectDir: root, targets: all }, destination: selection.destination, pending: classes.pending };
    };

    manifestFolders = await manifestsWalked;
    const first = await computeModel(false);
    standIns.started(standInTargets);
    const servedFromXcode = fromXcode;
    await writeWorkspaceMarker(indexRoot, root);
    // The Core Data tree is in use from here on too, also when no model changed and momc, which writes its marker, never runs.
    const classesTree = derivedSourcesPathForWorkspace(root);
    if (fs.existsSync(classesTree)) {
        await writeWorkspaceMarker(classesTree, root).catch(() => undefined);
    }
    let model = first.model;
    let stopped = false;

    /** The editor's build for the stored selection, or for the scheme the file in front needs. */
    const backgroundBuild = (): BackgroundBuild | undefined => {
        const selection = options.selection();
        if (!selection) {
            return undefined;
        }
        // The scheme for the file in front, where that is not the selected one; its destination follows that target's.
        const other = front;
        const scheme = other?.scheme ?? selection.schemeName;
        const destination = other?.destination ?? selection.destination;
        const command = options.editorBuild(other ? { schemeName: scheme, destination } : undefined);
        if (!command) {
            return undefined;
        }
        const commandLine = command.commandLineFor('build-for-testing', false);
        const configuration = selection.configuration;
        handedOut.set(commandLine, { scheme, destination, configuration, target: other?.target, file: other?.file });
        return {
            commandLine,
            commandLineFor: (action, skipPackageUpdates) => command.commandLineFor(action, skipPackageUpdates),
            scheme,
            stamp: editorBuildStampPath(root, scheme, destination, configuration),
            registeredApps: destination === 'mac' ? registeredAppsRecordPath(derivedData) : undefined,
            describe: other ? `for the scheme ${scheme}, which builds the file in front` : undefined
        };
    };
    // Set once the client runs: the notice needs the build server and the client, and both need the coordinator first.
    let lookAgain: () => void = () => undefined;
    // Until then a refresh that is asked for is owed: the listener is there before SourceKit-LSP starts, so a build of
    // the user's can end, and its lines be filed, while it starts.
    let owedRefresh: string | undefined;
    let refreshFor: (reason: string) => Promise<void> = (reason) => {
        owedRefresh = reason;
        return Promise.resolve();
    };
    // Set with the look-again messages: what a look left unmade, and no look has made since, is asked for again.
    let prepareAgain: (line: string) => void = () => undefined;
    /**
     * Reads one build's output for the Swift driver's lines. When the build has ended they are filed with what VSXcode
     * translated for each target when the build began, and a record they changed is served with the next refresh.
     */
    const buildOutput = (command: BackgroundBuild): BuildOutput => {
        // Each try of the build is read on its own: the lines filed and the errors said are its last try's.
        let reader = createDriverReader();
        const fingerprints = new Map(translated.map((target) => [target.name, translationFingerprint(target)]));
        const selection = options.selection();
        const targetsAtStart = standInTargets;
        // What the build is for: the selected scheme, or the one for the file in front, with its own destination.
        const forBuild = handedOut.get(command.commandLine);
        const buildFolder = productDirForDestination(forBuild?.destination ?? selection?.destination ?? 'simulator',
            forBuild?.configuration ?? selection?.configuration);
        // A module of VSXcode's is never made beside a build: one being made is stopped. The selection's number tells
        // at the end whether another scheme was selected meanwhile.
        const epoch = standIns.buildStarting();
        // A package's scheme: judged at the end by what its last try said.
        const forPackage = forBuild?.file !== undefined;
        return {
            write: (bytes) => {
                reader.write(bytes);
            },
            nextTry: () => {
                reader = createDriverReader();
            },
            ended: (outcome: BuildOutcome) => {
                if (forPackage && !outcome.stopped) {
                    // Before the look queued below: it judges the scheme by this.
                    verdicts.set(command.commandLine, packageBuildVerdict(outcome));
                }
                if (!stopped && selection && reader.blocks.length > 0) {
                    // Kept: a look at what the build left waits for its lines to be filed and served.
                    filed = recorded.file(reader.blocks, fingerprints, projectNameOf(selection.projectFilePath)).then((changed) => {
                        if (changed && !stopped) {
                            recordings += 1;
                            return refreshFor('[xcode-arguments]');
                        }
                        return undefined;
                    }).then(undefined, () => undefined);
                }
                if (!stopped && selection && !outcome.stopped) {
                    // In this step: what it removes is gone before open files are asked to look again.
                    const tried = triedTargets(reader.blocks, projectNameOf(selection.projectFilePath), targetsAtStart, buildFolder);
                    // A package's scheme that failed before any compiler ran says nothing of the project's modules.
                    if (!(forPackage && !outcome.compiled && outcome.exitCode !== 0)) {
                        standIns.buildEnded({ compiled: outcome.compiled, exitCode: outcome.exitCode, tried, scheme: command.scheme, epoch }, targetsAtStart);
                    }
                    // A build that started before another scheme was selected says nothing of the schemes listed since.
                    if (outcome.exitCode === 0 && epoch === standIns.epoch) {
                        schemes.buildSucceeded();
                        // A project's scheme for a target outside the selected one; a package's is judged by the look.
                        const target = forPackage ? undefined : forBuild?.target;
                        if (target !== undefined) {
                            // Judged once its lines are filed: a scheme that built well and left none for the target does not build it.
                            void filed.then(() => {
                                if (!stopped && !builtTargets.has(target)) {
                                    schemes.dropped(command.scheme, target);
                                    lookAtFront();
                                }
                            });
                        }
                    }
                }
                if (!stopped && !outcome.stopped) {
                    // After the coordinator has taken the end in: a listing may start now, and a stamp may be new.
                    queueMicrotask(() => lookAtFront());
                }
                return { errors: reader.errors, driverLines: reader.blocks.length };
            }
        };
    };
    const preparing = createPrepare({
        build: backgroundBuild,
        cwd: root,
        // The editor's builds have a folder of their own, so a debug session or a running app holds nothing back.
        busy: () => options.userActivity.active,
        firstLaunchComplete: isXcodeFirstLaunchComplete,
        selectionChecked: options.selectionChecked,
        // Under the Xcode this window's language server came from, whatever is selected by now.
        environment: () => ({ ...process.env, DEVELOPER_DIR: options.developerDir }),
        lookAgain: () => lookAgain(),
        output: buildOutput,
        // A build's process never starts beside a listing, which works in the same folder: it waits for its end.
        run: async (commandLine, cwd, signal, onOutput, environment) => {
            await schemes.idle();
            if (signal.aborted) {
                return { exitCode: null, stopped: true };
            }
            return runBackgroundBuild(commandLine, cwd, signal, onOutput, environment);
        },
        log
    });

    const server: BuildServer = await startBuildServer(first.model, {
        version: options.extensionVersion,
        indexStorePath: path.join(indexRoot, 'index-store'),
        indexDatabasePath: path.join(indexRoot, 'index-db'),
        prepare: async (names) => {
            requestCount += 1;
            // A manifest needs no build: a request naming only manifests is answered at once and starts nothing.
            if (names.length > 0 && names.every((name) => manifestNames.has(name))) {
                return;
            }
            // With another scheme in front, only a request for its target is that scheme's: the others are the
            // selected scheme's, whose stamp answers them, or targets nobody looks at.
            const other = front;
            // With a package's scheme in front, also a request about the target of a file of that package in the editor's front.
            const active = vscode.window.activeTextEditor?.document;
            const activeFile = other?.folder !== undefined && active?.uri.scheme === 'file' ? active.uri.fsPath : undefined;
            const activeTarget = activeFile !== undefined && other?.folder !== undefined && pathKey(activeFile).startsWith(pathKey(`${other.folder}${path.sep}`))
                ? keeperOf.get(pathKey(activeFile)) : undefined;
            if (!other || names.includes(other.target) || (activeTarget !== undefined && names.includes(activeTarget))) {
                await preparing.prepare();
            }
            if (!stopped) {
                await standIns.prepare(names, () => standInTargets);
            }
        },
        logger: log
    });

    let client: EndableClient | undefined;
    // The library's crash handling holds only while this is set: from the first start that succeeded until the stop.
    let serving = false;
    // VSXcode's own channel for this start and the library's restarts in it, written through a guard; the library never disposes it.
    let output: vscode.LogOutputChannel | undefined;
    let guard: GuardedChannel | undefined;
    // The library's `State.Starting`, once the library is loaded.
    let starting: number | undefined;
    // The library gave up on the server: nothing serves until the support is started again.
    let gone = false;
    const markGone = (): void => {
        if (gone) {
            return;
        }
        gone = true;
        // Called from a microtask: nothing it calls may throw out of it.
        try {
            log('[language] SourceKit-LSP has stopped and will not be started again by the library: language support returns when VSXcode starts it again');
        } catch {
            // A log that is closed.
        }
        testsListedWaiters.slice().forEach((waiter) => waiter());
        try {
            options.serverGone?.();
        } catch {
            // The owner's to handle.
        }
    };
    // Before SourceKit-LSP starts and can ask to prepare: from here a build of the user's finds a background build to stop.
    const stopListening = options.userActivity.listen({
        starting: () => Promise.all([preparing.userStarting(), standIns.yield(), schemes.yield()]).then(() => undefined),
        ended: () => {
            preparing.userEnded();
            lookAtFront();
            if (standIns.userEnded()) {
                prepareAgain("[language] a module Xcode's build did not deliver is still to be made: SourceKit-LSP is asked to prepare again");
            }
        }
    });
    try {
        // Loaded here, so a window in package mode never loads the library.
        const library = require('vscode-languageclient/node') as typeof import('vscode-languageclient/node');
        starting = library.State.Starting;

        // The base constructor calls this override, so it may use nothing of the subclass's own instance.
        const leftOut: string[] = [];
        class Client extends library.LanguageClient {
            /** Set once VSXcode ends the client: what fails from then on is its own doing, logged without a popup. */
            declare ending: boolean | undefined;

            override error(message: string, data?: unknown, showNotification?: boolean | 'force'): void {
                super.error(message, data, this.ending ? false : showNotification);
            }

            override registerFeature(feature: StaticFeature | DynamicFeature<unknown>): void {
                const method = (feature as Partial<DynamicFeature<unknown>>).registrationType?.method;
                if (method !== undefined && FORMATTING_METHODS.has(method)) {
                    leftOut.push(method);
                    return;
                }
                super.registerFeature(feature);
            }
        }

        // The command form, so the library owns the process: a failed launch rejects, a server alive 2 s after shutdown is ended.
        const serverOptions: ServerOptions = {
            command: toolchain.sourcekitLSP,
            args: [],
            options: { cwd: root, env: { ...process.env, XDG_DATA_HOME: server.dataHome } }
        };

        // Restarts only while `serving`: else a failed start gets the library's retries behind a workspace back on the package.
        let libraryHandler: ErrorHandler | undefined;
        const errorHandler: ErrorHandler = {
            error: (error, message, count) => libraryHandler?.error(error, message, count) ?? { action: library.ErrorAction.Continue },
            closed: () => (serving && libraryHandler ? libraryHandler.closed() : { action: library.CloseAction.DoNotRestart, handled: true })
        };

        // A relative pattern on the folder: no file outside it is served, and the folder's name needs no escaping.
        const inFolder = { baseUri: workspaceFolder.uri.toString(), pattern: '**' };
        const languages = ['swift', 'objective-c', 'objective-cpp'];
        if (vscode.extensions.getExtension('ms-vscode.cpptools')?.isActive !== true) {
            languages.push('c', 'cpp');
        }
        // Package checkouts lie in the editor's build folder; their files are package targets once a build compiled them.
        const inCheckouts = { baseUri: vscode.Uri.file(derivedData).toString(), pattern: 'SourcePackages/checkouts/**' };
        const documentSelector = [
            { scheme: REFERENCE_DOCUMENT_SCHEME, language: 'swift' },
            ...languages.map((language) => ({ scheme: 'file', language, pattern: inFolder })),
            { scheme: 'file', language: 'swift', pattern: inCheckouts }
        ];
        // Later registrations name a bare language; without narrowing to this client's entries they'd follow every Swift file the window opens.
        const keptToFolder = (selector: DocumentSelector): DocumentSelector => {
            const named = new Set(selector.map((filter) => (typeof filter === 'string' ? filter : filter.language)));
            return documentSelector.filter((own) => named.has(undefined) || named.has(own.language));
        };
        const ownOutput = vscode.window.createOutputChannel('VSXcode SourceKit-LSP', { log: true });
        const ownGuard = guardedChannel(ownOutput);
        output = ownOutput;
        guard = ownGuard;
        const clientOptions: LanguageClientOptions = {
            documentSelector,
            middleware: {
                handleRegisterCapability: async (params, next) => {
                    await next({
                        registrations: params.registrations.map((registration) => {
                            const registerOptions = registration.registerOptions as { documentSelector?: DocumentSelector | null } | undefined;
                            return registerOptions?.documentSelector
                                ? { ...registration, registerOptions: { ...registerOptions, documentSelector: keptToFolder(registerOptions.documentSelector) } }
                                : registration;
                        })
                    }, library.CancellationToken.None);
                }
            },
            // This folder alone is the server's workspace, whatever else the window holds.
            workspaceFolder,
            revealOutputChannelOn: library.RevealOutputChannelOn.Never,
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            // A second attempt would do nothing the first didn't.
            initializationFailedHandler: () => false,
            errorHandler,
            uriConverters,
            outputChannel: ownGuard.channel
        };

        const started = new Client('vsxcode.sourcekit-lsp', 'VSXcode SourceKit-LSP', serverOptions, clientOptions);
        client = started;
        libraryHandler = started.createDefaultErrorHandler();
        started.registerFeature(new ReferenceDocuments(started));
        started.registerFeature(new PeekDocuments(started));
        started.registerFeature(new TestsRefresh(started, testsRefreshed));
        const served = started.protocol2CodeConverter.asDocumentSelector(documentSelector);
        const activeDocument = new ActiveDocument(started, (document) => vscode.languages.match(served, document) > 0, log);
        started.registerFeature(activeDocument);
        await started.start();
        serving = true;
        log(`[language] sourcekit-lsp (process ${started.serverProcess?.pid ?? 'unknown'}) serves ${workspaceFolder.name} from VSXcode's build server: ${first.model.targets.filter((target) => !target.notBuildable).length} target(s)${servedFromXcode > 0 ? `, ${servedFromXcode} with Xcode's arguments` : ''} for ${first.destination}, Swift ${toolchain.swiftVersion}; formatting left to VSXcode: ${leftOut.join(', ') || 'nothing to leave out'}`);
        started.onDidChangeState((event) => {
            if (serving && event.newState === library.State.Running) {
                log(`[language] sourcekit-lsp is running again (process ${started.serverProcess?.pid ?? 'unknown'})`);
            }
            if (event.newState !== library.State.Running) {
                // A server the library starts again lists the tests anew, and answers nothing until it has.
                testsListed = false;
            }
            if (event.newState === library.State.Stopped || event.newState === library.State.StartFailed) {
                // A restart passes through Stopped and reads Starting a microtask later; a client the library gave up
                // on stays. VSXcode's own stop unsets `serving` first.
                queueMicrotask(() => {
                    if (serving && (started.state === library.State.Stopped || started.state === library.State.StartFailed)) {
                        markGone();
                    }
                });
            }
        });

        // Makes SourceKit-LSP prepare again: a notice with unchanged answers marks every target's preparation out of
        // date but reopens no document; the active document named again makes the server prepare its target, and the
        // open files of that target are reopened once the coordinator has answered.
        const lookAgainTimers = new Set<ReturnType<typeof setTimeout>>();
        const askToPrepare = (line: string): void => {
            if (stopped) {
                return;
            }
            const seen = requestCount;
            log(line);
            server.changed();
            activeDocument.resend();
            // The notice and the document's name travel on different connections, so the name can arrive first and
            // prepare nothing: it is sent again unless a prepare request has come.
            for (const delay of LOOK_AGAIN_MS) {
                const timer = setTimeout(() => {
                    lookAgainTimers.delete(timer);
                    if (!stopped && requestCount === seen) {
                        activeDocument.resend();
                    }
                }, delay);
                lookAgainTimers.add(timer);
            }
        };
        // After a build no request waited for.
        lookAgain = (): void => askToPrepare('[language] open files asked to look at the build output again');
        prepareAgain = askToPrepare;

        // SourceKit-LSP watches Swift files alone, so no prepare request follows a catalog change: ask for one, which brings the owed build.
        let catalogTimer: ReturnType<typeof setTimeout> | undefined;
        let catalogSince: number | undefined;
        const catalogChanged = (): void => {
            const now = Date.now();
            catalogSince ??= now;
            if (catalogTimer) {
                clearTimeout(catalogTimer);
            }
            catalogTimer = setTimeout(() => {
                catalogTimer = undefined;
                catalogSince = undefined;
                askToPrepare('[language] a catalog changed that Xcode generates sources from: SourceKit-LSP is asked to prepare again');
            }, Math.max(0, Math.min(DISK_QUIET_MS, catalogSince + DISK_CAP_MS - now)));
        };

        let refreshing: Promise<void> | undefined;
        // The reason of the request that waits for the refresh under way; later ones replace it.
        let queued: string | undefined;
        let builtFrom = translation;
        const refreshOnce = async (reason: string): Promise<void> => {
            try {
                const next = await computeModel(true);
                if (stopped) {
                    return;
                }
                model = next.model;
                const differed = server.update(model);
                // A build of another translation has other output. A model that differs only through the arguments a
                // build recorded is that build's own doing, and no change; a changed selection the coordinator sees itself.
                if (translation !== builtFrom) {
                    preparing.changed();
                }
                builtFrom = translation;
                log(`[language] ${reason}: build graph refreshed, ${model.targets.filter((target) => !target.notBuildable).length} target(s)${fromXcode > 0 ? `, ${fromXcode} with Xcode's arguments` : ''}, ${differed ? 'changed' : 'unchanged'}`);
                lookAtFront();
            } catch (error) {
                log(`[language] ${reason}: the build graph was not refreshed: ${messageOf(error)}`);
            }
        };
        const refresh = (reason: string): Promise<void> => {
            if (stopped) {
                return Promise.resolve();
            }
            if (reason === '[file-watcher]' || reason === '[project-sync]') {
                // The project file changed: what the schemes list is asked anew.
                schemesChanged();
            }
            if (refreshing) {
                queued = reason;
                return refreshing;
            }
            refreshing = (async () => {
                try {
                    for (let current = reason; ;) {
                        await refreshOnce(current);
                        if (queued === undefined || stopped) {
                            break;
                        }
                        current = queued;
                        queued = undefined;
                    }
                } finally {
                    // In the same step as the last look at `queued`, so no request falls between the two.
                    refreshing = undefined;
                }
            })();
            return refreshing;
        };

        let diskTimer: ReturnType<typeof setTimeout> | undefined;
        let diskSince: number | undefined;
        // A package folder that may have come or gone brings a walk, a saved manifest a read of its first line; either
        // brings a refresh only where what the model holds differs.
        let manifestTimer: ReturnType<typeof setTimeout> | undefined;
        let manifestSince: number | undefined;
        let walkDue = false;
        /** Counts the walks begun: one that ends after a later one began leaves the list to that later one. */
        let walksBegun = 0;
        const manifestsMayHaveChanged = (event: 'folders' | 'manifest'): void => {
            walkDue ||= event === 'folders';
            const now = Date.now();
            manifestSince ??= now;
            if (manifestTimer) {
                clearTimeout(manifestTimer);
            }
            manifestTimer = setTimeout(() => {
                manifestTimer = undefined;
                manifestSince = undefined;
                const walk = walkDue;
                walkDue = false;
                const walkNumber = walk ? (walksBegun += 1) : walksBegun;
                void (async () => {
                    const found = walk ? await walkManifests() : manifestFolders;
                    if (stopped || walkNumber !== walksBegun) {
                        return;
                    }
                    const differs = found.join('\n') !== manifestFolders.join('\n')
                        || found.some((folder) => manifestFirstLine(path.join(root, folder, MANIFEST_NAME)) !== servedLines.get(folder));
                    manifestFolders = found;
                    if (differs) {
                        void refresh('[manifests]');
                    }
                })().catch((error) => log(`[manifests] ${messageOf(error)}`));
            }, Math.max(0, Math.min(DISK_QUIET_MS, manifestSince + DISK_CAP_MS - now)));
        };
        const diskChanged = (changed: string, kind: 'created' | 'changed' | 'deleted'): void => {
            if (stopped) {
                return;
            }
            const packageEvent = packageEventOf(path.relative(root, changed), kind, () => {
                try {
                    return fs.statSync(changed).isDirectory();
                } catch {
                    return false;
                }
            }, skipsFolder);
            if (packageEvent) {
                manifestsMayHaveChanged(packageEvent);
            }
            if (changesSchemes(changed)) {
                // Before the filter below: a user's own schemes lie under xcuserdata.
                schemesChanged();
                queueMicrotask(() => lookAtFront());
            }
            const parts = path.relative(root, changed).split(path.sep);
            const name = parts[parts.length - 1];
            if (isManifestName(name)) {
                // A package's manifest: what its schemes did for a file may be otherwise now.
                packageSchemes.forget();
                queueMicrotask(() => lookAtFront());
            }
            // A scheme file counts wherever it lies, a user's own under xcuserdata too: an edited scheme is built again.
            if (name.endsWith('.xcscheme') || (!parts.some((part) => NOT_BUILD_INPUT_FOLDERS.has(part)) && !NOT_BUILD_INPUT_FILES.has(name))) {
                // Reported by the watcher, so possibly a build's own write, and late.
                preparing.changed(true);
                if (front?.file !== undefined) {
                    // No request comes for the unserved file a package's scheme is in front for: a look follows the changes.
                    const now = Date.now();
                    packageLookSince ??= now;
                    if (packageLookTimer) {
                        clearTimeout(packageLookTimer);
                    }
                    packageLookTimer = setTimeout(() => {
                        packageLookTimer = undefined;
                        packageLookSince = undefined;
                        lookAtFront();
                    }, Math.max(0, Math.min(DISK_QUIET_MS, packageLookSince + DISK_CAP_MS - now)));
                }
                if (feedsGeneratedSources(parts)) {
                    catalogChanged();
                }
            }
            // A changed file changes no target's files: it only makes the build output older.
            if (kind === 'changed') {
                return;
            }
            // Only a synchronized folder's files follow the disk; every other file is in the graph through the project file.
            const key = pathKey(changed);
            const counts = model.targets.some((target) => target.synchronizedFolders.some((folder) => {
                const prefix = pathKey(folder);
                return key === prefix || key.startsWith(prefix + path.sep);
            }));
            if (!counts) {
                return;
            }
            // A Swift file or a folder counts, and so does a path that is gone: a deleted folder can't be told from a deleted file.
            let isFolder: boolean | undefined;
            try {
                isFolder = fs.statSync(changed).isDirectory();
            } catch {
                isFolder = undefined;
            }
            if (isFolder === false && !changed.endsWith('.swift')) {
                return;
            }
            const now = Date.now();
            diskSince ??= now;
            if (diskTimer) {
                clearTimeout(diskTimer);
            }
            diskTimer = setTimeout(() => {
                diskTimer = undefined;
                diskSince = undefined;
                void refresh('[files]');
            }, Math.max(0, Math.min(DISK_QUIET_MS, diskSince + DISK_CAP_MS - now)));
        };

        refreshFor = (reason: string): Promise<void> => refresh(reason);
        if (owedRefresh !== undefined) {
            void refresh(owedRefresh);
        }
        lookAtFront = look;
        const frontWatch = vscode.window.onDidChangeActiveTextEditor(() => lookAtFront());
        lookAtFront();
        // Classes the start left out are generated now and reach the server with one notice.
        if (first.pending) {
            void refresh('[models]');
        }

        const serializeDiagnosticUri = createUriSerializer();
        const languageIdForUri = (uri: string): string => {
            const lower = uri.toLowerCase();
            if (lower.endsWith('.mm')) { return 'objective-cpp'; }
            if (lower.endsWith('.m')) { return 'objective-c'; }
            if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp')) { return 'cpp'; }
            if (lower.endsWith('.c') || lower.endsWith('.h')) { return 'c'; }
            return 'swift';
        };

        return {
            refresh,
            diskChanged,
            status(): LanguageSupportStatus {
                return {
                    serving: Boolean(serving && !stopped && !gone && started.isRunning()),
                    targetCount: model.targets.filter((target) => !target.notBuildable).length,
                    swiftVersion: toolchain.swiftVersion,
                    moduleCachePath,
                    productsRoot: editorProductsRoot(root)
                };
            },
            async diagnostics(filePaths: readonly string[], signal?: AbortSignal): Promise<DiagnosticsResult | undefined> {
                if (!serving || stopped || gone || !started.isRunning()) {
                    return undefined;
                }
                return runLspDiagnostics(
                    root,
                    filePaths,
                    {
                        isServing: () => Boolean(serving && !stopped && !gone && started.isRunning()),
                        openDocuments: (): readonly LspOpenDocumentInfo[] =>
                            vscode.workspace.textDocuments
                                .filter((doc) => doc.uri.scheme === 'file')
                                .map((doc) => ({
                                    fsPath: doc.uri.fsPath,
                                    uri: started.code2ProtocolConverter.asUri(doc.uri),
                                    isDirty: doc.isDirty
                                })),
                        filePathToUri: (fsPath: string): string =>
                            started.code2ProtocolConverter.asUri(vscode.Uri.file(fsPath)),
                        keeperOf: () => keeperOf,
                        graphDependencies: () => graphDependencies,
                        didOpen: async (uri: string, text: string): Promise<void> => {
                            await started.sendNotification('textDocument/didOpen', {
                                textDocument: {
                                    uri,
                                    languageId: languageIdForUri(uri),
                                    version: 1,
                                    text
                                }
                            });
                        },
                        didClose: async (uri: string): Promise<void> => {
                            await started.sendNotification('textDocument/didClose', {
                                textDocument: { uri }
                            });
                        },
                        pullDiagnostics: async (uri: string, pullSignal?: AbortSignal): Promise<LspDocumentDiagnosticReport> => {
                            const cts = new vscode.CancellationTokenSource();
                            const onAbort = (): void => { cts.cancel(); };
                            if (pullSignal?.aborted) {
                                cts.cancel();
                            } else {
                                pullSignal?.addEventListener('abort', onAbort, { once: true });
                            }
                            try {
                                return await started.sendRequest<LspDocumentDiagnosticReport>(
                                    'textDocument/diagnostic',
                                    { textDocument: { uri } },
                                    cts.token
                                );
                            } finally {
                                pullSignal?.removeEventListener('abort', onAbort);
                                cts.dispose();
                            }
                        }
                    },
                    serializeDiagnosticUri,
                    signal
                );
            },
            async workspaceTests(): Promise<LanguageTests | 'stopped' | undefined> {
                if (stopped) {
                    return 'stopped';
                }
                if (!serving || gone) {
                    return undefined;
                }
                const offered = (started.initializeResult?.capabilities.experimental as Record<string, unknown> | undefined)?.['workspace/tests'];
                if (!offered) {
                    return undefined;
                }
                if (!testsListed) {
                    // Until its first refresh the server answers with no tests at all.
                    await new Promise<void>((resolve) => {
                        const done = (): void => {
                            clearTimeout(timer);
                            testsListedWaiters = testsListedWaiters.filter((waiter) => waiter !== done);
                            resolve();
                        };
                        const timer = setTimeout(done, TESTS_READY_CAP_MS);
                        testsListedWaiters.push(done);
                    });
                    if (stopped) {
                        return 'stopped';
                    }
                    // Released because the library gave up: nothing serves.
                    if (gone) {
                        return undefined;
                    }
                }
                // Taken before the request: the answer is placed by the files the targets held when it was asked.
                const targets = heldTestTargets;
                try {
                    const items = await started.sendRequest<SourceKitTestItem[] | null>('workspace/tests', {});
                    return { items: items ?? [], targets };
                } catch (error) {
                    if (stopped || !started.isRunning()) {
                        return 'stopped';
                    }
                    log(`[tests] SourceKit-LSP's workspace/tests failed: ${messageOf(error)}`);
                    return undefined;
                }
            },
            async stop(): Promise<void> {
                serving = false;
                stopped = true;
                // A request for the tests waiting for the server's first refresh answers `'stopped'` now.
                testsListedWaiters.slice().forEach((waiter) => waiter());
                if (diskTimer) {
                    clearTimeout(diskTimer);
                }
                if (manifestTimer) {
                    clearTimeout(manifestTimer);
                }
                if (catalogTimer) {
                    clearTimeout(catalogTimer);
                }
                for (const timer of lookAgainTimers) {
                    clearTimeout(timer);
                }
                if (dwellTimer) {
                    clearTimeout(dwellTimer);
                }
                if (packageLookTimer) {
                    clearTimeout(packageLookTimer);
                }
                frontWatch.dispose();
                // A listing under way is stopped too: it works in the build folder the caller may delete.
                const listed = schemes.stop();
                // First of all: a background build is stopped, and from here none starts. The caller may delete the
                // build folder once this has resolved, which is after the build's process is gone. The listener stays
                // until then, so a build of the user's that starts meanwhile still waits for that process.
                // From here nothing is filed or written, and a write under way is awaited: the caller may delete its DerivedData.
                const written = recorded.stop();
                const emits = standIns.stop();
                const built = preparing.dispose().finally(stopListening);
                // A refresh under way finishes first, momc included: nothing then writes while the caller deletes.
                // Each part is settled whatever it comes to, so a part that fails can't skip the server's end below.
                const [refreshed] = await Promise.allSettled([refreshing]);
                // Together, so the build server's folder goes at once.
                const parts = await Promise.allSettled([
                    endClient(started, library.State.Starting, ownOutput, ownGuard, Date.now() + STOP_TIMEOUT_MS, log),
                    server.dispose(),
                    built,
                    written,
                    emits,
                    listed
                ]);
                const failed = [refreshed, ...parts].find((part): part is PromiseRejectedResult => part.status === 'rejected');
                if (failed) {
                    throw failed.reason;
                }
            }
        };
    } catch (error) {
        stopped = true;
        // Unset, so the connection that closes with the process restarts nothing.
        serving = false;
        // The client ends as a stop ends it, whatever state the failure left it in; without one, its channel goes.
        const ended = client && output && guard && starting !== undefined
            ? endClient(client, starting, output, guard, Date.now() + STOP_TIMEOUT_MS, log)
            : Promise.resolve().then(() => { guard?.close(); output?.dispose(); });
        // The listener goes last: a build of the user's that starts meanwhile still waits for a build being stopped.
        // Settled whatever each part comes to, so the error thrown is the start's own.
        await Promise.allSettled([ended, server.dispose(), preparing.dispose().finally(stopListening), recorded.stop(), standIns.stop(), schemes.stop()]);
        throw error;
    }
}
