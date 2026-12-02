'use strict';
/**
 * One client-life scenario of test:language-support, run in a child of its own: VSXcode's startLanguageSupport (out/)
 * with the real vscode-languageclient, a stand-in for SourceKit-LSP (scripts/lib/fake-sourcekit-lsp.js), and a stub of
 * `vscode` whose output channels throw once disposed, as VS Code 1.145.2's do. It lays out a copy of the build-server
 * One fixture in a temp folder; HOME is the caller's temp folder, so the index and build folders go there. It needs
 * no Xcode: the developer folder is empty, and nothing calls xcrun or xcodebuild (measured).
 *
 * Usage: FAKE_LSP_CONTROL=<folder> HOME=<folder> node client-life.js <scenario>
 * It prints one JSON line: what the scenario saw (servers spawned and alive, channels created and disposed, writes
 * after a dispose, unhandled rejections, error popups, and the scenario's own facts).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'out');
const control = process.env.FAKE_LSP_CONTROL;
const scenario = process.argv[2] || 'start-stop';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

// ── The vscode stub ──────────────────────────────────────────────────────────────────

const notes = [];
const note = (what, data) => notes.push({ what, ...(data || {}) });
const disposable = () => ({ dispose() {} });
/** Any member not given below: callable, constructible, and itself a stub. */
function deep() {
    const cache = new Map();
    return new Proxy(function stub() { return disposable(); }, {
        get(target, property) {
            if (property === 'then' || property === Symbol.iterator) { return undefined; }
            if (property === 'dispose') { return () => undefined; }
            if (!cache.has(property)) { cache.set(property, deep()); }
            return cache.get(property);
        },
        apply() { return disposable(); },
        construct() { return deep(); }
    });
}

const channels = { created: 0, disposed: 0, writesAfterDispose: 0 };
function outputChannel(name) {
    channels.created += 1;
    let disposed = false;
    const write = () => {
        if (disposed) {
            channels.writesAfterDispose += 1;
            note('write after dispose', { name });
            throw new Error('Channel has been closed');
        }
    };
    return {
        name,
        logLevel: 3,
        onDidChangeLogLevel: () => disposable(),
        trace: write, debug: write, info: write, warn: write, error: write,
        append: write, appendLine: write, replace: write, clear: write, show: write,
        hide: () => undefined,
        dispose() {
            if (!disposed) {
                disposed = true;
                channels.disposed += 1;
            }
        }
    };
}

class Uri {
    constructor(scheme, file) {
        this.scheme = scheme;
        this.path = file;
        this.fsPath = file;
        this.authority = '';
        this.query = '';
        this.fragment = '';
    }
    static file(file) { return new Uri('file', file); }
    static parse(text) { return text.startsWith('file://') ? new Uri('file', decodeURIComponent(text.slice(7))) : new Uri('other', text); }
    toString() { return `file://${this.path}`; }
    with() { return this; }
}
class EventEmitter {
    constructor() {
        this.listeners = [];
        this.event = (listener) => {
            this.listeners.push(listener);
            return { dispose: () => { this.listeners = this.listeners.filter((other) => other !== listener); } };
        };
    }
    fire(value) { this.listeners.slice().forEach((listener) => listener(value)); }
    dispose() { this.listeners = []; }
}
class Disposable {
    constructor(callback) { this.callback = callback; }
    static from(...items) { return new Disposable(() => items.forEach((item) => item && item.dispose && item.dispose())); }
    dispose() {
        if (this.callback) {
            this.callback();
            this.callback = undefined;
        }
    }
}

