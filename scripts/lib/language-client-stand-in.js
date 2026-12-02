'use strict';
/**
 * Stands in for vscode-languageclient in the plain-Node harness (./extension-harness.js). Its LanguageClient does
 * what SourceKit-LSP does towards VSXcode's build server: it finds the server through the connection file under
 * XDG_DATA_HOME, starts the file's argv, asks for targets, sources and arguments, and asks again after every change
 * notice. Everything it is told is recorded as `language` events:
 *   starting, started, start failed, stop,       the client's life, with the number of the start; a start or a
 *   stopped, kill, start held, stop held,         stop held until a step releases it, and the library giving up
 *   gave up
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
 * Tests, as Xcode 27.2's SourceKit-LSP answers a client that declares `workspace/tests/refresh` (measured): with
 * `workspaceTests` (a recorded `workspace/tests` answer whose files are named under `file:///WORKSPACE`) it offers
 * `workspace/tests` and initializes the client's feature that declares the refresh. It answers with no tests until
 * it has sent its first `workspace/tests/refresh`, `testsListedAfterMs` after each start (or on a step), and then with
 * the answer's items whose file a target the build server tags `test` holds. `testsAnswerDelayMs` holds each answer
 * back; a stop rejects an answer under way, as the library does. Each request is recorded (`tests asked`), and each
 * refresh it sends (`tests refresh sent`).
 *
 * States, as the library's: `state` is Starting from a start's first moment, Running once it has `started`, StartFailed
 * when it throws, Stopped at the end of a stop or once the library gives up; each change fires the `onDidChangeState`
 * listeners with `{ oldState, newState }`. `holdStart: n` holds the start of that number after `starting` until a
 * step releases it (`releaseStart`); `holdStop` holds every stop after `stop` until a step releases it (`releaseStop`).
 * `giveUp()` does what the library does when it gives up on a crashed server: the error handler's `closed()` first,
 * then the connection ended, the server process gone, and the state Stopped.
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
    /** The recorded answer to `workspace/tests`; a step may change it. */
    let workspaceTestsAnswer = options.workspaceTests;
    /** The client that runs now: what a step of the harness asks to prepare. */
    let current;
    /** The latest client made: a held start, a held stop and a give-up act on it. */
    let latest;
    /** What releases a held start, and each held stop, in order. */
    let startRelease;
    const stopReleases = [];
    const States = { Stopped: 1, Running: 2, Starting: 3, StartFailed: 4 };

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
            /** The server's requests the client answers, by method. */
            this.handlers = new Map();
            /** Counts the starts and stops: an answer whose server stopped meanwhile is rejected. */
            this.generation = 0;
            this.testsListed = false;
            this.stateNow = States.Stopped;
            this.stateListeners = [];
            latest = this;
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
        onDidChangeState(listener) {
            this.stateListeners.push(listener);
            return { dispose: () => { this.stateListeners = this.stateListeners.filter((other) => other !== listener); } };
        }
        get state() { return this.stateNow; }
        setState(next) {
            const previous = this.stateNow;
            if (previous === next) { return; }
            this.stateNow = next;
            for (const listener of this.stateListeners.slice()) { listener({ oldState: previous, newState: next }); }
        }
        isRunning() { return this.running; }
        get serverProcess() { return this.process; }

        /** What the server offers, as the library holds it once `initialize` is answered. */
        get initializeResult() {
            if (!this.running) { return undefined; }
            return { capabilities: { experimental: { 'window/didChangeActiveDocument': { version: 1 }, ...(workspaceTestsAnswer ? { 'workspace/tests': { version: 2 } } : {}) } } };
        }

        onRequest(method, handler) {
            this.handlers.set(method, handler);
            return { dispose: () => { if (this.handlers.get(method) === handler) { this.handlers.delete(method); } } };
        }

        /** `workspace/tests`, answered as SourceKit-LSP answers a client that takes refreshes. */
        async sendRequest(method) {
            if (method !== 'workspace/tests' || !workspaceTestsAnswer) {
                throw new Error(`the stand-in answers no ${method}`);
            }
            record('language', { what: 'tests asked', at: Date.now() });
            const asked = this.generation;
            if (options.testsAnswerDelayMs) { await sleep(options.testsAnswerDelayMs); }
            if (!this.running || this.generation !== asked) {
                throw new Error('Pending response rejected since connection got disposed');
            }
            if (!this.testsListed) { return []; }
            const { targets } = await this.connection.sendRequest('workspace/buildTargets', {});
            const tested = targets.filter((target) => (target.tags || []).includes('test'));
            const { items } = await this.connection.sendRequest('buildTarget/sources', { targets: tested.map((target) => target.id) });
            const testFiles = new Set(items.flatMap((item) => item.sources.map((source) => source.uri)));
            const answer = JSON.parse(JSON.stringify(workspaceTestsAnswer).split('file:///WORKSPACE').join(pathToFileURL(root).href));
            return answer.filter((item) => item.location && testFiles.has(item.location.uri));
        }

        /** The server's request that the client ask for the tests again, which it sends once it has listed them. */
        sendTestsRefresh() {
            this.testsListed = true;
            record('language', { what: 'tests refresh sent', at: Date.now() });
            const handler = this.handlers.get('workspace/tests/refresh');
            if (handler) { handler(); }
        }

        async start() {
            const number = (starts += 1);
            notices = 0;
            record('language', { what: 'starting', number });
            this.setState(States.Starting);
            try {
                await this.startUp(number);
            } catch (error) {
                this.setState(States.StartFailed);
                throw error;
            }
            this.setState(States.Running);
        }

        async startUp(number) {
            if (options.holdStart === number) {
                record('language', { what: 'start held', number });
                await new Promise((resolve) => { startRelease = resolve; });
            }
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
            // As the library does once the server has answered `initialize`: the server takes the active document, and
            // with an answer to give, the refresh of the tests.
            for (const feature of this.features) {
                const declared = {};
                if (typeof feature.fillClientCapabilities === 'function') { feature.fillClientCapabilities(declared); }
                const refreshes = Boolean(workspaceTestsAnswer && declared.experimental && declared.experimental['workspace/tests/refresh']);
                if (typeof feature.resend === 'function' || refreshes) {
                    feature.initialize({ experimental: { 'window/didChangeActiveDocument': { version: 1 } } });
                }
            }
            if (workspaceTestsAnswer && options.testsListedAfterMs !== undefined) {
                const generation = this.generation;
                setTimeout(() => { if (this.running && this.generation === generation) { this.sendTestsRefresh(); } }, options.testsListedAfterMs);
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
            if (options.holdStop) {
                record('language', { what: 'stop held' });
                await new Promise((resolve) => { stopReleases.push(resolve); });
            }
            this.running = false;
            this.generation += 1;
            this.testsListed = false;
            this.connection.dispose();
            this.pipe.kill();
            if (!options.processOutlivesStop) {
                const child = this.process;
                child.exitCode = 0;
                setImmediate(() => child.emit('exit', 0, null));
            }
            this.setState(States.Stopped);
            record('language', { what: 'stopped' });
        }

        /** The library giving up on a crashed server, in its order: the error handler's `closed()`, then the state. */
        giveUp() {
            const handler = this.clientOptions && this.clientOptions.errorHandler;
            if (handler && typeof handler.closed === 'function') { handler.closed(); }
            this.running = false;
            this.generation += 1;
            this.testsListed = false;
            if (this.connection) { this.connection.dispose(); }
            if (this.pipe) { this.pipe.kill(); }
            if (this.process && this.process.exitCode === null && this.process.signalCode === null) {
                this.process.exitCode = 1;
                const child = this.process;
                setImmediate(() => child.emit('exit', 1, null));
            }
            this.setState(States.Stopped);
            record('language', { what: 'gave up' });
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
        /** The server's `workspace/tests/refresh` now; false when no client runs. */
        refreshTestsNow: () => {
            if (!current || !current.running) { return false; }
            current.sendTestsRefresh();
            return true;
        },
        /** Another recorded answer to `workspace/tests` from now on. */
        setWorkspaceTests: (answer) => { workspaceTestsAnswer = answer; },
        RevealOutputChannelOn: { Never: 4 },
        ErrorAction: { Continue: 1, Shutdown: 2 },
        CloseAction: { DoNotRestart: 1, Restart: 2 },
        State: States,
        /** A held start goes on; false when none is held. */
        releaseStart: () => {
            if (!startRelease) { return false; }
            const release = startRelease;
            startRelease = undefined;
            release();
            return true;
        },
        /** The first held stop goes on; false when none is held. */
        releaseStop: () => {
            const release = stopReleases.shift();
            if (!release) { return false; }
            release();
            return true;
        },
        /** The library gives up on the latest client's server; false when no client was made. */
        giveUp: () => {
            if (!latest) { return false; }
            latest.giveUp();
            return true;
        },
        CancellationToken: { None: {} }
    };
};
