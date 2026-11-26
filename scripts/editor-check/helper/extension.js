'use strict';
/**
 * Helper extension for scripts/editor-check/run.js. Loaded beside VSXcode in the isolated VS Code window, it takes
 * the runner's orders from the folder VSXCODE_EDITOR_CHECK names, one after another: a list of steps to run, whose
 * results it writes with what each one saw and when; a reload of the window; a reload onto an empty folder in the
 * workspace's place, which ends VSXcode as a closed window does; the uninstall of an extension; the end of VS Code.
 * A reload starts a new extension host, whose helper goes on with the next order. Without that variable it does
 * nothing.
 */
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * What the log files with such a name gained since the scenario began, from each file's size in bytes at its start
 * (`check.logsBefore`; a file it doesn't name is new): the run's one log folder keeps some files across hosts.
 */
function logged(check, test) {
    const files = [];
    const walk = (folder) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const full = path.join(folder, entry.name);
            if (entry.isDirectory()) { walk(full); } else if (test(entry.name)) { files.push(full); }
        }
    };
    walk(check.logs);
    return files.sort().map((file) => {
        const bytes = fs.readFileSync(file);
        return bytes.subarray(Math.min((check.logsBefore || {})[file] || 0, bytes.length)).toString('utf8');
    }).join('\n');
}

async function until(condition, timeoutMs, stepMs = 250) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await condition();
        if (value) { return value; }
        if (Date.now() >= deadline) { return undefined; }
        await sleep(stepMs);
    }
}

const textOf = (value) => (typeof value === 'string' ? value : value && value.value !== undefined ? value.value : JSON.stringify(value));

function filesUnder(folder, relative = '', found = []) {
    for (const entry of fs.readdirSync(path.join(folder, relative), { withFileTypes: true })) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { filesUnder(folder, place, found); } else { found.push(place); }
    }
    return found.sort();
}

/**
 * The SourceKit-LSP processes VSXcode started: children of this extension host whose XDG_DATA_HOME is a build
 * server's folder. The Swift extension's own server, another child, has none.
 */
