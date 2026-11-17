import { execFile as execFileCallback } from 'child_process';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import type {
    ClientCapabilities, DocumentSelector, DynamicFeature, ErrorHandler, FeatureState, LanguageClient, LanguageClientOptions,
    ServerCapabilities, ServerOptions, StaticFeature
} from 'vscode-languageclient/node';

import type { DestinationType } from '../types/interfaces';
import { buildGraph } from '../buildServer/buildGraph';
import type { BuildGraphTarget } from '../buildServer/buildGraph';
import { createPrepare } from '../buildServer/prepare';
import type { BackgroundBuild, BuildOutput } from '../buildServer/prepare';
import { applyRecord, createArgumentsStore, createDriverReader, emptyRecord, packageTargets, translationFingerprint } from '../buildServer/xcodeArguments';
import type { ArgumentsRecord, ModelTarget } from '../buildServer/xcodeArguments';
import { startBuildServer } from '../buildServer/server';
import type { BuildServer, BuildServerModel } from '../buildServer/server';
import {
    currentCoreDataSources, derivedSourcesPathForWorkspace, generateCoreDataClasses, pruneStaleDerivedSources, workspaceKey, writeWorkspaceMarker
} from '../utils/coreDataCodegen';
import type { CoreDataTarget } from '../utils/coreDataCodegen';
import { derivedDataBasePath, derivedDataPathForScheme, indexPathForWorkspace, productDirForDestination, productsRootForScheme } from '../utils/destination';
import type { UserActivity } from '../utils/userActivity';
import { compareVersions, detectSwiftToolsVersion, isXcodeFirstLaunchComplete } from '../utils/version';

const execFile = promisify(execFileCallback);

/** The first toolchain whose SourceKit-LSP was measured with VSXcode's build server. */
const MINIMUM_SWIFT_VERSION = '6.4';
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
/** What a build's output for the editor doesn't depend on: changes there don't make it older. */
const NOT_BUILD_INPUT_FOLDERS: ReadonlySet<string> = new Set(['.git', 'xcuserdata']);
const NOT_BUILD_INPUT_FILES: ReadonlySet<string> = new Set(['.DS_Store']);

export interface LanguageToolchain {
    sourcekitLSP: string;
    swiftVersion: string;
}

/** What the build graph is computed for. */
export interface LanguageSelection {
    /** The selected project's definition file. */
    projectFilePath: string;
    destination: DestinationType;
    /** The selected scheme, whose DerivedData the targets' imports are searched in. */
    schemeName: string;
    /** The selected target: a test target makes the Build button, and so the background build, build for testing. */
    targetName: string;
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
    /** What the user has under way in the scheme's build folder; the support listens to it while it runs. */
    userActivity: UserActivity;
    /**
     * The build to run in the background for the stored selection, given whether the selected target is a test
     * target: the Build button's own command line and its action. Nothing when none is to run.
     */
    backgroundBuild: (testTarget: boolean) => { commandLine: string; action: 'build' | 'build-for-testing' } | undefined;
    /**
     * Whether that build may start now for the stored selection, and why not: My Mac and a device set conditions. Asked
     * when a build would start; it may ask a device, which takes a moment or seconds.
     */
    backgroundBuildAllowed?: () => Promise<{ allowed: boolean; why?: string }>;
    log: (message: string) => void;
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
     * folder; resolves once the build's and the server's processes are gone, within the time a closing window gives.
     */
    stop(): Promise<void>;
}

