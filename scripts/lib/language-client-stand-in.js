'use strict';
/**
 * Stands in for vscode-languageclient in the plain-Node harness (./extension-harness.js). Its LanguageClient does
 * what SourceKit-LSP does towards VSXcode's build server: it finds the server through the connection file under
 * XDG_DATA_HOME, starts the file's argv, asks for targets, sources and arguments, and asks again after every change
 * notice. Everything it is told is recorded as `language` events:
 *   starting, started, start failed, stop, kill   the client's life, with the number of the start
 *   view                                           each target's sources, tags and dependencies, and what its
 *                                                  arguments say (`fromXcode`: they name a working directory, which
 *                                                  only arguments read from Xcode's build output do); the targets
 *                                                  tagged `not-buildable` (a package's manifest) apart, as
 *                                                  `notBuildable`, with their whole arguments
 *   notice                                         a buildTarget/didChange, with its time
 *   sent                                           a notification VSXcode's client sends the server, with its time
 *   prepare asked, prepare answered                a buildTarget/prepare of the stand-in's own
 *
 * It initializes the client's active-document feature, as a server that offers `window/didChangeActiveDocument` does.
 *
 * Options: `startDelayMs` holds every start back, `failStart` makes the start of that number reject,
 * `processOutlivesStop` keeps the server process alive after a stop until it is killed, and `watch` names a path
 * whose existence each kill records. It asks to prepare every target at the start of number `prepareAtStart`, after
 * every notice with `prepareOnNotice`, after the n-th notice since its start with `prepareOnNoticeNumber: n` (as
 * SourceKit-LSP does by itself after a notice that brought other answers), and with `prepareOnNameFromNotice: n`
 * whenever the active document is named to it once n notices have come since its start. A name that reaches it
 * before the notice it belongs to therefore prepares nothing, as with SourceKit-LSP, to which the two come over
 * different connections.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');

module.exports = function standIn({ record, options, repo, root }) {
    const rpc = require(require.resolve('vscode-jsonrpc/node', { paths: [repo] }));
    const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    let starts = 0;
    let processIds = 70000;
    let notices = 0;
    /** The client that runs now: what a step of the harness asks to prepare. */
    let current;

    /** A source as the checks name it: relative to the workspace, or `generated:<name>` for one outside it. */
    const named = (uri) => {
        const file = fileURLToPath(uri);
        const relative = path.relative(root, file);
        return relative.startsWith('..') || path.isAbsolute(relative) ? `generated:${path.basename(file)}` : relative;
    };
    const after = (list, flag) => (list.includes(flag) ? list[list.indexOf(flag) + 1] : undefined);

    /** The server process, as far as VSXcode looks at one: whether it has exited, the exit event, a kill. */
    function serverProcess() {
        const child = new EventEmitter();
        child.pid = (processIds += 1);
        child.exitCode = null;
        child.signalCode = null;
        child.kill = (signal) => {
            record('language', { what: 'kill', signal: signal || 'SIGTERM', ...(options.watch ? { watched: fs.existsSync(options.watch) } : {}) });
            child.signalCode = signal || 'SIGTERM';
            setImmediate(() => child.emit('exit', null, child.signalCode));
            return true;
        };
        return child;
    }

    class LanguageClient {
        constructor(id, name, serverOptions, clientOptions) {
            this.serverOptions = serverOptions;
            this.clientOptions = clientOptions;
            this.running = false;
            this.features = [];
            // The library registers its features from this constructor, through the method a subclass overrides.
            for (const method of ['textDocument/hover', 'textDocument/formatting', 'textDocument/rangeFormatting', 'textDocument/onTypeFormatting']) {
                this.registerFeature({ registrationType: { method } });
            }
        }

        // Kept: the feature that names the active document is initialized once the server runs.
        registerFeature(feature) { if (this.features) { this.features.push(feature); } }
        createDefaultErrorHandler() { return { error: () => ({ action: 1 }), closed: () => ({ action: 1 }) }; }
        get protocol2CodeConverter() { return { asDocumentSelector: (selector) => selector }; }
        get code2ProtocolConverter() { return { asTextDocumentIdentifier: (document) => ({ uri: pathToFileURL(document.uri.fsPath).href }) }; }

        /** What VSXcode's client sends the server. */
        sendNotification(method, params) {
            const document = params && params.textDocument ? named(params.textDocument.uri) : null;
            record('language', { what: 'sent', method, document, at: Date.now() });
            if (method === 'window/didChangeActiveDocument' && options.prepareOnNameFromNotice && notices >= options.prepareOnNameFromNotice) {
                this.prepare();
            }
            return Promise.resolve();
        }

        /**
         * Asks the build server to prepare every target, as SourceKit-LSP does before it type-checks, or those named.
         * Every target leaves out those tagged `not-buildable`, which SourceKit-LSP does not prepare by itself (measured).
         */
        prepare(names) {
            const asked = Date.now();
            record('language', { what: 'prepare asked', names });
            this.connection.sendRequest('workspace/buildTargets', {})
                .then(({ targets }) => this.connection.sendRequest('buildTarget/prepare', {
                    targets: targets.filter((target) => (names ? names.includes(target.displayName) : !(target.tags || []).includes('not-buildable')))
                        .map((target) => target.id)
                }))
                .then(() => record('language', { what: 'prepare answered', ms: Date.now() - asked, names }),
                    (error) => record('language', { what: 'prepare failed', error: String(error) }));
        }
        onDidChangeState() { return { dispose() {} }; }
        isRunning() { return this.running; }
        get serverProcess() { return this.process; }

        async start() {
            const number = (starts += 1);
            notices = 0;
            record('language', { what: 'starting', number });
            if (options.startDelayMs) { await sleep(options.startDelayMs); }
            if (options.failStart === number) {
                record('language', { what: 'start failed', number });
                throw new Error('the stand-in was told to fail this start');
            }
            // As SourceKit-LSP: the connection file under XDG_DATA_HOME names the command that reaches the server.
            const connectionFile = JSON.parse(fs.readFileSync(path.join(this.serverOptions.options.env.XDG_DATA_HOME, 'bsp', 'vsxcode.json'), 'utf8'));
            this.pipe = spawn(connectionFile.argv[0], connectionFile.argv.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
            this.connection = rpc.createMessageConnection(new rpc.StreamMessageReader(this.pipe.stdout), new rpc.StreamMessageWriter(this.pipe.stdin));
            this.connection.onNotification('buildTarget/didChange', () => {
                notices += 1;
                record('language', { what: 'notice', at: Date.now() });
                this.view().catch((error) => record('language', { what: 'view failed', error: String(error) }));
                if (options.prepareOnNotice || options.prepareOnNoticeNumber === notices) { this.prepare(); }
            });
            this.connection.listen();
            await this.connection.sendRequest('build/initialize', {
                displayName: 'stand-in', version: '0', bspVersion: '2.2.0', rootUri: pathToFileURL(root).href, capabilities: { languageIds: ['swift'] }
            });
            this.connection.sendNotification('build/initialized');
            await this.view();
            this.process = serverProcess();
            this.running = true;
            current = this;
            // As the library does once the server has answered `initialize`: the server takes the active document.
            for (const feature of this.features) {
                if (typeof feature.resend === 'function') {
                    feature.initialize({ experimental: { 'window/didChangeActiveDocument': { version: 1 } } });
                }
            }
            if (options.prepareAtStart === number) { this.prepare(); }
            record('language', { what: 'started', number });
        }

        /** What the server answers now: every target's sources and the parts of its arguments the checks look at. */
        async view() {
            const { targets } = await this.connection.sendRequest('workspace/buildTargets', {});
            const { items } = await this.connection.sendRequest('buildTarget/sources', { targets: targets.map((target) => target.id) });
            const seen = [];
            const apart = [];
            for (const [index, target] of targets.entries()) {
                const sources = items[index].sources.map((source) => source.uri);
                const answer = sources.length === 0 ? undefined : await this.connection.sendRequest('textDocument/sourceKitOptions', {
                    textDocument: { uri: sources[0] }, target: target.id, language: 'swift'
                });
                const list = answer ? answer.compilerArguments : [];
                if ((target.tags || []).includes('not-buildable')) {
                    apart.push({ name: target.displayName, sources: sources.map(named), tags: target.tags, moduleCache: after(list, '-module-cache-path'), arguments: list });
                    continue;
                }
                seen.push({
                    name: target.displayName,
                    sources: sources.map(named),
                    tags: target.tags,
                    dependencies: (target.dependencies || []).map((id) => (targets.find((other) => other.id.uri === id.uri) || {}).displayName),
                    triple: after(list, '-target'),
                    swiftVersion: after(list, '-swift-version'),
                    conditions: list.filter((argument) => argument.startsWith('-D')).map((argument) => argument.slice(2)),
                    fromXcode: list.includes('-working-directory'),
                    moduleCache: after(list, '-module-cache-path'),
                    // Whole only where a check asks: the lists are long.
                    ...(options.fullArguments ? { arguments: list } : {})
                });
            }
            record('language', { what: 'view', targets: seen, notBuildable: apart });
        }

        async stop() {
            record('language', { what: 'stop' });
            this.running = false;
            this.connection.dispose();
            this.pipe.kill();
            if (!options.processOutlivesStop) {
                const child = this.process;
                child.exitCode = 0;
                setImmediate(() => child.emit('exit', 0, null));
            }
        }
    }

    return {
        LanguageClient,
        /** A prepare request now, as SourceKit-LSP sends one before it type-checks a file; false when no client runs. */
        prepareNow: (names) => {
            if (!current || !current.running) { return false; }
            current.prepare(names);
            return true;
        },
        RevealOutputChannelOn: { Never: 4 },
        ErrorAction: { Continue: 1, Shutdown: 2 },
        CloseAction: { DoNotRestart: 1, Restart: 2 },
        State: { Stopped: 1, Running: 2, Starting: 3 },
        CancellationToken: { None: {} }
    };
};
