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
 * extension's `deactivate` (with `asHost`, in VS Code's order: the subscriptions disposed at once without waiting for
 * it, `rejection` or `deactivate timeout` recorded when it rejects or outlasts 5 s; a disposed output channel throws on
 * every write, as VS Code's does, and records `channel closed`); `noWait` on a `command`, `deactivate` or `tests`
 * (`resolve`) step goes on to the next step at once and records `command done`, `deactivated` or `tests done` when it
 * ends; a `client` step releases the stand-in's held start or stop (`release: 'start' | 'stop'`) or has the library give
 * up on its server (`giveUp`); `untilLanguage` waits for an event of the stand-in's (`start held`, `stop held`);
 * `untilLog` on a step waits for a log line before the
 * step is taken for done, and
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
 * An `extensions` step makes extensions appear (`appear`) or go (`disappear`), and tells VS Code's listeners.
 *
 * `dirtyDocuments` gives the window that many open documents with unsaved changes, and `userSettings` user-level
 * values of settings (what `get` falls back to and `inspect` gives as `globalValue`). `workbench.action.reloadWindow`
 * is recorded among the commands.
 *
 * What the extension runs through the shell (`/bin/zsh -c`, or `-f -c` as the editor's builds are run) is recorded with its
 * command line and the `DEVELOPER_DIR` of its environment, as `shell` events.
 *
 * `onState: { key, fire }` on a step delivers the watcher event `fire` at the moment the extension stores that key of
 * the workspace state during the step, once: an event that arrives between a stored value and what follows it.
 *
 * The Testing view: `vscode.tests.createTestController` gives a controller whose tree is recorded as a `tests` event
 * (each item's id and label, depth first) every time its root is replaced, and whose runs record a `test-run` event per
 * state they set, with its time. A `tests` step can set the stand-in's answer to `workspace/tests` (`answer`), have the
 * stand-in send `workspace/tests/refresh` (`refresh`), press the view's refresh button (`button`), resolve the root as
 * VS Code does when the view shows it (`resolve`), and run the Run profile on items by id (`run`), with a refresh sent
 * `refreshAfterMs` into the run. `resolveTestsAfterMs` on an `activate` step resolves the root that long after
 * `activate()` was called. With `languageClient.testRunOutput: { lines, ms }`, the shell command of a test run (one that
 * runs `xcodebuild` with `test` or `test-without-building`) prints those lines over that time instead of running: no
 * xcodebuild, no simulator, no window; with `linesMs` the lines come in that first part of the time. With `stream` (a
 * recorded result stream's text) it also writes that text, in
 * `streamSteps` steps over the same time, to the file the command names after `-resultStreamPath`, as xcodebuild writes
 * its stream; each step is recorded (`stream step`), and the answered process's exit (`answered exit`). An item added to
 * the tree during a run is recorded (`test item added`), and a failure's messages with the line each is placed at.
 * With `languageClient.editorBuildOutput: [{ lines, exitCode }, …]`, each of the editor's builds (a command line holding
 * `VSXCODE_EDITOR_BUILD=YES`) prints the next answer's lines and ends with its exit code instead of running, in turn;
 * one past the last answer prints a line that says so and ends with exit 1.
 *
 * Settings: `getConfiguration(…).get` gives the value the fixture's `.vscode/settings.json` holds, else the fallback;
 * an `update` is recorded with its value, or as a removal, with its target (`workspace`, `user` or `folder`), with
 * whether the workspace root held a `Package.swift` at that moment (`manifest`) and whether that file carried
 * VSXcode's marker line (`managed`). It is never written, except with `persistSettings`: then an update for the
 * workspace lands in `.vscode/settings.json`, as VS Code's does, so the next step and the next run read it.
 * `failingSettings` names the settings whose update is refused in VS Code's words.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
/** The settings VSXcode may write at user level: those of VSXcode as a whole. */
const USER_LEVEL_SETTINGS = ['terminal.integrated.commandsToSkipShell'];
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

function runChild({ root, statePath, steps, languageClient, missingExtensions, globalStatePath, failingSettings, persistSettings, dirtyDocuments, userSettings, isTrusted, limitMs }) {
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
    // Extensions that are not there, and who wants to hear when that changes.
    const missing = new Set(missingExtensions || []);
    const extensionListeners = [];
    const failing = new Set(failingSettings || []);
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
    const fire = ({ write, remove, removeTree, rename, glob, event, relative }) => {
        // A folder renamed on disk, as a rename or a move leaves it; the events for it are fired by the step's `events`.
        if (rename) { fs.renameSync(path.join(root, rename.from), path.join(root, rename.to)); }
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
        cursor: undefined,
        workspace: {
            isTrusted: isTrusted !== false,
            workspaceFolders: [{ uri: { fsPath: root, path: root, scheme: 'file' }, name: path.basename(root), index: 0 }],
            workspaceFile: undefined,
            // `dirtyDocuments` open documents with unsaved changes; none otherwise.
            textDocuments: Array.from({ length: dirtyDocuments || 0 }, (_, index) => {
                const fsPath = path.join(root, `Unsaved${index}.swift`);
                return { isDirty: true, uri: { fsPath, path: fsPath, scheme: 'file' }, fileName: fsPath, languageId: 'swift' };
            }),
            getConfiguration: (section) => ({
                get: (key, fallback) => {
                    const value = readSettings()[`${section}.${key}`] ?? (userSettings || {})[`${section}.${key}`];
                    return value === undefined ? fallback : value;
                },
                has: () => false,
                // `userSettings` holds the user-level values a scenario gives; none otherwise.
                inspect: (key) => ({ key: `${section}.${key}`, globalValue: (userSettings || {})[`${section}.${key}`], workspaceValue: readSettings()[`${section}.${key}`] }),
                update: async (key, value, target) => {
                    const setting = `${section}.${key}`;
                    if (failing.has(setting)) {
                        throw new Error('Unable to write into workspace settings. Please open the workspace settings to correct errors/warnings in the file and try again.');
                    }
                    // VS Code's ConfigurationTarget: Global (1, or true), Workspace (2, or false), WorkspaceFolder (3).
                    const scope = target === 1 || target === true ? 'user' : target === 3 ? 'folder' : 'workspace';
                    if (persistSettings && scope === 'workspace') {
                        const file = path.join(root, '.vscode', 'settings.json');
                        const settings = readSettings();
                        if (value === undefined) { delete settings[setting]; } else { settings[setting] = value; }
                        fs.mkdirSync(path.dirname(file), { recursive: true });
                        fs.writeFileSync(file, JSON.stringify(settings, null, 4));
                    }
                    // With whether the root held a Package.swift then, and whose: some settings have to be there before
                    // the generated one appears, also where it takes the place of a manifest VSXcode did not write.
                    record('setting', { key: setting, ...(value === undefined ? { removed: true } : { value }), target: scope, ...rootManifestNow() });
                    // Only VSXcode-wide settings may go to user level: any other user-level write fails the scenario.
                    if (scope === 'user' && !USER_LEVEL_SETTINGS.includes(setting)) {
                        record('threw', { error: `a user-level setting VSXcode may not write: ${setting}` });
                    }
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
            // As VS Code's: a channel that was disposed throws on every write (extensionHostProcess.js, 1.145.2).
            createOutputChannel: (name) => {
                let closed = false;
                const write = () => { if (closed) { throw new Error('Channel has been closed'); } };
                return {
                    appendLine: (line) => { write(); record('log', { line: String(line) }); },
                    append: write,
                    show() {},
                    clear() {},
                    dispose() {
                        if (!closed) {
                            closed = true;
                            record('channel closed', { name: String(name) });
                        }
                    }
                };
            },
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
                if (/^(extension\.open$|workbench\.extensions\.|swift\.restartLSPServer$|workbench\.action\.reloadWindow$)/.test(String(id))) { record('command', { id: String(id), args }); }
                // The two commands of VSXcode's own that a button of its warning runs are run, and recorded.
                if (/^vsxcode\.(restartLanguageServer|createFromXcodeproj)$/.test(String(id)) && commands.has(String(id))) {
                    record('command', { id: String(id), args });
                    return commands.get(String(id))(...args);
                }
                return undefined;
            }
        },
        extensions: {
            getExtension: (id) => (missing.has(id) ? undefined : universal(`extension ${id}`)),
            onDidChange: (listener) => { extensionListeners.push(listener); return disposable; }
        },
        env: {
            clipboard: {
                writeText: async (text) => { record('clipboard', { text: String(text) }); }
            }
        },
        Uri: {
            file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }),
            parse: (s) => ({ fsPath: s, path: s, scheme: String(s).split(':')[0], toString: () => s })
        },
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 }
    };
    // The Testing view's controller: its tree is recorded whenever its root is replaced, and its runs' states as they come.
    let testController;
    const outlineOf = (collection, into = []) => {
        for (const [, item] of collection) {
            into.push(`${item.id} | ${item.label}`);
            outlineOf(item.children, into);
        }
        return into;
    };
    const testCollection = (owner) => {
        const map = new Map();
        const collection = {
            get size() { return map.size; },
            replace(items) {
                map.clear();
                for (const item of items) { map.set(item.id, item); item.parent = owner; }
                if (!owner) { record('tests', { tree: outlineOf(collection), at: Date.now() }); }
            },
            add(item) {
                map.set(item.id, item);
                item.parent = owner;
                record('test item added', { id: item.id, label: item.label, parent: owner ? owner.id : undefined, at: Date.now() });
            },
            delete(id) { map.delete(id); },
            get(id) { return map.get(id); },
            forEach(callback) { for (const item of [...map.values()]) { callback(item, collection); } },
            [Symbol.iterator]() { return [...map.entries()][Symbol.iterator](); }
        };
        return collection;
    };
    api.tests = {
        createTestController: (id, label) => {
            const profiles = new Map();
            testController = {
                id,
                label,
                items: testCollection(undefined),
                createTestItem: (itemId, itemLabel, uri) => {
                    const item = { id: itemId, label: itemLabel, uri, range: undefined };
                    item.children = testCollection(item);
                    return item;
                },
                createRunProfile: (profileLabel, kind, handler) => {
                    const profile = { label: profileLabel, kind, handler };
                    profiles.set(profileLabel, profile);
                    return profile;
                },
                createTestRun: () => {
                    const state = (what) => (item) => record('test-run', { what, id: item && item.id, at: Date.now() });
                    const messagesOf = (messages) => (Array.isArray(messages) ? messages : [messages]).filter(Boolean).map((message) => ({
                        text: String(message.message),
                        file: message.location && message.location.uri ? message.location.uri.fsPath : undefined,
                        line: message.location && message.location.range ? message.location.range.line : undefined
                    }));
                    return {
                        enqueued: state('enqueued'), started: state('started'), passed: state('passed'),
                        failed: (item, messages) => record('test-run', { what: 'failed', id: item && item.id, at: Date.now(), messages: messagesOf(messages) }),
                        skipped: state('skipped'), errored: state('errored'), appendOutput: () => undefined, addCoverage: () => undefined,
                        end: () => record('test-run', { what: 'end', at: Date.now() })
                    };
                },
                profiles,
                dispose: () => undefined
            };
            return testController;
        }
    };
    api.TestRunProfileKind = { Run: 1, Debug: 2, Coverage: 3 };
    // A test's message and where it is placed, read back by the run's record; anything else they are asked for is the
    // catch-all's, as before.
    const keeping = (name, fields) => class {
        constructor(...values) {
            fields.forEach((field, index) => { this[field] = values[index]; });
            return new Proxy(this, { get: (target, prop) => (prop in target ? target[prop] : universal(`${name}.${String(prop)}`)) });
        }
    };
    api.TestMessage = keeping('TestMessage', ['message']);
    api.Location = keeping('Location', ['uri', 'range']);
    api.Position = keeping('Position', ['line', 'character']);
    /** Resolves the Testing view's root as VS Code does when the view shows it, recording when that was asked and when it settled. */
    const resolveTests = async () => {
        record('tests resolve', { at: Date.now() });
        await testController.resolveHandler(undefined);
        record('tests resolved', { at: Date.now() });
    };
    const testItem = (id) => {
        const find = (collection) => {
            for (const [, item] of collection) {
                if (item.id === id) { return item; }
                const found = find(item.children);
                if (found) { return found; }
            }
            return undefined;
        };
        return find(testController.items);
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
    const answeredTestRun = languageClient && languageClient.testRunOutput;
    const answeredBuildForTesting = languageClient && languageClient.buildForTestingOutput;
    const editorBuildAnswers = languageClient && Array.isArray(languageClient.editorBuildOutput) ? [...languageClient.editorBuildOutput] : undefined;
    childProcess.spawn = function (command, args, ...rest) {
        // `-c` anywhere among the options: VSXcode's own background commands run `zsh -f -c`, the tasks `zsh -c`.
        const at = command === '/bin/zsh' && Array.isArray(args) ? args.indexOf('-c') : -1;
        if (at >= 0) {
            const line = String(args[at + 1]);
            // With the Xcode it is to run under, when its environment names one.
            const environment = rest[0] && typeof rest[0] === 'object' ? rest[0].env : undefined;
            record('shell', { commandLine: line, developerDir: environment ? environment.DEVELOPER_DIR : undefined });
            if (editorBuildAnswers && /\bVSXCODE_EDITOR_BUILD=YES\b/.test(line)) {
                // An editor build answered by the check: its lines, then its exit code; nothing is built.
                const answer = editorBuildAnswers.shift() || { lines: ['xcodebuild: error: the check gave this build no answer'], exitCode: 1 };
                const script = [...answer.lines.map((text) => `printf '%s\\n' '${text.replace(/'/g, "'\\''")}'`), `exit ${answer.exitCode}`].join('; ');
                return spawnProcess.call(this, '/bin/sh', ['-c', script], ...rest);
            }
            if (answeredBuildForTesting && /\bxcodebuild\b/.test(line) && /\sbuild-for-testing(\s|$)/.test(line)) {
                const ms = answeredBuildForTesting.ms || 0;
                const waitCmd = answeredBuildForTesting.childMarker
                    ? `${process.execPath} -e '/* ${answeredBuildForTesting.childMarker} */ setTimeout(() => {}, ${Math.max(100, ms)})'`
                    : (ms > 0 ? `sleep ${(ms / 1000).toFixed(3)}` : undefined);
                const script = [
                    ...(answeredBuildForTesting.lines || []).map((text) => `printf '%s\\n' '${text.replace(/'/g, "'\\''")}'`),
                    ...(waitCmd ? [waitCmd] : []),
                    `exit ${answeredBuildForTesting.exitCode ?? 0}`
                ].join('; ');
                return spawnProcess.call(this, '/bin/sh', ['-c', script], ...rest);
            }
            if (answeredTestRun && /\bxcodebuild\b/.test(line) && /\s(test|test-without-building)(\s|$)/.test(line)) {
                // A test run answered by recorded console lines over the given time: nothing boots, builds or opens a window.
                // The console's lines over `linesMs` (all the run's time unless given), and the process lives the run's whole time.
                const linesMs = Math.min(answeredTestRun.linesMs || answeredTestRun.ms, answeredTestRun.ms);
                const pause = (linesMs / 1000 / Math.max(1, answeredTestRun.lines.length)).toFixed(3);
                const remainder = ((answeredTestRun.ms - linesMs) / 1000).toFixed(3);
                const bundlePath = (/-resultBundlePath '([^']+)'/.exec(line) || [])[1];
                if (answeredTestRun.createBundle && bundlePath) {
                    fs.mkdirSync(bundlePath, { recursive: true });
                }
                const holdCmd = answeredTestRun.childMarker
                    ? `${process.execPath} -e '/* ${answeredTestRun.childMarker} */ setTimeout(() => {}, ${Math.max(100, answeredTestRun.ms)})'`
                    : `sleep ${remainder}`;
                const script = [
                    ...answeredTestRun.lines.map((line) => `printf '%s\\n' '${line.replace(/'/g, "'\\''")}'; sleep ${pause}`),
                    holdCmd,
                    ...(answeredTestRun.exitCode !== undefined ? [`exit ${answeredTestRun.exitCode}`] : [])
                ].join('; ');
                // The recorded stream, written in steps over the run's time to the file the command names, as xcodebuild does.
                const streamPath = (/-resultStreamPath '([^']+)'/.exec(line) || [])[1];
                if (answeredTestRun.stream && streamPath) {
                    const steps = answeredTestRun.streamSteps || 6;
                    const size = Math.ceil(answeredTestRun.stream.length / steps);
                    for (let step = 0; step < steps; step++) {
                        setTimeout(() => {
                            try {
                                fs.appendFileSync(streamPath, answeredTestRun.stream.slice(step * size, (step + 1) * size));
                                record('stream step', { step: step + 1, of: steps, at: Date.now() });
                            } catch (error) {
                                record('stream step', { step: step + 1, of: steps, error: String(error), at: Date.now() });
                            }
                        }, Math.round((answeredTestRun.ms * (step + 1)) / (steps + 1)));
                    }
                }
                const answered = spawnProcess.call(this, '/bin/sh', ['-c', script], ...rest);
                answered.on('exit', () => record('answered exit', { at: Date.now() }));
                return answered;
            }
        }
        return spawnProcess.call(this, command, args, ...rest);
    };
    if (languageClient && (languageClient.xcresultJson !== undefined || languageClient.interPhaseDelayMs !== undefined || languageClient.stubSimulatorUI)) {
        const util = require('util');
        const origExecFile = childProcess.execFile;
        const origPromisified = origExecFile[util.promisify.custom] || util.promisify(origExecFile);
        const matchIntercept = (file, args) => {
            const list = Array.isArray(args) ? args : [];
            if (languageClient.xcresultJson !== undefined && file === 'xcrun' && list[0] === 'xcresulttool') {
                const pathIdx = list.indexOf('--path');
                record('xcresulttool', { path: pathIdx >= 0 ? list[pathIdx + 1] : undefined });
                return async () => ({ stdout: JSON.stringify(languageClient.xcresultJson), stderr: '' });
            }
            if (languageClient.interPhaseDelayMs !== undefined && file === 'xcrun' && list[0] === 'simctl' && list[1] === 'boot') {
                record('simctl boot', { udid: list[2] });
                return async () => {
                    await new Promise((resolve) => setTimeout(resolve, languageClient.interPhaseDelayMs));
                    return { stdout: '', stderr: '' };
                };
            }
            if ((languageClient.interPhaseDelayMs !== undefined || languageClient.stubSimulatorUI) && (file === 'open' || file === 'ps')) {
                return async () => ({ stdout: '', stderr: '' });
            }
            return undefined;
        };
        const stubExecFile = function (file, args, options, callback) {
            let argList = args;
            let cb = callback;
            if (typeof args === 'function') { cb = args; argList = []; }
            else if (typeof options === 'function') { cb = options; }
            const handler = matchIntercept(file, argList);
            if (!handler) {
                return origExecFile.apply(this, arguments);
            }
            handler().then(
                (res) => { if (typeof cb === 'function') { cb(null, res.stdout, res.stderr); } },
                (err) => { if (typeof cb === 'function') { cb(err, '', ''); } }
            );
            return {};
        };
        stubExecFile[util.promisify.custom] = function (file, args, options) {
            const handler = matchIntercept(file, args);
            return handler ? handler() : origPromisified.call(this, file, args, options);
        };
        childProcess.execFile = stubExecFile;
    }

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
                    // The Testing view showing as the window opens: VS Code resolves its root that early.
                    if (step.resolveTestsAfterMs !== undefined) { setTimeout(() => { void resolveTests(); }, step.resolveTestsAfterMs); }
                } else if (step.kind === 'command') {
                    const done = Promise.resolve(commands.get(step.id)());
                    if (step.noWait) {
                        // The next step runs while the command is under way; its end is recorded.
                        done.then(() => record('command done', { id: step.id }), (error) => record('command done', { id: step.id, error: String(error) }));
                    } else {
                        await done;
                    }
                } else if (step.kind === 'client') {
                    // The stand-in's held start or stop goes on, or the library gives up on its server.
                    const acted = !languageStandIn ? false
                        : step.release === 'start' ? languageStandIn.releaseStart()
                            : step.release === 'stop' ? languageStandIn.releaseStop()
                                : step.giveUp ? languageStandIn.giveUp() : false;
                    record('client', { release: step.release, giveUp: Boolean(step.giveUp), acted });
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
                        // Until one of the files has been written since the other was.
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
                    if (step.asHost) {
                        // VS Code's order (extensionHostProcess.js, 1.145.2): subscriptions disposed at once, deactivate() raced against 5 s.
                        const deactivated = Promise.resolve(extension.deactivate());
                        for (const subscription of context.subscriptions.splice(0)) {
                            try { if (subscription && typeof subscription.dispose === 'function') { subscription.dispose(); } } catch { /* as VS Code: logged, not thrown */ }
                        }
                        let timer;
                        const outcome = await Promise.race([
                            deactivated.then(() => 'resolved', (error) => {
                                record('rejection', { error: String((error && error.stack) || error) });
                                return 'rejected';
                            }),
                            new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000); })
                        ]);
                        clearTimeout(timer);
                        if (outcome === 'timeout') { record('deactivate timeout', {}); }
                    } else if (step.noWait) {
                        Promise.resolve(extension.deactivate()).then(() => record('deactivated', {}), (error) => record('deactivated', { error: String(error) }));
                    } else {
                        await extension.deactivate();
                    }
                } else if (step.kind === 'wait') {
                    // For what the extension does by a timer of its own.
                    await new Promise((resolve) => setTimeout(resolve, step.ms));
                } else if (step.kind === 'tests') {
                    const refreshTests = () => record('tests refresh', { sent: Boolean(languageStandIn && languageStandIn.refreshTestsNow()), at: Date.now() });
                    if (step.answer !== undefined && languageStandIn) { languageStandIn.setWorkspaceTests(step.answer); }
                    if (step.refresh) { refreshTests(); }
                    if (step.button) { await testController.refreshHandler(); }
                    if (step.resolve) {
                        if (step.noWait) {
                            resolveTests().then(() => record('tests done', {}), (error) => record('tests done', { error: String(error) }));
                        } else {
                            await resolveTests();
                        }
                    }
                    if (step.run) {
                        const profile = testController.profiles.get(step.profile || 'Run');
                        if (step.refreshAfterMs !== undefined) { setTimeout(refreshTests, step.refreshAfterMs); }
                        const token = { isCancellationRequested: Boolean(step.preCancelled), onCancellationRequested: () => disposable };
                        const running = Promise.resolve(profile.handler({ include: step.run.map(testItem), exclude: undefined }, token));
                        if (step.noWait) {
                            running.then(() => record('tests run done', {}), (error) => record('tests run done', { error: String(error) }));
                        } else {
                            await running;
                        }
                    }
                }
                if (step.untilLog) {
                    // The step is done once the line is there: what it started may take longer than the quiet that ends a step.
                    const pattern = new RegExp(step.untilLog);
                    const deadline = Date.now() + (step.timeoutMs || 60000);
                    while (!events.slice(firstEvent).some((event) => event.type === 'log' && pattern.test(event.line)) && Date.now() < deadline) {
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                }
                if (step.untilLanguage) {
                    // The same for an event of the stand-in's (`start held`, `stop held`): a held start logs nothing.
                    const deadline = Date.now() + (step.timeoutMs || 60000);
                    while (!events.slice(firstEvent).some((event) => event.type === 'language' && event.what === step.untilLanguage) && Date.now() < deadline) {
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
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-harness-agent-'));
    const ownsSocketsDir = !(options.environment && options.environment.VSXCODE_SOCKETS_DIR);
    const socketsDir = ownsSocketsDir ? path.join(isolatedRoot, 'sockets') : options.environment.VSXCODE_SOCKETS_DIR;
    const formatDir = (options.environment && options.environment.VSXCODE_FORMAT_DIR) || path.join(isolatedRoot, 'format');
    const binDir = (options.environment && options.environment.VSXCODE_BIN_DIR) || path.join(isolatedRoot, 'bin');
    try {
        const child = spawnSync(process.execPath, [__filename, '--child', JSON.stringify({
            ...workspace, steps, languageClient: options.languageClient || {}, missingExtensions: options.missingExtensions, globalStatePath: options.globalStatePath,
            failingSettings: options.failingSettings, persistSettings: options.persistSettings,
            dirtyDocuments: options.dirtyDocuments, userSettings: options.userSettings,
            isTrusted: options.isTrusted,
            // The run ends itself before the limit below, which only holds for a run that can't.
            limitMs: (options.timeoutMs || 240000) - 10000
        })], {
            encoding: 'utf8',
            maxBuffer: 256 * 1024 * 1024,
            timeout: options.timeoutMs || 240000,
            env: {
                ...process.env,
                VSXCODE_SOCKETS_DIR: socketsDir,
                VSXCODE_FORMAT_DIR: formatDir,
                VSXCODE_BIN_DIR: binDir,
                ...options.environment
            }
        });
        const lines = (child.stdout || '').trim().split('\n');
        try {
            return JSON.parse(lines[lines.length - 1]);
        } catch {
            const how = child.error ? `${child.error.code || child.error.message}` : `exit ${child.status}${child.signal ? `, ${child.signal}` : ''}`;
            return [{ kind: 'harness', events: [{ type: 'threw', error: `child produced no result (${how}): ${(child.stderr || '').slice(0, 400)}` }] }];
        }
    } finally {
        try {
            if (ownsSocketsDir && fs.existsSync(socketsDir)) {
                for (const entry of fs.readdirSync(socketsDir)) {
                    if (!entry.endsWith('.json')) { continue; }
                    try {
                        const data = JSON.parse(fs.readFileSync(path.join(socketsDir, entry), 'utf8'));
                        if (typeof data.socketPath === 'string' && path.basename(path.dirname(data.socketPath)).startsWith('vsxcode-mcp-')) {
                            fs.rmSync(path.dirname(data.socketPath), { recursive: true, force: true });
                        }
                    } catch { /* ignore */ }
                }
            }
        } catch { /* ignore */ }
        fs.rmSync(isolatedRoot, { recursive: true, force: true });
    }
}

module.exports = { runSteps, hashFiles, fileTimes, changedFiles, SYNC_WATCHERS };

if (require.main === module && process.argv[2] === '--child') {
    runChild(JSON.parse(process.argv[3]));
}