/** The selected toolchain when it has Swift 6.4 or later and a sourcekit-lsp; otherwise logs why and gives undefined. */
export async function inMemoryToolchain(log: (message: string) => void): Promise<LanguageToolchain | undefined> {
    const swiftVersion = await detectSwiftToolsVersion();
    if (!swiftVersion || compareVersions(swiftVersion, MINIMUM_SWIFT_VERSION) < 0) {
        log(`[language] in-memory mode needs Swift ${MINIMUM_SWIFT_VERSION} or later; the selected toolchain has ${swiftVersion ? `Swift ${swiftVersion}` : 'no readable Swift version'}`);
        return undefined;
    }
    try {
        const { stdout } = await execFile('xcrun', ['--find', 'sourcekit-lsp'], { encoding: 'utf8' });
        return { sourcekitLSP: stdout.trim(), swiftVersion };
    } catch (error) {
        log(`[language] in-memory mode needs sourcekit-lsp: ${(error as { message?: string }).message || String(error)}`);
        return undefined;
    }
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

    // Xcode's own arguments, read from the output of the builds that run through VSXcode and kept per DerivedData.
    const moduleCachePath = path.join(indexRoot, 'ModuleCache');
    const hostArchitecture = os.arch() === 'x64' ? 'x86_64' : 'arm64';
    const recorded = createArgumentsStore(derivedDataBasePath(), workspaceKey(root), log);
    /** Counts the builds whose lines changed a record: what was read from the disk for a record holds until then. */
    let recordings = 0;
    let packagesHeld: { key: string; targets: ModelTarget[] } | undefined;
    /** What VSXcode translates from the project file, as of the last computation: the model before Xcode's arguments. */
    let translated: BuildGraphTarget[] = [];
    let translation = '';
    /** How many of the model's targets have Xcode's arguments, as of the last computation. */
    let fromXcode = 0;
    /** The workspace project's name as Xcode's lines give it. */
    const projectNameOf = (projectFilePath: string): string => path.basename(path.dirname(projectFilePath), '.xcodeproj');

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
                configurationName: 'Debug',
                destination: selection.destination,
                developerDir: options.developerDir,
                productsRoot: productsRootForScheme(selection.schemeName),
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
        const classes = await coreDataClasses(root, graph, generate, log);
        if (classes.generated.size > 0) {
            graph = graphWith(classes.generated);
        }
        translated = graph;
        translation = JSON.stringify(graph);
        const derivedData = derivedDataPathForScheme(selection.schemeName);
        const record: ArgumentsRecord = recorded.record(derivedData) ?? emptyRecord();
        const applying = {
            projectName: projectNameOf(selection.projectFilePath),
            productsRoot: productsRootForScheme(selection.schemeName),
            destinationFolder: productDirForDestination(selection.destination),
            hostArchitecture,
            moduleCachePath,
            workspaceFolder: root
        };
        // Which of a record's files exist is looked at when the record or the destination changes, not at every refresh.
        const key = [derivedData, applying.destinationFolder, recordings].join('\n');
        if (packagesHeld?.key !== key) {
            packagesHeld = { key, targets: packageTargets(record, applying) };
        }
        const applied = applyRecord(graph, record, packagesHeld.targets, applying);
        fromXcode = applied.fromXcode;
        return { model: { projectDir: root, targets: applied.targets }, destination: selection.destination, pending: classes.pending };
    };

    const first = await computeModel(false);
    const servedFromXcode = fromXcode;
    await writeWorkspaceMarker(indexRoot, root);
    let model = first.model;
    let stopped = false;

    /** The Build button's build for the stored selection, where it has one to run in the background. */
    const backgroundBuild = (): BackgroundBuild | undefined => {
        const selection = options.selection();
        if (!selection) {
            return undefined;
        }
        const testTarget = model.targets.find((target) => target.name === selection.targetName)?.isTest === true;
        const command = options.backgroundBuild(testTarget);
        return command && {
            ...command,
            productsFolder: path.join(productsRootForScheme(selection.schemeName), productDirForDestination(selection.destination))
        };
    };
    // Set once the client runs: the notice needs the build server and the client, and both need the coordinator first.
    let lookAgain: () => void = () => undefined;
    // Until then a refresh that is asked for is owed: the listener is there before SourceKit-LSP starts, so a build of
    // the user's can end, and its lines be filed, while it starts.
    let owedRefresh: string | undefined;
    let refreshFor: (reason: string) => void = (reason) => { owedRefresh = reason; };
    /**
     * Reads one build's output for the Swift driver's lines. When the build has ended they are filed with what VSXcode
     * translated for each target when the build began, and a record they changed is served with the next refresh.
     */
    const buildOutput = (): BuildOutput => {
        const reader = createDriverReader();
        const fingerprints = new Map(translated.map((target) => [target.name, translationFingerprint(target)]));
        const selection = options.selection();
        return {
            write: (bytes) => reader.write(bytes),
            ended: () => {
                if (!stopped && selection && reader.blocks.length > 0) {
                    void recorded.file(reader.blocks, fingerprints, projectNameOf(selection.projectFilePath)).then((changed) => {
                        if (changed && !stopped) {
                            recordings += 1;
                            refreshFor('[xcode-arguments]');
                        }
                    });
                }
                return { errors: reader.errors, driverLines: reader.blocks.length };
            }
        };
    };
    // What the conditions last answered, so that the log says each change once and not each question.
    let lastAllowed: string | undefined;
    const backgroundBuildAllowed = async (): Promise<boolean> => {
        const answer = options.backgroundBuildAllowed ? await options.backgroundBuildAllowed() : { allowed: true };
        const said = answer.allowed ? '' : answer.why ?? 'nothing is built in the background now';
        if (said !== lastAllowed) {
            if (said !== '') {
                log(`[language] ${said}`);
            } else if (lastAllowed !== undefined) {
                log('[language] building in the background is possible again');
            }
            lastAllowed = said;
        }
        return answer.allowed;
    };
    const preparing = createPrepare({
        build: backgroundBuild,
        allowed: backgroundBuildAllowed,
        cwd: root,
        // A debug session reads the object files and binaries a build rewrites.
        busy: () => options.userActivity.active || vscode.debug.activeDebugSession !== undefined,
        firstLaunchComplete: isXcodeFirstLaunchComplete,
        lookAgain: () => lookAgain(),
        output: buildOutput,
        log
    });

    const server: BuildServer = await startBuildServer(first.model, {
        version: options.extensionVersion,
        indexStorePath: path.join(indexRoot, 'index-store'),
        indexDatabasePath: path.join(indexRoot, 'index-db'),
        prepare: () => preparing.prepare(),
        logger: log
    });

    let client: LanguageClient | undefined;
    // The library's crash handling holds only while this is set: from the first start that succeeded until the stop.
    let serving = false;
    // Before SourceKit-LSP starts and can ask to prepare: from here a build of the user's finds a background build to stop.
    const stopListening = options.userActivity.listen({
        starting: () => {
            const started = preparing.userStarting();
            // A failing reader never keeps the build from starting, nor its end from being taken in.
            let output: BuildOutput | undefined;
            try {
                output = buildOutput();
            } catch {
                output = undefined;
            }
            const reader = output;
            return { ready: started.ready, token: { count: started.token, output: reader }, output: reader && ((bytes) => reader.write(bytes)) };
        },
        ended: (kind, token, ranToItsEnd) => {
            // Missing for an activity that began before this support listened.
            const held = token as { count: number; output?: BuildOutput } | undefined;
            try {
                held?.output?.ended();
            } catch {
                // As above.
            }
            preparing.userEnded(kind, held?.count, ranToItsEnd);
        }
    });
    // Also fires when the session changes to none: the end of a debug session, whatever else VS Code reports about it.
    const debugSessions = vscode.debug.onDidChangeActiveDebugSession(() => preparing.settle());
    try {
        // Loaded here, so a window in package mode never loads the library.
        const library = require('vscode-languageclient/node') as typeof import('vscode-languageclient/node');

        // The base constructor calls this override, so it may use nothing of the subclass's own instance.
        const leftOut: string[] = [];
        class Client extends library.LanguageClient {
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
        // Package checkouts lie in each scheme's DerivedData; their files are package targets once a build compiled them.
        const inCheckouts = { baseUri: vscode.Uri.file(derivedDataBasePath()).toString(), pattern: '*/SourcePackages/checkouts/**' };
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
            uriConverters
        };

        const started = new Client('vsxcode.sourcekit-lsp', 'VSXcode SourceKit-LSP', serverOptions, clientOptions);
        client = started;
        libraryHandler = started.createDefaultErrorHandler();
        started.registerFeature(new ReferenceDocuments(started));
        started.registerFeature(new PeekDocuments(started));
        const served = started.protocol2CodeConverter.asDocumentSelector(documentSelector);
        const activeDocument = new ActiveDocument(started, (document) => vscode.languages.match(served, document) > 0, log);
        started.registerFeature(activeDocument);
        await started.start();
        serving = true;
        log(`[language] sourcekit-lsp (process ${started.serverProcess?.pid ?? 'unknown'}) serves ${workspaceFolder.name} from VSXcode's build server: ${first.model.targets.length} target(s)${servedFromXcode > 0 ? `, ${servedFromXcode} with Xcode's arguments` : ''} for ${first.destination}, Swift ${toolchain.swiftVersion}; formatting left to VSXcode: ${leftOut.join(', ') || 'nothing to leave out'}`);
        started.onDidChangeState((event) => {
            if (serving && event.newState === library.State.Running) {
                log(`[language] sourcekit-lsp is running again (process ${started.serverProcess?.pid ?? 'unknown'})`);
            }
        });

        // After a build no request waited for: a notice with unchanged answers marks every target's preparation out of
        // date but reopens no document; the active document named again makes the server prepare its target, and the
        // open files of that target are reopened once the coordinator has answered.
        const lookAgainTimers = new Set<ReturnType<typeof setTimeout>>();
        lookAgain = (): void => {
            if (stopped) {
                return;
            }
            const seen = preparing.requests;
            log('[language] open files asked to look at the build output again');
            server.changed();
            activeDocument.resend();
            // The notice and the document's name travel on different connections, so the name can arrive first and
            // prepare nothing: it is sent again unless a prepare request has come.
            for (const delay of LOOK_AGAIN_MS) {
                const timer = setTimeout(() => {
                    lookAgainTimers.delete(timer);
                    if (!stopped && preparing.requests === seen) {
                        activeDocument.resend();
                    }
                }, delay);
                lookAgainTimers.add(timer);
            }
        };

        let refreshing: Promise<void> | undefined;
        // The reason of the request that waits for the refresh under way; later ones replace it.
        let queued: string | undefined;
        let builtBy = backgroundBuild()?.commandLine;
        let builtFrom = translation;
        const refreshOnce = async (reason: string): Promise<void> => {
            try {
                const next = await computeModel(true);
                if (stopped) {
                    return;
                }
                model = next.model;
                const differed = server.update(model);
                // A build of another translation, or by another command (a changed selection), has other output. A model
                // that differs only through the arguments a build recorded is that build's own doing, and no change.
                const command = backgroundBuild()?.commandLine;
                if (translation !== builtFrom || command !== builtBy) {
                    preparing.changed();
                }
                builtBy = command;
                builtFrom = translation;
                log(`[language] ${reason}: build graph refreshed, ${model.targets.length} target(s)${fromXcode > 0 ? `, ${fromXcode} with Xcode's arguments` : ''}, ${differed ? 'changed' : 'unchanged'}`);
            } catch (error) {
                log(`[language] ${reason}: the build graph was not refreshed: ${messageOf(error)}`);
            }
        };
        const refresh = (reason: string): Promise<void> => {
            if (stopped) {
                return Promise.resolve();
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
        const diskChanged = (changed: string, kind: 'created' | 'changed' | 'deleted'): void => {
            if (stopped) {
                return;
            }
            const parts = path.relative(root, changed).split(path.sep);
            if (!parts.some((part) => NOT_BUILD_INPUT_FOLDERS.has(part)) && !NOT_BUILD_INPUT_FILES.has(parts[parts.length - 1])) {
                // Reported by the watcher, so possibly a build's own write, and late.
                preparing.changed(true);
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

        refreshFor = (reason: string): void => { void refresh(reason); };
        if (owedRefresh !== undefined) {
            void refresh(owedRefresh);
        }
        // Classes the start left out are generated now and reach the server with one notice.
        if (first.pending) {
            void refresh('[models]');
        }

        return {
            refresh,
            diskChanged,
            async stop(): Promise<void> {
                serving = false;
                stopped = true;
                if (diskTimer) {
                    clearTimeout(diskTimer);
                }
                for (const timer of lookAgainTimers) {
                    clearTimeout(timer);
                }
                // First of all: a background build is stopped, and from here none starts. The caller may delete the
                // build folder once this has resolved, which is after the build's process is gone. The listener stays
                // until then, so a build of the user's that starts meanwhile still waits for that process.
                debugSessions.dispose();
                // From here nothing is filed or written, and a write under way is awaited: the caller may delete its DerivedData.
                const written = recorded.stop();
                const built = preparing.dispose().then(stopListening);
                // A refresh under way finishes first, momc included: nothing then writes while the caller deletes.
                await refreshing;
                // Taken now: the library drops its own handle in the stop.
                const serverProcess = started.serverProcess;
                // Together, so the build server's folder goes at once.
                await Promise.all([
                    started.isRunning()
                        ? started.stop(STOP_TIMEOUT_MS).then(undefined, (error) => log(`[language] stopping SourceKit-LSP: ${messageOf(error)}`))
                        : undefined,
                    server.dispose(),
                    built,
                    written
                ]);
                // A stop that timed out mid-index leaves the process alive; the caller may delete its index next.
                await exited(serverProcess);
            }
        };
    } catch (error) {
        stopped = true;
        debugSessions.dispose();
        // `serving` is unset, so the connection that closes with the process restarts nothing.
        client?.serverProcess?.kill();
        // The listener goes last: a build of the user's that starts meanwhile still waits for a build being stopped.
        await Promise.all([server.dispose(), preparing.dispose().then(stopListening), recorded.stop()]);
        throw error;
    }
}