const popups = [];
const editorListeners = [];
const listenerErrors = [];
const popup = (message) => {
    popups.push(String(message).split('\n')[0]);
    return Promise.resolve(undefined);
};
const withDefault = (given, prefix) => new Proxy(given, { get: (target, property) => (property in target ? target[property] : deep(`${prefix}.${String(property)}`)) });
const vscode = withDefault({
    version: '1.145.2',
    Uri, EventEmitter, Disposable,
    LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
    env: { appName: 'client-life', language: 'en' },
    window: withDefault({
        createOutputChannel: (name) => outputChannel(name),
        showErrorMessage: popup,
        showWarningMessage: popup,
        showInformationMessage: popup,
        visibleTextEditors: [],
        activeTextEditor: undefined,
        onDidChangeActiveTextEditor: (listener) => {
            editorListeners.push(listener);
            return { dispose: () => editorListeners.splice(editorListeners.indexOf(listener), 1) };
        },
        onDidChangeVisibleTextEditors: () => disposable(),
        tabGroups: { all: [], onDidChangeTabs: () => disposable(), onDidChangeTabGroups: () => disposable() }
    }, 'window'),
    workspace: withDefault({
        workspaceFolders: [],
        textDocuments: [],
        notebookDocuments: [],
        getConfiguration: () => ({ get: (key, fallback) => fallback, inspect: () => undefined, has: () => false, update: () => Promise.resolve() }),
        registerTextDocumentContentProvider: () => disposable()
    }, 'workspace'),
    languages: withDefault({
        createDiagnosticCollection: () => ({ set() {}, delete() {}, clear() {}, dispose() {}, forEach() {}, get() { return []; }, has() { return false; } }),
        match: () => 0
    }, 'languages')
}, 'vscode');
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
};

/** Each listener of an editor change, called as VS Code calls it; what one throws is recorded. */
function changeEditor() {
    for (const listener of editorListeners.slice()) {
        try {
            listener(undefined);
        } catch (error) {
            listenerErrors.push(String(error && error.message || error));
        }
    }
}

// ── The scenario ─────────────────────────────────────────────────────────────────────

let unhandled = 0;
process.on('unhandledRejection', (reason) => {
    unhandled += 1;
    note('unhandled rejection', { message: String(reason && reason.message || reason).slice(0, 200) });
});

