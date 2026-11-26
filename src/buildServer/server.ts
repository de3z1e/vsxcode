// No vscode import: scripts/build-server-check.js runs this in plain Node.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { createMessageConnection, SocketMessageReader, SocketMessageWriter } from 'vscode-jsonrpc/node';
import type { MessageConnection } from 'vscode-jsonrpc/node';

import type { BuildGraphTarget } from './buildGraph';

/** A target the server names: one of the build graph, a package's, read from Xcode's build output, or a package's manifest. */
export type BuildServerTarget = BuildGraphTarget & {
    /** A dependency's target, with files outside the project: SourceKit-LSP keeps those out of the project's tests and file lists. */
    dependency?: boolean;
    /** Tagged `not-buildable`: SourceKit-LSP then neither prepares nor indexes it in the background (measured), yet answers in its files once opened. */
    notBuildable?: boolean;
};

/** What the server answers from: the targets, and the project folder they and their arguments belong to. */
export interface BuildServerModel {
    projectDir: string;
    targets: readonly BuildServerTarget[];
}

export interface BuildServerOptions {
    /** The version reported to SourceKit-LSP: the extension's. */
    version: string;
    /** Where SourceKit-LSP keeps its index for the workspace; it writes there and nowhere in the workspace. */
    indexStorePath: string;
    indexDatabasePath: string;
    /** Builds what the named targets import, before SourceKit-LSP type-checks them. Without one, preparing answers at once. */
    prepare?: (targetNames: string[]) => Promise<void>;
    logger?: (message: string) => void;
}

export interface BuildServer {
    /** The folder to give SourceKit-LSP as `XDG_DATA_HOME`: its `bsp/vsxcode.json` names the socket. */
    readonly dataHome: string;
    /** Replaces the model. When it differs from the current one, every connected SourceKit-LSP is told to ask again. Returns whether it differed. */
    update(model: BuildServerModel): boolean;
    /**
     * Tells every connected SourceKit-LSP to ask again although the model is the same: what the targets were built
     * from changed. It then takes every target's preparation for out of date.
     */
    changed(): void;
    /** Ends the connections, stops listening and removes the folder. */
    dispose(): Promise<void>;
}

const BSP_VERSION = '2.2.0';
/** The languages declared to SourceKit-LSP; a target's own language is Swift. */
const LANGUAGE_IDS = ['swift', 'c', 'cpp', 'objective-c', 'objective-cpp'];
/** A source that is a file, in the protocol's SourceItemKind. */
const SOURCE_KIND_FILE = 1;

function targetUri(name: string): string {
    return `vsxcode://target/${encodeURIComponent(name)}`;
}

/** A server's folder in the temp folder: the process that made it, then mkdtemp's six characters. */
const FOLDER_PREFIX = 'vsxcode-bsp-';
const FOLDER_NAME = /^vsxcode-bsp-(\d+)-[A-Za-z0-9]{6}$/;

