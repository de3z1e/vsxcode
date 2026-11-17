import { execFile as execFileCallback } from 'child_process';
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
import { startBuildServer } from '../buildServer/server';
import type { BuildServer } from '../buildServer/server';
import { writeWorkspaceMarker } from '../utils/coreDataCodegen';
import { indexPathForWorkspace, productsRootForScheme } from '../utils/destination';
import { compareVersions, detectSwiftToolsVersion } from '../utils/version';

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

export interface LanguageToolchain {
    sourcekitLSP: string;
    swiftVersion: string;
}

export interface LanguageSupportOptions {
    workspaceFolder: vscode.WorkspaceFolder;
    /** The selected project's definition file. */
    projectFilePath: string;
    destination: DestinationType;
    /** The selected scheme, whose DerivedData the targets' imports are searched in. */
    schemeName: string;
    /** The selected Xcode's developer folder. */
    developerDir: string;
    toolchain: LanguageToolchain;
    /** The extension's version, reported to SourceKit-LSP by the build server. */
    extensionVersion: string;
    log: (message: string) => void;
}

export interface LanguageSupport {
    /** Stops SourceKit-LSP and removes the build server's folder, within the time a closing window gives. */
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

/**
 * Starts SourceKit-LSP on the workspace folder, found through `XDG_DATA_HOME` by an in-process build server serving the
 * selection's build graph. Rejects when any part fails, after taking down what had started; nothing restarts it then.
 */
export async function startLanguageSupport(options: LanguageSupportOptions): Promise<LanguageSupport> {
    const { workspaceFolder, toolchain, log } = options;
    const root = workspaceFolder.uri.fsPath;
    const indexRoot = indexPathForWorkspace(root);

    const graph = buildGraph({
        contents: await fsp.readFile(options.projectFilePath, 'utf8'),
        projectDir: root,
        configurationName: 'Debug',
        destination: options.destination,
        developerDir: options.developerDir,
        productsRoot: productsRootForScheme(options.schemeName),
        moduleCachePath: path.join(indexRoot, 'ModuleCache'),
        toolchainSwiftVersion: toolchain.swiftVersion,
        hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64',
        logger: log
    });
    if (typeof graph === 'string') {
        throw new Error(`the project file can't be read (${graph})`);
    }
    await writeWorkspaceMarker(indexRoot, root);

    const server: BuildServer = await startBuildServer({ projectDir: root, targets: graph }, {
        version: options.extensionVersion,
        indexStorePath: path.join(indexRoot, 'index-store'),
        indexDatabasePath: path.join(indexRoot, 'index-db'),
        logger: log
    });

    let client: LanguageClient | undefined;
    // The library's crash handling holds only while this is set: from the first start that succeeded until the stop.
    let running = false;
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

        // Restarts only while `running`: else a failed start gets the library's retries behind a workspace back on the package.
        let libraryHandler: ErrorHandler | undefined;
        const errorHandler: ErrorHandler = {
            error: (error, message, count) => libraryHandler?.error(error, message, count) ?? { action: library.ErrorAction.Continue },
            closed: () => (running && libraryHandler ? libraryHandler.closed() : { action: library.CloseAction.DoNotRestart, handled: true })
        };

        // A relative pattern on the folder: no file outside it is served, and the folder's name needs no escaping.
        const inFolder = { baseUri: workspaceFolder.uri.toString(), pattern: '**' };
        const languages = ['swift', 'objective-c', 'objective-cpp'];
        if (vscode.extensions.getExtension('ms-vscode.cpptools')?.isActive !== true) {
            languages.push('c', 'cpp');
        }
        const documentSelector = [
            { scheme: REFERENCE_DOCUMENT_SCHEME, language: 'swift' },
            ...languages.map((language) => ({ scheme: 'file', language, pattern: inFolder }))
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
        started.registerFeature(new ActiveDocument(started, (document) => vscode.languages.match(served, document) > 0, log));
        await started.start();
        running = true;
        log(`[language] sourcekit-lsp (process ${started.serverProcess?.pid ?? 'unknown'}) serves ${workspaceFolder.name} from VSXcode's build server: ${graph.length} target(s) for ${options.destination}, Swift ${toolchain.swiftVersion}; formatting left to VSXcode: ${leftOut.join(', ') || 'nothing to leave out'}`);
        started.onDidChangeState((event) => {
            if (running && event.newState === library.State.Running) {
                log(`[language] sourcekit-lsp is running again (process ${started.serverProcess?.pid ?? 'unknown'})`);
            }
        });

        return {
            async stop(): Promise<void> {
                running = false;
                // Together, so the folder goes at once; a stop timing out mid-index leaves the server to the host's exit.
                await Promise.all([
                    started.isRunning()
                        ? started.stop(STOP_TIMEOUT_MS).then(undefined, (error) => log(`[language] stopping SourceKit-LSP: ${messageOf(error)}`))
                        : undefined,
                    server.dispose()
                ]);
            }
        };
    } catch (error) {
        // `running` is unset, so the connection that closes with the process restarts nothing.
        client?.serverProcess?.kill();
        await server.dispose();
        throw error;
    }
}
