'use strict';
/**
 * The plain-Node harness for the extension's activation, shared by scripts/swiftpm-project-check.js and
 * scripts/language-support-check.js.
 *
 * It runs the compiled extension's activate() against a stubbed `vscode` in a child process, one per activation, so
 * module state never carries over; workspace state persists between them in a JSON file. A step activates, runs a
 * registered command, or delivers watcher events; the child records dialogs, QuickPicks, setting and state updates,
 * watchers and their disposal, log lines and every file in the workspace, and prints one result per step. It always
 * replaces vscode-languageclient with ./language-client-stand-in.js, so no run starts a real SourceKit-LSP;
 * `languageClient` gives the stand-in its options. A step can
 * also start or end a debug session (`debug`), write or remove a file anywhere (`file`; with `daysAgo` what it writes
 * is dated back, with `exists` it records whether each named path is there, with `untilNewer` it waits until one of
 * the named files is newer than another),
 * count the processes whose command line holds a text (`processes`), make the stand-in ask the build server to
 * prepare as SourceKit-LSP does before it type-checks a file (`prepare`), let a time pass (`wait`) and run the
 * extension's `deactivate`; `untilLog` on a step waits for a log line before the step is taken for done, and
 * `quietMs` is how long nothing must have happened for it to be done (two seconds unless given);
 * `languageClient.debugSession` starts with a debug session active,
 * `activeDocument` puts a Swift file of the workspace in front, and `watchGone` records when a path disappears.
 *
 * A run has a time limit (`timeoutMs`, four minutes unless given). Ten seconds before it the child ends the run
 * itself: it deactivates the extension, so that no build the extension started outlives the run, and hands over
 * the steps done and the unfinished one with what it had seen, which says where the run stood. The results are
 * written whole before the child exits: stdout is a pipe, which takes 64 KB at once, and a process that exits
 * right after a longer write loses the rest of it.
 *
 * Extensions other than VSXcode: `missingExtensions` names the ones `vscode.extensions.getExtension` finds nothing
 * for (every other id is there), and an `extensions` step makes some of them appear and tells the listeners of
 * `vscode.extensions.onDidChange`, or tells them with nothing changed. A notice with buttons
 * (`showInformationMessage`) is answered from the step's `notices`, as modal dialogs are from its `answers`; a warning
 * with buttons that is not modal only by an entry of `notices` whose `when` names it. The
 * commands that show or install an extension are recorded, and so is `swift.restartLSPServer`; of VSXcode's own
 * commands, the two that a button of its warning runs (Restart Language Server, Generate Package.swift) are run. `globalStatePath`
 * names a file the global state is kept in between activations; without it every activation starts with an empty one,
 * as before.
 *
 * The Swift extension's public API: `swiftExtension` gives `getExtension` a Swift extension that holds `folders`
 * (paths relative to the workspace, '' for its root) and hands out a workspace context with the folder event, to which
 * it replays the folders it holds as the real one does. Its `activation` may be 'rejects' or 'never', its `context`
 * 'rejects', 'never', 'none' (an API without one) or 'property' (the older property instead of the function). A
 * `swiftFolder` step makes it take a folder and tell its listeners in turn, awaiting each as the extension's own
 * `fireEvent` does, and records whether they returned within 2 s. A notice answered with `{ pending: true }` stays
 * open: whoever awaits its answer keeps waiting, until a `releaseNotices` step answers every open notice with its
 * `releaseWith` (or closes it without a choice). An `extensions` step can also make extensions go (`disappear`).
 *
 * What the extension runs through the shell (`/bin/zsh -c`, as the editor's builds are run) is recorded with its
 * command line and the `DEVELOPER_DIR` of its environment, as `shell` events.
 *
 * `onState: { key, fire }` on a step delivers the watcher event `fire` at the moment the extension stores that key of
 * the workspace state during the step, once: an event that arrives between a stored value and what follows it.
 *
 * Settings: `getConfiguration(…).get` gives the value the fixture's `.vscode/settings.json` holds, else the fallback;
 * an `update` is recorded with its value, or as a removal, with whether the workspace root held a `Package.swift`
 * at that moment (`manifest`) and whether that file carried VSXcode's marker line (`managed`), and is never written;
 * `failingSettings` names the settings whose update is refused in VS Code's words.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { spawnSync } = require('child_process');

/** A path given as its parts, so that it is not spelled out on this process's own command line. */
const joined = (parts) => (Array.isArray(parts) ? path.join(...parts) : parts);

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'out');
// The line by which a generated manifest is known; the module imports nothing of `vscode`.
const { MANAGED_MANIFEST_MARKER } = require(path.join(OUT, 'generators', 'packageSwift.js'));
// The file-sync watchers; `**/*` is the Swift sync's folder watcher, and in package mode no other part of the extension creates one.
const SYNC_WATCHERS = ['**/*.swift', '**/*', '**/*.xcdatamodeld', '**/*.xcdatamodeld/**'];
const QUIET_MS = 2000;
const MAX_WAIT_MS = 30000;