function isRunning(processId: number): boolean {
    try {
        process.kill(processId, 0);
        return true;
    } catch (error) {
        // EPERM: it runs as someone else. Only "no such process" says it is gone.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** Removes folders of hosts that are gone; the id is in the name from creation, so a live window's is never taken. */
function removeAbandonedFolders(log: (message: string) => void): void {
    let names: string[];
    try {
        names = fs.readdirSync(os.tmpdir());
    } catch {
        return;
    }
    for (const name of names) {
        const processId = Number(FOLDER_NAME.exec(name)?.[1]);
        if (!Number.isInteger(processId) || processId === process.pid || isRunning(processId)) {
            continue;
        }
        try {
            fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
            log(`removed ${name}, left by a host that is gone`);
        } catch (error) {
            log(`could not remove ${name}: ${(error as { message?: string }).message || String(error)}`);
        }
    }
}

/**
 * The Build Server Protocol endpoint SourceKit-LSP asks for each file's target and compiler arguments, answered from
 * a model its owner supplies. SourceKit-LSP finds it through `XDG_DATA_HOME`: a private folder under the system's temp
 * folder (`vsxcode-bsp-<process id>-…`) holds the connection file and a unix socket, which the connection file reaches with `nc`. A workspace
 * storage path is too long for a socket (104 characters), the temp folder's isn't. Nothing is written elsewhere.
 * Every void reply is `{}`: with `null`, SourceKit-LSP skips its refresh after preparing.
 */
export async function startBuildServer(model: BuildServerModel, options: BuildServerOptions): Promise<BuildServer> {
    const log = (message: string): void => options.logger?.(`[buildServer] ${message}`);
    removeAbandonedFolders(log);
    // mkdtemp makes the folder for this user alone.
    const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), `${FOLDER_PREFIX}${process.pid}-`));
    const socketPath = path.join(dataHome, 'bsp.sock');
    const connections = new Set<{ connection: MessageConnection; socket: net.Socket }>();
    // A copy of its own: the owner may go on changing the object it passed.
    let serialized = JSON.stringify(model);
    let current = JSON.parse(serialized) as BuildServerModel;
    let disposed = false;

    const targetFor = (uri: unknown): BuildServerTarget | undefined => current.targets.find((target) => targetUri(target.name) === uri);

    const server = net.createServer((socket) => {
        const connection = createMessageConnection(new SocketMessageReader(socket), new SocketMessageWriter(socket));
        const entry = { connection, socket };
        connections.add(entry);

        connection.onRequest('build/initialize', (params: { rootUri?: unknown } | undefined) => {
            log(`SourceKit-LSP connected for ${String(params?.rootUri)}`);
            return {
                displayName: 'VSXcode',
                version: options.version,
                bspVersion: BSP_VERSION,
                capabilities: { languageIds: LANGUAGE_IDS },
                dataKind: 'sourceKit',
                data: {
                    indexDatabasePath: options.indexDatabasePath,
                    indexStorePath: options.indexStorePath,
                    sourceKitOptionsProvider: true,
                    prepareProvider: true,
                    watchers: []
                }
            };
        });
        connection.onNotification('build/initialized', () => undefined);

        connection.onRequest('workspace/buildTargets', () => ({
            targets: current.targets.map((target) => ({
                id: { uri: targetUri(target.name) },
                displayName: target.name,
                baseDirectory: pathToFileURL(current.projectDir).href,
                // `test` is what SourceKit-LSP's `workspace/tests` reads: without it the server lists no tests at all (measured).
                tags: [...(target.dependency ? ['dependency'] : []), ...(target.notBuildable ? ['not-buildable'] : []), ...(target.isTest ? ['test'] : [])],
                capabilities: { canCompile: true, canTest: false, canRun: false, canDebug: false },
                languageIds: ['swift'],
                dependencies: target.dependencies.map((name) => ({ uri: targetUri(name) }))
            }))
        }));

        connection.onRequest('buildTarget/sources', (params: { targets?: Array<{ uri?: unknown }> } | undefined) => ({
            items: (params?.targets ?? []).map((identifier) => ({
                target: identifier,
                sources: (targetFor(identifier?.uri)?.sources ?? []).map((source) => ({
                    uri: pathToFileURL(source).href, kind: SOURCE_KIND_FILE, generated: false
                }))
            }))
        }));

        connection.onRequest('textDocument/sourceKitOptions', (params: { target?: { uri?: unknown } } | undefined) => {
            const target = targetFor(params?.target?.uri);
            return target ? { compilerArguments: target.compilerArguments, workingDirectory: current.projectDir } : null;
        });

        connection.onRequest('workspace/waitForBuildSystemUpdates', () => ({}));

        connection.onRequest('buildTarget/prepare', async (params: { targets?: Array<{ uri?: unknown }> } | undefined) => {
            const names = (params?.targets ?? [])
                .map((identifier) => targetFor(identifier?.uri)?.name)
                .filter((name): name is string => name !== undefined);
            if (options.prepare && names.length > 0) {
                try {
                    await options.prepare(names);
                } catch (error) {
                    // Answered all the same: SourceKit-LSP then refreshes with what is built.
                    log(`preparing ${names.join(', ')} failed: ${(error as { message?: string }).message || String(error)}`);
                }
            }
            return {};
        });

        connection.onRequest('build/shutdown', () => ({}));
        connection.onNotification('build/exit', () => { socket.end(); });
        connection.onUnhandledNotification(() => undefined);
        connection.onError(([error]) => log(`connection error: ${error.message}`));
        connection.onClose(() => {
            if (connections.delete(entry)) {
                log('SourceKit-LSP disconnected');
            }
            connection.dispose();
        });
        // A socket error surfaces as the connection closing; without a listener it would be an uncaught exception.
        socket.on('error', () => undefined);
        connection.listen();
    });

    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, () => {
                server.off('error', reject);
                resolve();
            });
        });
        fs.chmodSync(socketPath, 0o600);
        fs.mkdirSync(path.join(dataHome, 'bsp'));
        fs.writeFileSync(path.join(dataHome, 'bsp', 'vsxcode.json'), `${JSON.stringify({
            name: 'VSXcode',
            version: options.version,
            bspVersion: BSP_VERSION,
            languages: LANGUAGE_IDS,
            argv: ['/usr/bin/nc', '-U', socketPath]
        }, null, 2)}\n`);
    } catch (error) {
        server.close();
        fs.rmSync(dataHome, { recursive: true, force: true });
        throw error;
    }
    server.on('error', (error) => log(`server error: ${error.message}`));

    const sendChange = (): void => {
        const failed = (error: unknown): void => log(`could not send buildTarget/didChange: ${(error as { message?: string }).message || String(error)}`);
        for (const { connection } of connections) {
            // No list of changes: SourceKit-LSP asks again for targets, sources and arguments.
            try {
                connection.sendNotification('buildTarget/didChange', { changes: null }).then(undefined, failed);
            } catch (error) {
                // A connection that closed throws here rather than rejecting; the others still get theirs.
                failed(error);
            }
        }
    };

    return {
        dataHome,
        update(next: BuildServerModel): boolean {
            const nextSerialized = JSON.stringify(next);
            if (nextSerialized === serialized) {
                return false;
            }
            current = JSON.parse(nextSerialized) as BuildServerModel;
            serialized = nextSerialized;
            sendChange();
            return true;
        },
        changed(): void {
            if (!disposed) {
                sendChange();
            }
        },
        async dispose(): Promise<void> {
            if (disposed) {
                return;
            }
            disposed = true;
            // The folder first: a window that is closing gets little time, and an open connection outlives the socket's name.
            try {
                fs.rmSync(dataHome, { recursive: true, force: true });
            } catch (error) {
                log(`could not remove ${dataHome}: ${(error as { message?: string }).message || String(error)}`);
            }
            for (const { connection, socket } of connections) {
                connection.dispose();
                socket.destroy();
            }
            connections.clear();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    };
}