function layOut() {
    const workspace = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-client-life-'))), 'One');
    const fixture = path.join(REPO, 'scripts', 'fixtures', 'build-server');
    fs.mkdirSync(path.join(workspace, 'One.xcodeproj'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'One.xcodeproj', 'project.xcproj'), fs.readFileSync(path.join(fixture, 'One.xcproj.txt'), 'utf8'));
    for (const [relative, text] of Object.entries(JSON.parse(fs.readFileSync(path.join(fixture, 'sources.json'), 'utf8')).files)) {
        fs.mkdirSync(path.dirname(path.join(workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(workspace, relative), text);
    }
    return workspace;
}

const pids = () => (fs.existsSync(path.join(control, 'pids')) ? fs.readFileSync(path.join(control, 'pids'), 'utf8') : '')
    .split('\n').filter(Boolean).map(Number);
const firstPid = async () => {
    const until = Date.now() + 5000;
    while (pids().length === 0 && Date.now() < until) { await sleep(10); }
    return pids()[0];
};

async function main() {
    const { startLanguageSupport, guardedChannel } = require(path.join(OUT, 'providers', 'languageClient.js'));
    const { UserActivity } = require(path.join(OUT, 'utils', 'userActivity.js'));
    const library = require(require.resolve('vscode-languageclient/node', { paths: [REPO] }));
    const facts = {};

    if (scenario === 'guard') {
        // The guard alone, over a channel of the stub: after close() and the channel's dispose, writes reach nothing.
        const target = outputChannel('Guarded');
        const guard = guardedChannel(target);
        guard.channel.info('before');
        guard.close();
        target.dispose();
        const methods = ['trace', 'debug', 'info', 'warn', 'error', 'append', 'appendLine', 'replace', 'clear', 'show'];
        facts.guardedThrows = methods.filter((name) => { try { guard.channel[name]('after'); return false; } catch { return true; } });
        facts.disposedThrows = (() => { try { target.info('after'); return false; } catch { return true; } })();
        channels.writesAfterDispose = 0;
        console.log(JSON.stringify({ scenario, ...facts }));
        process.exit(0);
    }

    const workspace = layOut();
    const server = path.join(control, 'sourcekit-lsp');
    fs.writeFileSync(server, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(__dirname, 'fake-sourcekit-lsp.js'))} "$@"\n`, { mode: 0o755 });

    let selections = 0;
    let serverGone = 0;
    let support;
    let stopping;
    // In the restart gap: the library's restart has set Starting and its spawn still waits; a stop is queued there.
    if (scenario === 'gap' || scenario === 'gap-slow') {
        let calls = 0;
        const original = library.LanguageClient.prototype.start;
        library.LanguageClient.prototype.start = function start(...args) {
            calls += 1;
            const result = original.apply(this, args);
            if (calls === 2) {
                const client = this;
                queueMicrotask(() => {
                    facts.gap = { starting: client.state === library.State.Starting, process: client.serverProcess !== undefined };
                    stopping = support.stop().then(() => 'resolved', (error) => `rejected: ${error && error.message}`);
                });
            }
            return result;
        };
    }
    const options = {
        workspaceFolder: { uri: Uri.file(workspace), name: 'One', index: 0 },
        selection: () => {
            selections += 1;
            if (scenario === 'selection-throws' && selections > 1) {
                throw new Error('One.xcodeproj holds both project.pbxproj and project.xcproj');
            }
            return { projectFilePath: path.join(workspace, 'One.xcodeproj', 'project.xcproj'), destination: 'simulator', schemeName: 'One', targetName: 'One', configuration: 'Debug' };
        },
        developerDir: '',
        toolchain: { sourcekitLSP: server, swiftVersion: '6.4' },
        extensionVersion: '0.0.0',
        userActivity: new UserActivity(),
        editorBuild: () => undefined,
        log: (line) => {
            if (scenario === 'log-throws' && / serves /.test(line)) {
                throw new Error('the log is closed');
            }
        },
        serverGone: () => { serverGone += 1; }
    };
    if (scenario === 'exit-at-once') {
        fs.writeFileSync(path.join(control, 'exit-at-once'), '');
    }
    try {
        support = await startLanguageSupport(options);
        facts.start = 'resolved';
    } catch (error) {
        facts.start = `rejected: ${error && error.message}`;
    }

    if (scenario === 'selection-throws' && support) {
        changeEditor();
        await support.stop();
    } else if ((scenario === 'gap' || scenario === 'gap-slow') && support) {
        if (scenario === 'gap-slow') {
            fs.writeFileSync(path.join(control, 'init-delay'), '10000');
        }
        process.kill(await firstPid(), 'SIGKILL');
        const until = Date.now() + 5000;
        while (!stopping && Date.now() < until) { await sleep(10); }
        facts.stop = stopping ? await stopping : 'no restart seen';
    } else if (scenario === 'give-up' && support) {
        // A request for the tests waits for the server's first listing, which the stand-in never announces.
        const waiting = support.workspaceTests();
        for (let index = 0; index < 5; index += 1) {
            const until = Date.now() + 5000;
            while (pids().filter(alive).length === 0 && Date.now() < until) { await sleep(20); }
            const live = pids().filter(alive);
            if (live.length > 0) { process.kill(live[live.length - 1], 'SIGKILL'); }
            await sleep(400);
        }
        await sleep(800);
        const timer = (ms) => new Promise((resolve) => setTimeout(() => resolve('timer'), ms));
        facts.waiting = await Promise.race([waiting.then((answer) => answer === undefined ? 'undefined' : JSON.stringify(answer)), timer(2000)]);
        facts.asked = await Promise.race([support.workspaceTests().then((answer) => answer === undefined ? 'undefined' : JSON.stringify(answer)), timer(2000)]);
        await support.stop();
    } else if (scenario === 'spawn-fails' && support) {
        // The library's restart spawns a server that exits at once: its start fails.
        fs.writeFileSync(path.join(control, 'exit-at-once'), '');
        process.kill(await firstPid(), 'SIGKILL');
        await sleep(1500);
        await support.stop();
    } else if (support) {
        await sleep(300);
        await support.stop();
    }
    await sleep(3000);
    const spawned = pids();
    console.log(JSON.stringify({
        scenario,
        ...facts,
        servers: spawned.length,
        alive: spawned.filter(alive).length,
        channels: { created: channels.created, disposed: channels.disposed },
        writesAfterDispose: channels.writesAfterDispose,
        unhandled,
        popups,
        listenerErrors,
        serverGone
    }));
    for (const pid of spawned.filter(alive)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    fs.rmSync(path.dirname(workspace), { recursive: true, force: true });
    process.exit(0);
}

main().catch((error) => {
    console.log(JSON.stringify({ scenario, failed: String(error && error.stack || error).slice(0, 600), notes }));
    process.exit(1);
});