// ── Workspace files ──────────────────────────────────────────────────────────────────

function hashFiles(root) {
    const hashes = {};
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                hashes[path.relative(root, full)] = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
            }
        }
    };
    walk(root);
    return hashes;
}

function fileTimes(root) {
    const times = {};
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                times[path.relative(root, full)] = fs.statSync(full).mtimeMs;
            }
        }
    };
    walk(root);
    return times;
}

function changedFiles(before, after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter((key) => before[key] !== after[key]).sort();
}

// ── Child: one activation against the stub ───────────────────────────────────────────

function runChild({ root, statePath, steps, languageClient, missingExtensions, globalStatePath, swiftExtension, failingSettings, limitMs }) {
    const events = [];
    let lastActivity = Date.now();
    const record = (type, detail) => {
        events.push({ type, ...detail });
        lastActivity = Date.now();
    };

    const universal = (name) => new Proxy(function () {}, {
        get(target, prop) {
            if (prop === 'then') { return undefined; }
            if (prop === Symbol.toPrimitive) { return () => `[${name}]`; }
            if (prop === Symbol.iterator) { return function* () {}; }
            if (prop === 'prototype') { return target.prototype; }
            if (prop in target) { return target[prop]; }
            return universal(`${name}.${String(prop)}`);
        },
        set(target, prop, value) { target[prop] = value; return true; },
        apply() { return universal(`${name}()`); },
        construct() {
            return new Proxy({}, {
                get(store, prop) {
                    if (prop === 'then') { return undefined; }
                    if (prop === Symbol.toPrimitive) { return () => `[new ${name}]`; }
                    if (prop === Symbol.iterator) { return function* () {}; }
                    if (prop in store) { return store[prop]; }
                    return universal(`new ${name}.${String(prop)}`);
                },
                set(store, prop, value) { store[prop] = value; return true; }
            });
        }
    });

    const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
    // The running step's `onState`, until it has fired.
    let onState;
    const workspaceState = {
        get: (key, fallback) => (key in state ? state[key] : fallback),
        update: async (key, value) => {
            if (value === undefined) { delete state[key]; } else { state[key] = value; }
            fs.writeFileSync(statePath, JSON.stringify(state));
            record('state', { key });
            if (onState && onState.key === key) {
                const { fire: event } = onState;
                onState = undefined;
                fire(event);
            }
        },
        keys: () => Object.keys(state)
    };
    const globalValues = globalStatePath && fs.existsSync(globalStatePath) ? JSON.parse(fs.readFileSync(globalStatePath, 'utf8')) : {};
    const globalState = {
        get: (key, fallback) => (key in globalValues ? globalValues[key] : fallback),
        update: async (key, value) => {
            globalValues[key] = value;
            if (globalStatePath) { fs.writeFileSync(globalStatePath, JSON.stringify(globalValues)); }
            record('globalState', { key });
        },
        keys: () => Object.keys(globalValues),
        setKeysForSync: () => {}
    };

    let answers = [];
    // Answers for showInputBox and showQuickPick, kept apart from the modal dialogs' so existing steps answer as before.
    let inputs = [];
    // Answers for notices with buttons: a label, or { answer, when } for a notice whose message holds `when`.
    let notices = [];
    // Notices left open by a `{ pending: true }` answer, each with the way to answer it later.
    let openNotices = 0;
    const pendingNotices = [];
    const never = new Promise(() => {});
    // Extensions that are not there, and who wants to hear when that changes.
    const missing = new Set(missingExtensions || []);
    const extensionListeners = [];
    const failing = new Set(failingSettings || []);
    // The Swift extension with its public API, where a scenario names one: the folders it holds and who listens for more.
    const SWIFT_EXTENSION = 'swiftlang.swift-vscode';
    const swiftFolder = (relativePath) => ({
        name: path.basename(relativePath) || path.basename(root), relativePath, isRootFolder: relativePath === '',
        folder: { fsPath: path.join(root, relativePath), scheme: 'file' }
    });
    const swift = swiftExtension && { folders: (swiftExtension.folders || []).map(swiftFolder), observers: new Set() };
    const swiftContext = swift && {
        get folders() { return swift.folders; },
        onDidChangeFolders: (listener) => {
            swift.observers.add(listener);
            // As the extension itself does: the folders it holds are replayed to a new listener, unawaited and unguarded.
            for (const folder of swift.folders) { listener({ folder, operation: 'add', workspace: swiftContext }); }
            return { dispose: () => { swift.observers.delete(listener); } };
        }
    };
    const swiftExports = () => {
        switch (swiftExtension.context) {
            case 'none': return { version: '1.0.0' };
            case 'never': return { waitForWorkspaceContext: () => never };
            case 'rejects': return { waitForWorkspaceContext: () => Promise.reject(new Error('the workspace context failed to load')) };
            case 'property': return { workspaceContext: swiftContext };
            default: return { waitForWorkspaceContext: () => Promise.resolve(swiftContext) };
        }
    };
    const swiftStandIn = swift && {
        id: SWIFT_EXTENSION,
        activate: () => {
            record('swiftExtension', { what: 'activate' });
            if (swiftExtension.activation === 'never') { return never; }
            if (swiftExtension.activation === 'rejects') { return Promise.reject(new Error('the Swift extension failed to activate')); }
            return Promise.resolve(swiftExports());
        }
    };
    let stepStart = {};
    const watchers = [];
    const commands = new Map();
    const disposable = { dispose() {} };
    const readSettings = () => {
        try { return JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'settings.json'), 'utf8')); } catch { return {}; }
    };
    /** Whether the workspace root holds a `Package.swift` (`manifest`), and whether it carries VSXcode's marker line (`managed`). */
    const rootManifestNow = () => {
        let contents;
        try { contents = fs.readFileSync(path.join(root, 'Package.swift'), 'utf8'); } catch { return { manifest: false, managed: false }; }
        return { manifest: true, managed: contents.split('\n').some((line) => line.trim() === MANAGED_MANIFEST_MARKER) };
    };
    /** Writes or removes the file (or the folder, `removeTree`) an event names, if any, then delivers the event to the live watchers for its glob. */
    const fire = ({ write, remove, removeTree, glob, event, relative }) => {
        if (write) {
            fs.mkdirSync(path.dirname(path.join(root, write.relative)), { recursive: true });
            fs.writeFileSync(path.join(root, write.relative), write.contents);
        }
        if (remove) { fs.rmSync(path.join(root, remove)); }
        if (removeTree) { fs.rmSync(path.join(root, removeTree), { recursive: true }); }
        for (const watcher of watchers.filter((candidate) => candidate.label === glob && !candidate.disposed)) {
            for (const listener of watcher.listeners[event]) { listener({ fsPath: path.join(root, relative) }); }
        }
    };

    const api = {
        workspace: {
            workspaceFolders: [{ uri: { fsPath: root, path: root, scheme: 'file' }, name: path.basename(root), index: 0 }],
            workspaceFile: undefined,
            getConfiguration: (section) => ({
                get: (key, fallback) => {
                    const value = readSettings()[`${section}.${key}`];
                    return value === undefined ? fallback : value;
                },
                has: () => false,
                inspect: (key) => ({ key: `${section}.${key}`, globalValue: undefined, workspaceValue: readSettings()[`${section}.${key}`] }),
                update: async (key, value) => {
                    const setting = `${section}.${key}`;
                    if (failing.has(setting)) {
                        throw new Error('Unable to write into workspace settings. Please open the workspace settings to correct errors/warnings in the file and try again.');
                    }
                    // With whether the root held a Package.swift then, and whose: some settings have to be there before
                    // the generated one appears, also where it takes the place of a manifest VSXcode did not write.
                    record('setting', { key: setting, ...(value === undefined ? { removed: true } : { value }), ...rootManifestNow() });
                }
            }),
            createFileSystemWatcher: (glob) => {
                const label = typeof glob === 'string' ? glob : '(relative pattern)';
                const watcher = { label, listeners: { create: [], change: [], delete: [] } };
                const on = (kind) => (listener) => { watcher.listeners[kind].push(listener); return disposable; };
                Object.assign(watcher, {
                    onDidCreate: on('create'), onDidChange: on('change'), onDidDelete: on('delete'),
                    dispose: () => { watcher.disposed = true; record('watcherDisposed', { glob: label }); }
                });
                watchers.push(watcher);
                record('watcher', { glob: label });
                return watcher;
            },
            openTextDocument: async () => universal('document'),
            onDidChangeConfiguration: () => disposable
        },
        window: {
            createOutputChannel: () => ({ appendLine: (line) => record('log', { line: String(line) }), append() {}, show() {}, clear() {}, dispose() {} }),
            showWarningMessage: async (message, ...rest) => {
                const options = rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0]) ? rest[0] : undefined;
                if (!options || !options.modal) {
                    // A warning with buttons is answered only by an entry of `notices` that names it (`when`), so the
                    // answers meant for other notices stay theirs; with none it closes without a choice.
                    const buttons = rest.filter((item) => typeof item === 'string');
                    const index = buttons.length === 0 ? -1 : notices.findIndex((entry) => entry !== null && typeof entry === 'object'
                        && !entry.pending && entry.when !== undefined && String(message).includes(entry.when));
                    const chosen = index >= 0 ? notices.splice(index, 1)[0].answer : undefined;
                    record('notice', { message: String(message), ...(buttons.length > 0 ? { items: buttons, answer: chosen === undefined ? null : chosen } : {}) });
                    return chosen === null ? undefined : chosen;
                }
                // An answer is a button label, null to dismiss, or { answer, during, when }: `during` delivers an event while
                // the dialog is open, and `when` gives the answer only to a dialog whose message holds that text.
                const next = answers.shift();
                const given = next !== null && typeof next === 'object' ? next : { answer: next };
                const { during } = given;
                const answer = given.when !== undefined && !String(message).includes(given.when) ? null : given.answer;
                record('dialog', {
                    message: String(message),
                    detail: String(options.detail || ''),
                    items: rest.slice(1),
                    changedBeforeAnswer: changedFiles(stepStart, hashFiles(root)),
                    effectsBeforeAnswer: events.filter((event) => ['setting', 'state'].includes(event.type) ||
                        (event.type === 'watcher' && SYNC_WATCHERS.includes(event.glob))).length,
                    answer: answer === undefined ? null : answer
                });
                if (during) {
                    fire(during);
                    // Whatever the event starts gets queued before the answer arrives.
                    await new Promise((resolve) => setTimeout(resolve, 500));
                }
                return answer === null ? undefined : answer;
            },
            showInformationMessage: async (message, ...items) => {
                const buttons = items.filter((item) => typeof item === 'string');
                let answer;
                if (buttons.length > 0) {
                    const next = notices.shift();
                    const given = next !== null && typeof next === 'object' ? next : { answer: next };
                    const meant = given.when === undefined || String(message).includes(given.when);
                    if (meant && given.pending) {
                        // Left open: nobody has answered, and whoever awaits the answer keeps waiting.
                        openNotices += 1;
                        record('info', { message: String(message), items: buttons, answer: '(open)' });
                        return new Promise((resolve) => { pendingNotices.push({ resolve, answer: given.releaseWith }); });
                    }
                    answer = meant ? given.answer : undefined;
                }
                record('info', { message: String(message), items: buttons, answer: answer === undefined ? null : answer });
                return answer === null ? undefined : answer;
            },
            showErrorMessage: async (message) => { record('error', { message: String(message) }); return undefined; },
            // Records the item labels in their order (never a description or a detail, which can hold a path); answered from `inputs` by label.
            showQuickPick: async (items, options) => {
                const labelOf = (item) => (typeof item === 'string' ? item : item && item.label);
                const offered = await items;
                record('quickPick', { placeHolder: options && options.placeHolder, labels: offered.map(labelOf) });
                const answer = inputs.shift();
                return answer === undefined ? undefined : offered.find((item) => labelOf(item) === answer);
            },
            // Records only item labels (My Mac's description holds this Mac's name); answered from `inputs` by label, else closed.
            createQuickPick: () => {
                const handlers = { accept: [], hide: [] };
                const quickPick = {
                    items: [], activeItems: [], selectedItems: [], placeholder: '',
                    onDidAccept: (listener) => { handlers.accept.push(listener); return disposable; },
                    onDidHide: (listener) => { handlers.hide.push(listener); return disposable; },
                    onDidChangeSelection: () => disposable,
                    onDidChangeActive: () => disposable,
                    onDidChangeValue: () => disposable,
                    show() {
                        record('createQuickPick', { placeholder: quickPick.placeholder, labels: quickPick.items.map((item) => item.label) });
                        const answer = inputs.shift();
                        const item = answer === undefined ? undefined : quickPick.items.find((candidate) => candidate.label === answer);
                        setImmediate(() => {
                            if (item) {
                                quickPick.selectedItems = [item];
                                for (const listener of handlers.accept) { listener(); }
                            } else {
                                for (const listener of handlers.hide) { listener(); }
                            }
                        });
                    },
                    hide() { for (const listener of handlers.hide) { listener(); } },
                    dispose() {}
                };
                return quickPick;
            },
            showInputBox: async (options) => {
                record('inputBox', { prompt: options && options.prompt, value: options && options.value });
                return inputs.shift();
            },
            showTextDocument: async () => universal('editor')
        },
        commands: {
            registerCommand: (id, handler) => { commands.set(id, handler); return disposable; },
            executeCommand: async (id, ...args) => {
                // What shows or installs another extension is recorded, and a restart of the Swift extension's
                // language server; every other command is taken and dropped.
                if (/^(extension\.open$|workbench\.extensions\.|swift\.restartLSPServer$)/.test(String(id))) { record('command', { id: String(id), args }); }
                // The two commands of VSXcode's own that a button of its warning runs are run, and recorded.
                if (/^vsxcode\.(restartLanguageServer|createFromXcodeproj)$/.test(String(id)) && commands.has(String(id))) {
                    record('command', { id: String(id), args });
                    return commands.get(String(id))(...args);
                }
                return undefined;
            }
        },
        extensions: {
            getExtension: (id) => (missing.has(id) ? undefined : (id === SWIFT_EXTENSION && swiftStandIn) || universal(`extension ${id}`)),
            onDidChange: (listener) => { extensionListeners.push(listener); return disposable; }
        },
        Uri: {
            file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }),
            parse: (s) => ({ fsPath: s, path: s, scheme: String(s).split(':')[0], toString: () => s })
        },
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 }
    };
    /** Brings a file of the workspace to the front; set where the window's API is made. */
    let bringToFront = () => undefined;
    const debugListeners = [];
    /** Starts or ends the debug session the in-memory mode sees, and tells its listeners. */
    const setDebugSession = (active) => {
        api.debug.activeDebugSession = active ? { name: 'a debug session', id: 'stand-in' } : undefined;
        for (const listener of debugListeners) { listener(api.debug.activeDebugSession); }
    };
    if (languageClient) {
        // What Clean DerivedData asks before it deletes, and the progress it runs the deletions in.
        api.tasks = { taskExecutions: [] };
        // The in-memory mode builds nothing in the background while a debug session is active.
        api.debug = {
            activeDebugSession: languageClient.debugSession ? { name: 'a debug session', id: 'stand-in' } : undefined,
            onDidChangeActiveDebugSession: (listener) => { debugListeners.push(listener); return disposable; }
        };
        api.window.withProgress = (options, task) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable });
        // The editor in front, and its event: a `front` step brings another file to the front.
        const editorListeners = [];
        api.window.onDidChangeActiveTextEditor = (listener) => {
            editorListeners.push(listener);
            return { dispose() { const at = editorListeners.indexOf(listener); if (at >= 0) { editorListeners.splice(at, 1); } } };
        };
        bringToFront = (relative) => {
            const file = path.join(root, relative);
            api.window.activeTextEditor = { document: { uri: api.Uri.file(file), fileName: file, languageId: 'swift' } };
            api.languages = { match: (selector, document) => (document && document.languageId === 'swift' ? 10 : 0) };
            for (const listener of [...editorListeners]) { listener(api.window.activeTextEditor); }
        };
        if (languageClient.activeDocument) {
            // A Swift file of the workspace in front, which the client names to the server.
            const file = path.join(root, languageClient.activeDocument);
            api.window.activeTextEditor = { document: { uri: api.Uri.file(file), fileName: file, languageId: 'swift' } };
            api.languages = { match: (selector, document) => (document && document.languageId === 'swift' ? 10 : 0) };
        }
        if (languageClient.watchGone) {
            // When a path the check put there disappears, among the other events in their order.
            const watched = joined(languageClient.watchGone);
            let seen = false;
            setInterval(() => {
                const exists = fs.existsSync(watched);
                if (seen && !exists) { record('gone', {}); }
                seen = exists;
            }, 25).unref();
        }
    }
    const withApi = (stub, extra) => new Proxy(stub, {
        get(target, prop) {
            if (!(prop in extra)) { return target[prop]; }
            const value = extra[prop];
            const plainObject = value && typeof value === 'object' && !Array.isArray(value) && !('fsPath' in value) && !('Global' in value);
            return plainObject ? withApi(universal(String(prop)), value) : value;
        }
    });
    const vscode = withApi(universal('vscode'), api);
    const resolveFilename = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        return request === 'vscode' ? 'vscode' : resolveFilename.call(this, request, ...rest);
    };
    require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscode };
    process.on('unhandledRejection', (reason) => record('rejection', { reason: String((reason && reason.stack) || reason) }));

    // What the extension runs through the shell: its background builds, by their command lines.
    const childProcess = require('child_process');
    const spawnProcess = childProcess.spawn;
    childProcess.spawn = function (command, args, ...rest) {
        if (command === '/bin/zsh' && Array.isArray(args) && args[0] === '-c') {
            // With the Xcode it is to run under, when its environment names one.
            const environment = rest[0] && typeof rest[0] === 'object' ? rest[0].env : undefined;
            record('shell', { commandLine: String(args[1]), developerDir: environment ? environment.DEVELOPER_DIR : undefined });
        }
        return spawnProcess.call(this, command, args, ...rest);
    };

    const context = {
        subscriptions: [],
        workspaceState,
        globalState,
        extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) },
        extensionUri: { fsPath: REPO, path: REPO, scheme: 'file' },
        extensionPath: REPO,
        asAbsolutePath: (p) => path.join(REPO, p)
    };

    let languageStandIn;
    if (languageClient) {
        // The in-memory mode's own client library, replaced the way `vscode` is: the stand-in talks to the build
        // server as SourceKit-LSP would and records what it is told.
        const standIn = require('./language-client-stand-in.js')({ record, options: languageClient, repo: REPO, root });
        languageStandIn = standIn;
        const resolveBeforeStandIn = Module._resolveFilename;
        Module._resolveFilename = function (request, ...rest) {
            return request === 'vscode-languageclient/node' ? request : resolveBeforeStandIn.call(this, request, ...rest);
        };
        require.cache['vscode-languageclient/node'] = { id: 'vscode-languageclient/node', filename: 'vscode-languageclient/node', loaded: true, exports: standIn };
    }

    const waitForQuiet = async (quietMs = QUIET_MS) => {
        const started = Date.now();
        while (Date.now() - lastActivity < quietMs && Date.now() - started < MAX_WAIT_MS) {
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    };

    const results = [];
    /**
     * Writes the run's results and ends the process once they are written: stdout is a pipe, which takes 64 KB at
     * once, and a process that exits right after a longer write loses the rest of it (measured: 65,535 of 200,000 bytes).
     */
    let handedOver = false;
    const handOver = (what) => {
        if (handedOver) { return; }
        handedOver = true;
        process.stdout.write(`${JSON.stringify(what)}\n`, () => process.exit(0));
    };
    /** The step under way: where a run stood when it was stopped at its time limit. */
    let underWay;
    const resultOf = (step, firstEvent) => {
        const stepEvents = events.slice(firstEvent);
        return {
            kind: step.kind,
            events: stepEvents.filter((event) => event.type !== 'log'),
            log: stepEvents.filter((event) => event.type === 'log').map((event) => event.line),
            // Log lines and the other events in the one order they came in.
            sequence: stepEvents.map((event) => (event.type === 'log' ? `log: ${event.line}` : event.type === 'language' ? `language: ${event.what}` : event.type)),
            changed: changedFiles(stepStart, hashFiles(root)),
            hashes: hashFiles(root),
            times: fileTimes(root)
        };
    };
    // A run that takes longer than its limit is stopped by the parent, which then takes nothing more from it. So the
    // run ends itself a little earlier: it hands over the steps done, with the unfinished one's events and log, which
    // is what says why, and deactivates the extension, so that no build the extension started outlives the run.
    let stoppedAtLimit = false;
    if (limitMs) {
        setTimeout(() => {
            stoppedAtLimit = true;
            if (underWay) {
                record('threw', { error: `the run was stopped at its time limit during step ${results.length} (${underWay.step.kind})` });
                results.push(resultOf(underWay.step, underWay.firstEvent));
            } else {
                results.push({ kind: 'harness', events: [{ type: 'threw', error: 'the run was stopped at its time limit' }] });
            }
            let extension;
            try { extension = require(path.join(OUT, 'extension.js')); } catch { extension = undefined; }
            Promise.race([
                Promise.resolve().then(() => extension && extension.deactivate()).catch(() => undefined),
                new Promise((resolve) => setTimeout(resolve, 4000))
            ]).then(() => handOver(results));
        }, limitMs);
    }

    (async () => {
        const extension = require(path.join(OUT, 'extension.js'));
        for (const step of steps) {
            const firstEvent = events.length;
            underWay = { step, firstEvent };
            stepStart = hashFiles(root);
            onState = step.onState;
            answers = [...(step.answers || [])];
            inputs = [...(step.inputs || [])];
            notices = [...(step.notices || [])];
            try {
                if (step.kind === 'activate') {
                    extension.activate(context);
                    // An event that arrives while what activation started is still under way.
                    if (step.during) { setTimeout(() => fire(step.during), step.during.afterMs); }
                } else if (step.kind === 'command') {
                    await commands.get(step.id)();
                } else if (step.kind === 'fire') {
                    fire(step);
                } else if (step.kind === 'fires') {
                    // Several events with nothing awaited between them, each after its own delay.
                    for (const event of step.events) {
                        if (event.afterMs) { setTimeout(() => fire(event), event.afterMs); } else { fire(event); }
                    }
                } else if (step.kind === 'extensions') {
                    // Some extensions appear (installed, or enabled) or go, and VS Code tells who listens; with none named it only tells.
                    for (const id of step.appear || []) { missing.delete(id); }
                    for (const id of step.disappear || []) { missing.add(id); }
                    for (const listener of extensionListeners) { listener(); }
                } else if (step.kind === 'swiftFolder') {
                    // The Swift extension takes a folder and tells its listeners one after the other, awaiting each as
                    // its fireEvent does: a listener that waits for a notice's answer shows here as not returned.
                    const folder = swiftFolder(step.add);
                    swift.folders.push(folder);
                    const told = (async () => {
                        for (const observer of swift.observers) { await observer({ folder, operation: 'add', workspace: swiftContext }); }
                    })();
                    const returned = await Promise.race([told.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2000))]);
                    record('swiftFolder', { added: step.add, listeners: swift.observers.size, returned, openNotices });
                } else if (step.kind === 'releaseNotices') {
                    // The user answers the notices that were left open, each as its `releaseWith` says.
                    const released = pendingNotices.splice(0);
                    openNotices -= released.length;
                    for (const notice of released) { notice.resolve(notice.answer); }
                    record('released', { count: released.length });
                } else if (step.kind === 'debug') {
                    setDebugSession(step.active);
                } else if (step.kind === 'prepare') {
                    // SourceKit-LSP asks to prepare, as it does before it type-checks a file: every target, or those named.
                    record('prepare', { sent: Boolean(languageStandIn && languageStandIn.prepareNow(step.targets)) });
                } else if (step.kind === 'front') {
                    // Another file comes to the front, as when the user opens it.
                    bringToFront(step.file);
                    record('front', { file: step.file });
                } else if (step.kind === 'file') {
                    if (step.write) {
                        fs.mkdirSync(path.dirname(joined(step.write)), { recursive: true });
                        fs.writeFileSync(joined(step.write), step.contents || '');
                        if (step.daysAgo) {
                            const then = new Date(Date.now() - step.daysAgo * 24 * 60 * 60 * 1000);
                            fs.utimesSync(joined(step.write), then, then);
                        }
                    }
                    if (step.remove) { fs.rmSync(joined(step.remove), { force: true }); }
                    if (step.exists) {
                        record('exists', { found: step.exists.map((parts) => fs.existsSync(joined(parts))) });
                    }
                    if (step.untilNewer) {
                        // Until a build has rewritten one of the files since the other was saved.
                        const modified = (parts) => { try { return fs.statSync(joined(parts)).mtimeMs; } catch { return undefined; } };
                        const newer = () => {
                            const than = modified(step.untilNewer.than);
                            return than !== undefined && step.untilNewer.files.some((parts) => (modified(parts) || 0) > than);
                        };
                        const deadline = Date.now() + (step.timeoutMs || 60000);
                        while (!newer() && Date.now() < deadline) {
                            await new Promise((resolve) => setTimeout(resolve, 100));
                        }
                        record('newer', { found: newer() });
                    }
                } else if (step.kind === 'processes') {
                    // Not this process nor the one that started it, whose command lines hold the steps.
                    const found = spawnSync('pgrep', ['-f', joined(step.named)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
                        .map(Number).filter((id) => id !== process.pid && id !== process.ppid);
                    record('processes', { count: found.length });
                } else if (step.kind === 'deactivate') {
                    await extension.deactivate();
                } else if (step.kind === 'wait') {
                    // For what the extension does by a timer of its own.
                    await new Promise((resolve) => setTimeout(resolve, step.ms));
                }
                if (step.untilLog) {
                    // The step is done once the line is there: what it started may take longer than the quiet that ends a step.
                    const pattern = new RegExp(step.untilLog);
                    const deadline = Date.now() + (step.timeoutMs || 60000);
                    while (!events.slice(firstEvent).some((event) => event.type === 'log' && pattern.test(event.line)) && Date.now() < deadline) {
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                }
            } catch (error) {
                record('threw', { error: String((error && error.stack) || error) });
            }
            lastActivity = Date.now();
            await waitForQuiet(step.quietMs);
            if (stoppedAtLimit) { return; }
            results.push(resultOf(step, firstEvent));
            underWay = undefined;
        }
        if (stoppedAtLimit) { return; }
        for (const subscription of context.subscriptions) {
            try { if (subscription && typeof subscription.dispose === 'function') { subscription.dispose(); } } catch { /* ignore */ }
        }
        handOver(results);
    })().catch((error) => {
        handOver([{ kind: 'harness', events: [{ type: 'threw', error: String(error.stack || error) }] }]);
    });
}

// ── Parent: one child per run ────────────────────────────────────────────────────────

/**
 * Runs the steps in a child process on the workspace (`{ root, statePath }`) and returns one result per step.
 * `options.environment` is added to the child's environment; `options.languageClient` holds the stand-in client's options;
 * `options.missingExtensions` and `options.globalStatePath` are described at the top of this file.
 */
function runSteps(workspace, steps, options = {}) {
    const child = spawnSync(process.execPath, [__filename, '--child', JSON.stringify({
        ...workspace, steps, languageClient: options.languageClient || {}, missingExtensions: options.missingExtensions, globalStatePath: options.globalStatePath,
        swiftExtension: options.swiftExtension, failingSettings: options.failingSettings,
        // The run ends itself before the limit below, which only holds for a run that can't.
        limitMs: (options.timeoutMs || 240000) - 10000
    })], {
        encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: options.timeoutMs || 240000, env: { ...process.env, ...options.environment }
    });
    const lines = (child.stdout || '').trim().split('\n');
    try {
        return JSON.parse(lines[lines.length - 1]);
    } catch {
        const how = child.error ? `${child.error.code || child.error.message}` : `exit ${child.status}${child.signal ? `, ${child.signal}` : ''}`;
        return [{ kind: 'harness', events: [{ type: 'threw', error: `child produced no result (${how}): ${(child.stderr || '').slice(0, 400)}` }] }];
    }
}

module.exports = { runSteps, hashFiles, fileTimes, changedFiles, SYNC_WATCHERS };

if (require.main === module && process.argv[2] === '--child') {
    runChild(JSON.parse(process.argv[3]));
}