function vsxcodeServers() {
    return spawnSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).stdout.split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => Number(parts[1]) === process.pid && /sourcekit-lsp$/.test(parts.slice(2).join(' ')))
        .map((parts) => Number(parts[0]))
        .filter((pid) => /XDG_DATA_HOME=\S*vsxcode-bsp-/.test(spawnSync('ps', ['-Eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout));
}

/**
 * The documents the server last asked the client to peek at in this scenario, read from the client library's
 * message trace: the file VS Code keeps for the client's output channel.
 */
function peekedDocuments(check) {
    let trace;
    try { trace = logged(check, (name) => name === check.channel); } catch { return undefined; }
    const at = trace.lastIndexOf("Received request 'workspace/peekDocuments");
    if (at === -1) { return undefined; }
    // The parameters follow the header line as JSON, up to the next line that starts an entry.
    const body = trace.slice(trace.indexOf('\n', at) + 1).split(/\n(?=\d{4}-\d{2}-\d{2} )/)[0].replace(/^Params: /, '');
    try {
        return JSON.parse(body).locations.map((location) => (typeof location === 'string' ? location : location.uri));
    } catch {
        // Still being written.
        return undefined;
    }
}

/** VSXcode's own log in this scenario so far: the file VS Code keeps for its output channel. */
function vsxcodeLog(check) {
    try { return logged(check, (name) => /VSXcode\.log$/.test(name)); } catch { return ''; }
}

/** The editor's URI for a document the server names, as VSXcode's client makes it: Node's URL keeps the query as it is. */
function editorUri(serverUri, scheme) {
    const url = new URL(serverUri);
    return vscode.Uri.from({ scheme, authority: url.host, path: url.pathname, query: url.search.replace(/^\?/, ''), fragment: url.hash.replace(/^#/, '') });
}

async function runSteps(root, check, startedAt) {
    const fileOf = (file) => (path.isAbsolute(file) ? file : path.join(root, file));
    const uriOf = (file) => vscode.Uri.file(fileOf(file));
    /** Where a text first occurs in a file, `offset` characters in. */
    const positionOf = (step) => {
        const lines = fs.readFileSync(fileOf(step.file), 'utf8').split('\n');
        for (let line = 0; line < lines.length; line += 1) {
            const character = lines[line].indexOf(step.find);
            if (character !== -1) { return new vscode.Position(line, character + (step.offset || 0)); }
        }
        throw new Error(`"${step.find}" is not in ${step.file}`);
    };
    const hoversAt = async (step) => (await vscode.commands.executeCommand('vscode.executeHoverProvider', uriOf(step.file), positionOf(step))) || [];

    const results = [];
    // The Swift extension's folder events since the first `swiftFolders` step.
    let swiftFolderEvents;
    const runStep = async (step) => {
        const result = { do: step.do, name: step.name };
        try {
            switch (step.do) {
                case 'command': {
                    // A command of VSXcode's, with the tasks that ended while it ran and their exit codes; `meanwhile`
                    // holds steps to run while the command is under way.
                    const ended = [];
                    const listener = vscode.tasks.onDidEndTaskProcess((event) => ended.push({ name: event.execution.task.name, exitCode: event.exitCode }));
                    try {
                        const running = Promise.resolve(vscode.commands.executeCommand(step.command));
                        for (const other of step.meanwhile || []) { await runStep(other); }
                        await running;
                        // The task's end reaches extensions a moment after the command's own wait for it.
                        await sleep(300);
                    } finally {
                        listener.dispose();
                    }
                    result.tasks = ended;
                    break;
                }
                case 'waitForLog': {
                    // Until VSXcode's log holds the pattern often enough: `count` times, or once.
                    const pattern = new RegExp(step.pattern, 'g');
                    const count = () => (vsxcodeLog(check).match(pattern) || []).length;
                    // `above` names an earlier `logCount` and one of its patterns: one more than it counted.
                    const before = step.above ? ((results.find((entry) => entry.name === step.above.name) || {}).counts || {})[step.above.key] : undefined;
                    const needed = before !== undefined ? before + 1 : (step.count || 1);
                    result.found = Boolean(await until(() => count() >= needed, step.timeoutMs || 60000, 100));
                    result.count = count();
                    break;
                }
                case 'logCount':
                    // How often VSXcode's log holds each pattern right now.
                    result.counts = Object.fromEntries(Object.entries(step.patterns).map(([key, pattern]) => [key, (vsxcodeLog(check).match(new RegExp(pattern, 'g')) || []).length]));
                    break;
                case 'remove':
                    fs.rmSync(fileOf(step.file), { force: true });
                    break;
                case 'buildsSettled': {
                    // Until no background build runs and none has started or ended for `quietMs`. VSXcode takes a file
                    // written within a second after a build's end for one written while the build ran; what the next
                    // steps write is to count as written outside any build.
                    const counts = () => {
                        const text = vsxcodeLog(check);
                        return [(text.match(/background build started/g) || []).length, (text.match(/background build (ended|stopped)/g) || []).length];
                    };
                    let seen = -1;
                    let since = Date.now();
                    result.settled = Boolean(await until(() => {
                        const [started, over] = counts();
                        // While one runs, or when another has started and ended between two looks, the quiet begins anew.
                        if (started !== over || started !== seen) {
                            seen = started;
                            since = Date.now();
                            return false;
                        }
                        return Date.now() - since >= (step.quietMs || 2000);
                    }, step.timeoutMs || 90000, 100));
                    break;
                }
                case 'process':
                    result.pid = process.pid;
                    result.swiftExtension = vscode.extensions.getExtension('swiftlang.swift-vscode') !== undefined;
                    break;
                case 'problems': {
                    // By file name: in a temp folder a build names a file under /var and the editor under /private/var.
                    const read = () => vscode.languages.getDiagnostics().flatMap(([uri, list]) => (path.basename(uri.fsPath) === step.file ? list : []))
                        .map((diagnostic) => ({ line: diagnostic.range.start.line, source: diagnostic.source, severity: diagnostic.severity, message: diagnostic.message.split('\n')[0] }));
                    const enough = (found) => (step.exactly !== undefined ? found.length === step.exactly : found.length >= (step.atLeast || 0));
                    result.matched = Boolean(await until(() => enough(read()), step.timeoutMs || 30000));
                    result.found = read();
                    break;
                }
                case 'loaded':
                    // The extension host's modules, extensions' included, are in one cache; `except` names files a module's folder may hold loaded.
                    result.loaded = step.modules.filter((module) => Object.keys(require.cache).some((file) => file.startsWith(module) && !(step.except || []).includes(file)));
                    break;
                case 'open': {
                    const document = await vscode.workspace.openTextDocument(uriOf(step.file));
                    await vscode.window.showTextDocument(document, { preview: false });
                    result.language = document.languageId;
                    break;
                }
                case 'diagnostics': {
                    const read = () => vscode.languages.getDiagnostics(uriOf(step.file))
                        .map((diagnostic) => ({ line: diagnostic.range.start.line, source: diagnostic.source, message: diagnostic.message.split('\n')[0] }));
                    const matches = (found) => found.length === step.lines.length && found.every((entry) => step.lines.includes(entry.line));
                    result.matched = Boolean(await until(() => matches(read()), step.timeoutMs || 60000));
                    result.found = read();
                    break;
                }
                case 'setting': {
                    // A workspace setting, written as VS Code's settings editor writes it; null removes it.
                    await vscode.workspace.getConfiguration(step.section).update(step.key, step.value === null ? undefined : step.value, vscode.ConfigurationTarget.Workspace);
                    result.written = true;
                    break;
                }
                case 'hover': {
                    let hovers = await hoversAt(step);
                    if (step.atLeast) {
                        hovers = (await until(async () => {
                            const found = await hoversAt(step);
                            return found.length >= step.atLeast ? found : undefined;
                        }, step.timeoutMs || 30000)) || await hoversAt(step);
                    }
                    if (step.exactly !== undefined) {
                        // Until the place has that many results and no more, as once a second server has gone.
                        hovers = (await until(async () => {
                            const found = await hoversAt(step);
                            return found.length === step.exactly ? found : undefined;
                        }, step.timeoutMs || 30000)) || await hoversAt(step);
                    }
                    if (step.contains) {
                        // Until what is shown names that text: the place is found in the file on disk, and the editor's
                        // copy of a file written just now may still be the one before.
                        const shown = (found) => found.map((hover) => hover.contents.map(textOf).join(' ')).join(' || ');
                        hovers = (await until(async () => {
                            const found = await hoversAt(step);
                            return shown(found).includes(step.contains) ? found : undefined;
                        }, step.timeoutMs || 30000)) || await hoversAt(step);
                        result.contained = shown(hovers).includes(step.contains);
                    }
                    result.count = hovers.length;
                    result.text = hovers.map((hover) => hover.contents.map(textOf).join(' ')).join(' || ').replace(/\s+/g, ' ').slice(0, 200);
                    break;
                }
                case 'definition': {
                    const locations = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uriOf(step.file), positionOf(step))) || [];
                    result.count = locations.length;
                    const uri = locations[0] && (locations[0].uri || locations[0].targetUri);
                    if (uri) {
                        const document = await vscode.workspace.openTextDocument(uri);
                        await vscode.window.showTextDocument(document, { preview: false });
                        result.scheme = uri.scheme;
                        result.authority = uri.authority;
                        result.language = document.languageId;
                        result.characters = document.getText().length;
                    }
                    break;
                }
                case 'expandMacro': {
                    const at = positionOf(step);
                    // The action appears once the server has the file's arguments.
                    const action = await until(async () => {
                        const actions = (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', uriOf(step.file), new vscode.Range(at, at))) || [];
                        result.actions = actions.map((entry) => entry.title);
                        return actions.find((entry) => /expand macro/i.test(entry.title) && entry.command);
                    }, step.timeoutMs || 60000, 1000);
                    if (!action) { break; }
                    await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments || []));
                    // The peek view loads the documents it shows, where VS Code draws one: it draws none in a window
                    // that isn't in front, behind a locked screen for one.
                    const expansions = () => vscode.workspace.textDocuments
                        .filter((document) => document.uri.scheme === check.scheme && /macro/.test(document.uri.authority) && document.getText().length > 0)
                        .map((document) => ({ authority: document.uri.authority, characters: document.getText().length }));
                    result.focused = vscode.window.state.focused;
                    await until(() => expansions().length > 0, result.focused ? 15000 : 3000);
                    result.shown = expansions();
                    // Whatever is drawn: the first document the server named has to open with its text.
                    result.named = (await until(() => peekedDocuments(check), 30000, 500)) || [];
                    if (result.named.length > 0) {
                        const document = await vscode.workspace.openTextDocument(editorUri(result.named[0], check.scheme));
                        result.opened = { authority: document.uri.authority, language: document.languageId, characters: document.getText().length, starts: document.getText().slice(0, 40) };
                    }
                    break;
                }
                case 'crashServer': {
                    result.before = vsxcodeServers();
                    if (result.before.length === 1) {
                        process.kill(result.before[0], 'SIGKILL');
                        // The client library starts it again.
                        result.after = (await until(() => {
                            const now = vsxcodeServers();
                            return now.length === 1 && now[0] !== result.before[0] ? now : undefined;
                        }, step.timeoutMs || 30000)) || vsxcodeServers();
                    }
                    break;
                }
                case 'pickDevice': {
                    // The picker resolves only once an item is accepted, so it is started and then driven.
                    const picked = vscode.commands.executeCommand('vsxcode.sidebar.selectSimulator');
                    await sleep(step.waitMs || 12000);
                    // The picker opens on the stored selection. `first` takes its first entry, which is My Mac where the
                    // target builds for the Mac; otherwise the entry after the stored one.
                    await vscode.commands.executeCommand(step.first ? 'quickInput.first' : 'quickInput.next');
                    await vscode.commands.executeCommand('quickInput.accept');
                    result.settled = await Promise.race([
                        picked.then(() => 'resolved', (error) => `failed: ${error}`),
                        sleep(30000).then(() => 'still pending')
                    ]);
                    break;
                }
                case 'pick': {
                    // A command whose quick pick resolves only once an item is accepted: started, then driven. The pick
                    // opens on the current item; `moves` are quick input commands (`first`, `next`, …) before the accept.
                    const picked = vscode.commands.executeCommand(step.command);
                    await sleep(step.waitMs || 12000);
                    for (const move of step.moves || []) { await vscode.commands.executeCommand(`quickInput.${move}`); }
                    await vscode.commands.executeCommand('quickInput.accept');
                    result.settled = await Promise.race([
                        picked.then(() => 'resolved', (error) => `failed: ${error}`),
                        sleep(30000).then(() => 'still pending')
                    ]);
                    break;
                }
                case 'append':
                    fs.appendFileSync(fileOf(step.file), step.text);
                    break;
                case 'write':
                    fs.mkdirSync(path.dirname(fileOf(step.file)), { recursive: true });
                    fs.writeFileSync(fileOf(step.file), step.text);
                    break;
                case 'replace': {
                    const text = fs.readFileSync(fileOf(step.file), 'utf8');
                    if (text.split(step.find).length !== 2) { throw new Error(`"${step.find}" is not in ${step.file} exactly once`); }
                    fs.writeFileSync(fileOf(step.file), text.replace(step.find, () => step.with));
                    break;
                }
                case 'servers':
                    result.servers = vsxcodeServers();
                    break;
                case 'languageServers': {
                    // Every sourcekit-lsp this window's extension host started, by its arguments: the Swift extension's
                    // carries the workspace's swift.buildArguments. With `atLeast`, once that many run.
                    const NAME = '/sourcekit-lsp';
                    const read = () => spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout.split('\n')
                        .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
                        .filter((match) => match && Number(match[2]) === process.pid && new RegExp(`${NAME}( |$)`).test(match[3]))
                        .map((match) => match[3].slice(match[3].indexOf(NAME) + NAME.length).trim());
                    if (step.atLeast) { await until(() => read().length >= step.atLeast, step.timeoutMs || 30000); }
                    if (step.withWorkspaceArguments) {
                        // Until every one carries the workspace's swift.buildArguments as this extension host sees them: a
                        // server the Swift extension restarts for changed arguments replaces the one before a moment later.
                        const wanted = () => {
                            const given = vscode.workspace.getConfiguration('swift').get('buildArguments');
                            return Array.isArray(given) ? given.join(' ') : '';
                        };
                        await until(() => {
                            const found = read();
                            return found.length >= (step.atLeast || 1) && found.every((line) => line.includes(wanted()));
                        }, step.timeoutMs || 30000);
                    }
                    result.servers = read();
                    break;
                }
                case 'swiftFolders': {
                    // The folders the Swift extension holds, by its public API, and every folder event it has fired since
                    // the first step of this kind, which subscribes with a listener that returns at once. With
                    // `awaitEvent`, once an event of that operation for that folder is among them.
                    const extension = vscode.extensions.getExtension('swiftlang.swift-vscode');
                    const context = extension ? await (await extension.activate()).waitForWorkspaceContext() : undefined;
                    if (context && !swiftFolderEvents) {
                        swiftFolderEvents = [];
                        context.onDidChangeFolders((event) => {
                            swiftFolderEvents.push({ operation: String(event.operation), folder: event.folder ? event.folder.relativePath : null, at: Date.now() - startedAt });
                        });
                    }
                    if (step.awaitEvent && swiftFolderEvents) {
                        const wanted = (event) => event.operation === step.awaitEvent.operation && event.folder === step.awaitEvent.folder;
                        await until(() => swiftFolderEvents.some(wanted), step.timeoutMs || 10000, 100);
                    }
                    result.held = context ? context.folders.map((folder) => folder.relativePath) : null;
                    result.events = swiftFolderEvents ? [...swiftFolderEvents] : null;
                    break;
                }
                case 'acceptNotice':
                    // Presses the first button of the notice in front; VS Code offers no way to press another. The two
                    // commands follow each other at once: with 0.4 s between them, a press made just after the Swift
                    // extension's `focus` event did nothing (the keyboard focus had left the notice again).
                    await vscode.commands.executeCommand('notifications.focusToasts');
                    await vscode.commands.executeCommand('notification.acceptPrimaryAction');
                    break;
                case 'waitForFile':
                    result.found = Boolean(await until(() => fs.existsSync(fileOf(step.file)), step.timeoutMs || 90000));
                    break;
                case 'wait':
                    await sleep(step.ms);
                    break;
                case 'files':
                    result.files = filesUnder(root);
                    break;
                default:
                    result.error = `unknown step ${step.do}`;
            }
        } catch (error) {
            result.error = String((error && error.stack) || error);
        }
        // Since this helper was activated, which is when the window's extensions start.
        result.at = Date.now() - startedAt;
        results.push(result);
    };
    for (const step of check.steps) { await runStep(step); }
    return results;
}

/**
 * Takes the runner's orders one after another: `<control>/orders/<n>.json`, each written whole and answered in the
 * file it names. The number of the next one is kept in `<control>/next`, so that the extension host a reload starts
 * goes on where the one before it stopped. An answer names this extension host's process and, for an order with
 * `watch`, whether that extension is active in it.
 */
async function serve(control, root, startedAt) {
    const nextFile = path.join(control, 'next');
    for (;;) {
        const number = fs.existsSync(nextFile) ? Number(fs.readFileSync(nextFile, 'utf8')) : 1;
        const file = path.join(control, 'orders', `${number}.json`);
        while (!fs.existsSync(file)) { await sleep(50); }
        const order = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(nextFile, String(number + 1));
        // Written whole, then renamed: the runner reads it as soon as it exists.
        const answer = (value) => {
            const watched = order.watch ? vscode.extensions.getExtension(order.watch) : undefined;
            const told = { host: process.pid, ...(order.watch ? { active: Boolean(watched && watched.isActive) } : {}), ...value };
            fs.writeFileSync(`${order.answer}.part`, JSON.stringify(told, null, 2));
            fs.renameSync(`${order.answer}.part`, order.answer);
        };
        try {
            if (order.do === 'steps') {
                const results = await runSteps(root, order, startedAt).then(
                    (found) => found,
                    (error) => [{ do: 'run', error: String((error && error.stack) || error) }]
                );
                answer({ results });
            } else if (order.do === 'park') {
                // The swap comes before the reload: VS Code starts the next extension host without waiting for this
                // one. No editor stays open, since a restored one would bring its language's extensions up.
                await vscode.commands.executeCommand('workbench.action.closeAllEditors');
                fs.renameSync(root, order.held);
                fs.mkdirSync(root);
                answer({});
                void vscode.commands.executeCommand('workbench.action.reloadWindow');
                return;
            } else if (order.do === 'reload') {
                answer({});
                void vscode.commands.executeCommand('workbench.action.reloadWindow');
                return;
            } else if (order.do === 'uninstall') {
                // Gone already after a new launch: the uninstall holds for the extensions folder.
                const there = vscode.extensions.getExtension(order.id) !== undefined;
                if (there) { await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', order.id); }
                answer({ there });
            } else if (order.do === 'quit') {
                answer({});
                void vscode.commands.executeCommand('workbench.action.quit');
                return;
            } else {
                // `hello`: the answer says that this extension host is up, and which process it is.
                answer({});
            }
        } catch (error) {
            answer({ error: String((error && error.stack) || error) });
        }
    }
}

function activate() {
    const startedAt = Date.now();
    const control = process.env.VSXCODE_EDITOR_CHECK;
    const root = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri.fsPath;
    if (!control || !root) { return; }
    void serve(control, root, startedAt);
}

module.exports = { activate, deactivate() {} };
