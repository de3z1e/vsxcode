#!/usr/bin/env node
/**
 * Editor check: what does the extension do in a real VS Code window?
 *
 * It drives an isolated VS Code: a profile and an extensions folder of its own under the system temp folder (a
 * profile path has to be short, since VS Code binds a socket in it), the Swift extension and LLDB DAP copied in from
 * the user's extensions folder, and two development extensions, VSXcode from this repository and a small helper
 * (scripts/editor-check/helper) that runs a list of steps and writes what it saw. The user's own profile and
 * extensions are never touched. The workspace is a temp copy of the one-target fixture
 * (scripts/fixtures/build-server/) with an Objective-C file and a file using a macro added, in a folder whose name
 * holds glob characters.
 *
 * With VSXCODE_IN_MEMORY=1 it checks the in-memory mode, in four windows on one profile:
 *  - A first open, with the client library's message trace on (every message VSXcode's SourceKit-LSP client sends
 *    and receives, in the file VS Code keeps for the client's output channel). The probe file gets the simulator
 *    branch's error and one hover result; go-to-definition on an SDK type opens a generated interface under
 *    VSXcode's own URI scheme; an Objective-C file gets hover; nothing about a file outside the folder is sent to
 *    the server; Expand Macro makes the server name its expansions, which open with their text; a file using a
 *    Core Data entity is type-checked against the class momc generates; a compilation condition added in the
 *    project file moves an error to the other branch of an `#if`, and a file created in the synchronized folder
 *    is served, with the same server process; a killed server comes back and answers again; a project-file change
 *    and a device pick refresh the build graph and write nothing; the workspace folder gets no Package.swift, .build
 *    or settings file; closing the window ends SourceKit-LSP and removes the build server's folder; the index is
 *    kept under ~/Library/Developer/VSCode/Index.
 *  - A reopen, where the selection is already stored and the server starts beside the workspace setup.
 *  - Two windows with an `xcrun` of the check's own first on the PATH, which changes only the lookup of
 *    sourcekit-lsp: none to find, then one that exits at once. Each opens the folder with nothing generated in it;
 *    VSXcode must say why and go back to the generated package.
 * Without the variable it checks that a window gets what the released extension gives, the generated Package.swift
 * and the swift.buildArguments block, and loads none of the in-memory mode's code.
 *
 * Usage: npm run test:editor                         package mode
 *        VSXCODE_IN_MEMORY=1 npm run test:editor     in-memory mode
 * Needs VS Code's `code` launcher, the Swift extension and LLDB DAP installed, and a full Xcode with Swift 6.4 or
 * later. VS Code windows open while it runs; leave them alone. VS Code draws no peek view in a window that isn't in
 * front (behind a locked screen, say): the check then says so and skips that one look at the view.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(REPO, 'scripts', 'fixtures', 'build-server');
const HELPER = path.join(__dirname, 'helper');
const IN_MEMORY = process.env.VSXCODE_IN_MEMORY === '1';
const REQUIRED_EXTENSIONS = ['swiftlang.swift-vscode', 'llvm-vs-code-extensions.lldb-dap'];
const manifest = require(path.join(REPO, 'package.json'));
const EXTENSION_ID = `${manifest.publisher}.${manifest.name}`;
/** VSXcode's SourceKit-LSP client: its id (the settings prefix of its trace), its channel's file, its URI scheme. */
const CLIENT_ID = 'vsxcode.sourcekit-lsp';
const CHANNEL_FILE = 'VSXcode SourceKit-LSP.log';
const EDITOR_SCHEME = 'vsxcode-sourcekit-lsp';
const SERVER_SCHEME = 'sourcekit-lsp';
/** A folder name with the characters a glob gives meaning to: the client's selector must take it literally. */
const WORKSPACE_NAME = 'work [a]{b}*c';
const GENERATED = ['Package.swift', 'Package.resolved', '.build', '.vscode'];
/** What only the in-memory mode needs: the client module, the build server and graph, and the two libraries. */
const IN_MEMORY_MODULES = [
    path.join(REPO, 'out', 'providers', 'languageClient.js'),
    path.join(REPO, 'out', 'buildServer') + path.sep,
    path.join(REPO, 'node_modules', 'vscode-jsonrpc') + path.sep,
    path.join(REPO, 'node_modules', 'vscode-languageclient') + path.sep
];

const EXTRA_FILES = {
    'One/Legacy.h': '#import <Foundation/Foundation.h>\n\n@interface Legacy : NSObject\n- (NSString *)shout:(NSString *)text;\n@end\n',
    'One/Legacy.m': '#import "Legacy.h"\n\n@implementation Legacy\n- (NSString *)shout:(NSString *)text {\n    return [text uppercaseString];\n}\n@end\n',
    'One/Model.swift': 'import Observation\n\n@Observable\nfinal class Model {\n    var count = 0\n}\n',
    // One error in each branch: which one shows says whether the target's compilation conditions hold FLIPPED.
    'One/Flip.swift': 'struct Flip {\n    func run() {\n        #if FLIPPED\n        let flipped: Int = "flipped branch"\n        #else\n        let plain: Int = "plain branch"\n        #endif\n    }\n}\n',
    // A Core Data model whose entity gets its class generated, and a file whose one error needs that class's property.
    'One/Store.xcdatamodeld/Store.xcdatamodel/contents': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="22522" systemVersion="23C71" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">
    <entity name="Item" representedClassName="Item" syncable="YES" codeGenerationType="class">
        <attribute name="title" optional="YES" attributeType="String"/>
    </entity>
</model>
`,
    'One/UsesStore.swift': 'import CoreData\n\nfunc describe(_ item: Item) -> Int {\n    let wrong: Int = item.title\n    return wrong\n}\n'
};
/** What the steps of the first window write themselves. */
const WRITTEN_BY_STEPS = ['One/Later.swift'];
const OUTSIDE_FILE = 'struct OutsideTheWorkspace {\n    let value = 1\n}\n';
/** Stands in for xcrun in the fallback windows: only the lookup of sourcekit-lsp is changed. */
const XCRUN_SHIM = `#!/bin/sh
if [ "$1" = "--find" ] && [ "$2" = "sourcekit-lsp" ]; then
    case "$VSXCODE_EDITOR_CHECK_SERVER" in
        missing) echo 'xcrun: error: unable to find utility "sourcekit-lsp", not a developer tool or in PATH' >&2; exit 72 ;;
        broken) echo "$(dirname "$0")/sourcekit-lsp"; exit 0 ;;
    esac
fi
exec /usr/bin/xcrun "$@"
`;

const { compareVersions } = require('../lib/xcodebuild.js');

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}
function note(text) {
    console.log(`  NOTE  ${text}`);
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const seconds = (milliseconds) => `${(milliseconds / 1000).toFixed(1)} s`;

function stop(message) {
    console.error(`test:editor ${message}`);
    process.exit(1);
}

function filesUnder(folder, relative = '', found = []) {
    for (const entry of fs.readdirSync(path.join(folder, relative), { withFileTypes: true })) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { filesUnder(folder, place, found); } else { found.push(place); }
    }
    return found.sort();
}

/** The files under a folder whose name passes the test, in path order. */
function filesNamed(folder, test, found = []) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) { filesNamed(full, test, found); } else if (test(entry.name)) { found.push(full); }
    }
    return found.sort();
}

/** The two extensions VSXcode runs beside, as the user has them installed. */
function installedExtensions() {
    const source = path.join(os.homedir(), '.vscode', 'extensions');
    let entries = [];
    try {
        entries = JSON.parse(fs.readFileSync(path.join(source, 'extensions.json'), 'utf8'));
    } catch {
        // Reported below.
    }
    const found = REQUIRED_EXTENSIONS.map((id) => entries.find((entry) => entry.identifier?.id === id && fs.existsSync(path.join(source, entry.relativeLocation || ''))));
    const missing = REQUIRED_EXTENSIONS.filter((_, index) => !found[index]);
    if (missing.length > 0) {
        stop(`needs these extensions installed in VS Code: ${missing.join(', ')}.`);
    }
    return { source, entries: found };
}

function requirements() {
    try {
        execFileSync('code', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        stop("needs VS Code's `code` launcher on the PATH.");
    }
    let swiftVersion;
    try {
        swiftVersion = execFileSync('xcrun', ['swiftc', '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            .match(/Apple Swift version (\d+\.\d+)/)?.[1];
    } catch {
        // Reported below.
    }
    if (!swiftVersion || compareVersions(swiftVersion, '6.4') < 0) {
        stop(`needs a full Xcode with Swift 6.4 or later selected; found ${swiftVersion ? `Swift ${swiftVersion}` : 'no Swift toolchain'}.`);
    }
    return installedExtensions();
}

/** The zero-based line a text first occurs on. */
function lineOf(file, text) {
    const line = fs.readFileSync(file, 'utf8').split('\n').findIndex((entry) => entry.includes(text));
    if (line === -1) { throw new Error(`"${text}" is not in ${file}`); }
    return line;
}

function buildServerFolders() {
    return new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('vsxcode-bsp-')));
}

function isRunning(processId) {
    try {
        process.kill(processId, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

/**
 * The client library's verbose message trace as entries: what was sent or received, the method, and the JSON
 * that follows the header line.
 */
function readTrace(text) {
    const entries = [];
    const header = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[\w+\] (.*)$/;
    let current;
    for (const line of text.split('\n')) {
        const match = header.exec(line);
        if (match) {
            const message = /^(Sending request|Sending notification|Received request|Received notification|Received response|Sending response) '([^']+?)(?: - \([^)]*\))?'/.exec(match[1]);
            current = { kind: message?.[1], method: message?.[2], lines: [] };
            entries.push(current);
        } else if (current) {
            current.lines.push(line);
        }
    }
    for (const entry of entries) {
        entry.text = entry.lines.join('\n');
        const json = /^(?:Params|Result): ([\s\S]*)$/.exec(entry.text);
        if (json) {
            try { entry.body = JSON.parse(json[1]); } catch { /* not JSON */ }
        }
        delete entry.lines;
    }
    return entries;
}

/** The temp folder with the profile, the extensions, the workspace and a file outside it. */
function prepare(installed) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-editor-')));
    const setup = {
        root,
        userData: path.join(root, 'ud'),
        logs: path.join(root, 'ud', 'logs'),
        extensions: path.join(root, 'ext'),
        workspace: path.join(root, WORKSPACE_NAME),
        outside: path.join(root, 'outside', 'Outside.swift'),
        shim: path.join(root, 'shim'),
        checkFile: path.join(root, 'check.json'),
        resultsFile: path.join(root, 'results.json')
    };

    // The profile: nothing that prompts, updates or restores. The trace setting takes effect only in a window
    // started with the client's log level at trace.
    fs.mkdirSync(path.join(setup.userData, 'User'), { recursive: true });
    fs.writeFileSync(path.join(setup.userData, 'User', 'settings.json'), JSON.stringify({
        'security.workspace.trust.enabled': false, 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false,
        'window.restoreWindows': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
        'workbench.startupEditor': 'none', 'git.enabled': false, [`${CLIENT_ID}.trace.server`]: 'verbose'
    }, null, 2));

    // The extensions folder: copies of the two VSXcode runs beside.
    fs.mkdirSync(setup.extensions, { recursive: true });
    for (const entry of installed.entries) {
        fs.cpSync(path.join(installed.source, entry.relativeLocation), path.join(setup.extensions, entry.relativeLocation), { recursive: true });
    }
    fs.writeFileSync(path.join(setup.extensions, 'extensions.json'), JSON.stringify(installed.entries.map((entry) => ({
        ...entry, location: { ...entry.location, path: path.join(setup.extensions, entry.relativeLocation) }
    }))));

    // The workspace: the one-target fixture and the extra files.
    const projectFile = path.join(setup.workspace, 'One.xcodeproj', 'project.xcproj');
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(projectFile, fs.readFileSync(path.join(FIXTURE, 'One.xcproj.txt'), 'utf8'));
    const sources = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'sources.json'), 'utf8')).files, ...EXTRA_FILES };
    for (const [relative, text] of Object.entries(sources)) {
        fs.mkdirSync(path.dirname(path.join(setup.workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(setup.workspace, relative), text);
    }
    fs.mkdirSync(path.dirname(setup.outside), { recursive: true });
    fs.writeFileSync(setup.outside, OUTSIDE_FILE);
    setup.filesBefore = filesUnder(setup.workspace);

    fs.mkdirSync(setup.shim);
    fs.writeFileSync(path.join(setup.shim, 'xcrun'), XCRUN_SHIM, { mode: 0o755 });
    fs.writeFileSync(path.join(setup.shim, 'sourcekit-lsp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    // Where the compiled extension keeps the workspace's index and its generated Core Data classes; removed at the end,
    // so they have to be where expected.
    setup.indexRoot = require(path.join(REPO, 'out', 'utils', 'destination.js')).indexPathForWorkspace(setup.workspace);
    setup.codegenRoot = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js')).derivedSourcesPathForWorkspace(setup.workspace);
    const developerFolder = path.join(os.homedir(), 'Library', 'Developer', 'VSCode');
    if (path.dirname(setup.indexRoot) !== path.join(developerFolder, 'Index') || path.dirname(setup.codegenRoot) !== path.join(developerFolder, 'DerivedSources')) {
        throw new Error(`unexpected folders ${setup.indexRoot}, ${setup.codegenRoot}`);
    }
    return setup;
}

/** Opens the workspace in a window, lets the helper run the steps, waits for the window to close. */
async function openWindow(setup, label, { steps, environment = {}, trace = false }) {
    console.log(`\n${label}`);
    fs.rmSync(setup.resultsFile, { force: true });
    fs.writeFileSync(setup.checkFile, JSON.stringify({ steps, results: setup.resultsFile, logs: setup.logs, channel: CHANNEL_FILE, scheme: EDITOR_SCHEME }));
    const sessionsBefore = new Set(fs.existsSync(setup.logs) ? fs.readdirSync(setup.logs) : []);
    const variables = { ...process.env, ...environment, VSXCODE_EDITOR_CHECK: setup.checkFile };
    if (environment.VSXCODE_IN_MEMORY === undefined) { delete variables.VSXCODE_IN_MEMORY; }
    const launched = spawnSync('code', [
        '--user-data-dir', setup.userData, '--extensions-dir', setup.extensions,
        ...(trace ? ['--log', `${EXTENSION_ID}:trace`] : []),
        `--extensionDevelopmentPath=${REPO}`, `--extensionDevelopmentPath=${HELPER}`, '--new-window', setup.workspace
    ], { env: variables, encoding: 'utf8' });
    report(launched.status === 0, 'VS Code starts with VSXcode and the helper', `exit ${launched.status}`);

    const deadline = Date.now() + 360000;
    while (!fs.existsSync(setup.resultsFile) && Date.now() < deadline) { await sleep(500); }
    const finished = fs.existsSync(setup.resultsFile);
    const windowProcesses = () => spawnSync('pgrep', ['-f', setup.userData], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    if (!finished) {
        spawnSync('pkill', ['-f', setup.userData]);
        report(false, 'the helper finishes its steps', 'no results within 6 minutes; the window was closed');
    }
    // The window quits itself after the results; its processes take a moment to go.
    const closeBy = Date.now() + 30000;
    while (windowProcesses().length > 0 && Date.now() < closeBy) { await sleep(500); }
    report(windowProcesses().length === 0, 'the window closes');

    const results = finished ? JSON.parse(fs.readFileSync(setup.resultsFile, 'utf8')) : [];
    const errors = results.filter((entry) => entry.error);
    report(errors.length === 0, 'every step ran', errors.map((entry) => `${entry.do}: ${entry.error.split('\n')[0]}`).join(' | '));

    // VS Code makes one log folder per start: this window's holds VSXcode's output channel and the client's.
    const session = fs.existsSync(setup.logs) ? fs.readdirSync(setup.logs).filter((name) => !sessionsBefore.has(name)).sort().pop() : undefined;
    const read = (test) => (session ? filesNamed(path.join(setup.logs, session), test).map((file) => fs.readFileSync(file, 'utf8')).join('\n') : '');
    return {
        result: (name) => results.find((entry) => entry.name === name) || {},
        log: read((name) => /VSXcode\.log$/.test(name)),
        trace: readTrace(read((name) => name === CHANNEL_FILE))
    };
}

/** After a window closed: the server VSXcode started is gone within 10 s, and so is the build server's folder. */
async function reportClosed(processId, foldersBefore) {
    const goneBy = Date.now() + 10000;
    while (Number.isInteger(processId) && isRunning(processId) && Date.now() < goneBy) { await sleep(250); }
    report(Number.isInteger(processId) && !isRunning(processId), 'closing the window ends the SourceKit-LSP VSXcode started',
        Number.isInteger(processId) ? `process ${processId}` : 'no process id');
    const left = [...buildServerFolders()].filter((name) => !foldersBefore.has(name));
    report(left.length === 0, "and removes the build server's folder", left.join(', '));
}

const servedProcess = (log) => Number(/sourcekit-lsp \(process (\d+)\) serves/.exec(log)?.[1]);
const hasPackage = (setup) => fs.existsSync(path.join(setup.workspace, 'Package.swift'))
    && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8').includes('// Managed by VSXcode');

async function checkInMemory(setup) {
    const probe = path.join(setup.workspace, 'One', 'Probe.swift');
    const simulatorLine = lineOf(probe, 'onlyOnSimulator');
    const flip = path.join(setup.workspace, 'One', 'Flip.swift');
    const storeLine = lineOf(path.join(setup.workspace, 'One', 'UsesStore.swift'), 'item.title');
    const inMemory = { VSXCODE_IN_MEMORY: '1' };

    // ── A first open ──
    let foldersBefore = buildServerFolders();
    const first = await openWindow(setup, 'a first open, in-memory mode', {
        environment: inMemory,
        trace: true,
        steps: [
            { do: 'process', name: 'process' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'definition', name: 'definition', file: 'One/Probe.swift', find: 'UILabel', offset: 2 },
            { do: 'open', file: 'One/Legacy.m' },
            { do: 'hover', name: 'objc', file: 'One/Legacy.m', find: 'uppercaseString', offset: 3, atLeast: 1, timeoutMs: 30000 },
            { do: 'open', file: setup.outside },
            { do: 'wait', ms: 3000 },
            { do: 'hover', name: 'outside', file: setup.outside, find: 'OutsideTheWorkspace', offset: 2 },
            { do: 'open', file: 'One/Model.swift' },
            { do: 'expandMacro', name: 'macro', file: 'One/Model.swift', find: '@Observable', offset: 2, timeoutMs: 60000 },
            // Core Data: the classes momc generates reach the target with the refresh the start asks for.
            { do: 'open', file: 'One/UsesStore.swift' },
            { do: 'diagnostics', name: 'store', file: 'One/UsesStore.swift', lines: [storeLine], timeoutMs: 60000 },
            // The refresh: a build setting changed in the project file, then a file created in the synchronized folder.
            { do: 'open', file: 'One/Flip.swift' },
            { do: 'diagnostics', name: 'plain', file: 'One/Flip.swift', lines: [lineOf(flip, 'plain branch')], timeoutMs: 60000 },
            { do: 'servers', name: 'serversBefore' },
            { do: 'replace', file: 'One.xcodeproj/project.xcproj', find: '"SWIFT_VERSION": "5.0",', with: '"SWIFT_ACTIVE_COMPILATION_CONDITIONS": "FLIPPED",\n        "SWIFT_VERSION": "5.0",' },
            { do: 'diagnostics', name: 'flipped', file: 'One/Flip.swift', lines: [lineOf(flip, 'flipped branch')], timeoutMs: 60000 },
            { do: 'write', file: 'One/Later.swift', text: 'struct LaterThing {\n    let other: OtherThing? = nil\n}\n' },
            { do: 'open', file: 'One/Later.swift' },
            { do: 'hover', name: 'later', file: 'One/Later.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            { do: 'servers', name: 'serversAfter' },
            { do: 'open', file: 'One/Probe.swift' },
            // A crash: the client library starts the server again, and it has to find the build server again.
            { do: 'crashServer', name: 'crash' },
            { do: 'hover', name: 'hoverAgain', file: 'One/Probe.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            // What would regenerate Package.swift or write the settings block in package mode: a project-file change, a device pick.
            { do: 'append', file: 'One.xcodeproj/project.xcproj', text: '\n' },
            { do: 'wait', ms: 5000 },
            { do: 'pickDevice', name: 'pick', waitMs: 12000 },
            { do: 'wait', ms: 3000 },
            { do: 'files', name: 'files' },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES }
        ]
    });
    const { result, log, trace } = first;
    const sent = trace.filter((entry) => entry.kind === 'Sending request' || entry.kind === 'Sending notification');
    const initialize = sent.find((entry) => entry.method === 'initialize')?.body;

    report(result('process').inMemory === '1', 'the variable reaches the extension host');
    report((result('loaded').loaded || []).length === IN_MEMORY_MODULES.length, "and the host loads the mode's own modules",
        `${(result('loaded').loaded || []).length} of ${IN_MEMORY_MODULES.length}`);
    const diagnostics = result('diagnostics');
    report(diagnostics.matched === true && (diagnostics.found || []).every((entry) => entry.source === 'SourceKit'),
        "the probe file shows the simulator branch's error and no other",
        `${(diagnostics.found || []).map((entry) => `line ${entry.line + 1} [${entry.source}] ${entry.message}`).join(' | ') || 'no diagnostics'}; ${seconds(diagnostics.at)} after the extensions started`);
    report(result('hover').count === 1 && /struct OtherThing/.test(result('hover').text || ''),
        'hover on a type from the other file gives exactly one result', `${result('hover').count} result(s): ${result('hover').text || ''}`.slice(0, 120));
    const definition = result('definition');
    report(definition.scheme === EDITOR_SCHEME && definition.characters > 0 && definition.language === 'swift',
        "go-to-definition on an SDK type opens a generated interface under VSXcode's scheme",
        `${definition.scheme}://${definition.authority}, ${definition.characters} characters`);
    report(sent.some((entry) => entry.method === 'textDocument/didOpen' && (entry.body?.textDocument?.uri || '').startsWith(`${SERVER_SCHEME}://generated-swift-interface/`)),
        "which the server gets under its own scheme");
    report(result('objc').count >= 1, 'an Objective-C file gets hover', (result('objc').text || '').slice(0, 80));

    const aboutOutside = sent.filter((entry) => entry.text.includes('/outside/Outside.swift'));
    report(result('outside').count === 0, 'a Swift file outside the folder gets no hover', `${result('outside').count} result(s)`);
    report(sent.length > 0 && aboutOutside.length === 0, 'and nothing about it is sent to the server',
        sent.length === 0 ? 'no message trace' : [...new Set(aboutOutside.map((entry) => entry.method))].join(', '));
    const folders = initialize?.workspaceFolders || [];
    report(folders.length === 1 && decodeURIComponent(new URL(folders[0].uri).pathname) === setup.workspace,
        "the server's workspace is the folder alone", folders.map((folder) => folder.name).join(', '));
    const declared = initialize?.capabilities?.textDocument || {};
    report(initialize !== undefined && ['formatting', 'rangeFormatting', 'onTypeFormatting'].every((name) => declared[name] === undefined)
        && /formatting left to VSXcode: textDocument\/formatting, textDocument\/rangeFormatting, textDocument\/onTypeFormatting/.test(log),
        "VSXcode's client declares and registers none of the server's formatting");
    report(sent.some((entry) => entry.method === 'window/didChangeActiveDocument' && (entry.body?.textDocument?.uri || '').endsWith('/One/Probe.swift')),
        'the active document is reported to the server');

    const macro = result('macro');
    const peek = trace.find((entry) => entry.kind === 'Received request' && entry.method === 'workspace/peekDocuments');
    report((macro.named || []).length > 0 && (macro.named || []).every((uri) => uri.startsWith(`${SERVER_SCHEME}://swift-macro-expansion/`))
        && trace.some((entry) => entry.kind === 'Sending response' && entry.method === 'workspace/peekDocuments' && entry.body?.success === true),
        'Expand Macro makes the server name its expansions, and VSXcode answers', `${(macro.named || []).length} document(s)${peek ? '' : '; no request in the trace'}`);
    report(macro.opened?.authority === 'swift-macro-expansion' && macro.opened?.characters > 0,
        "the first one opens under VSXcode's scheme with its text", macro.opened ? `${macro.opened.characters} characters: ${macro.opened.starts}` : 'not opened');
    if (macro.focused) {
        report((macro.shown || []).length > 0, 'and the peek view shows it', (macro.shown || []).map((entry) => `${entry.characters} characters`).join(', '));
    } else {
        note('the window was not in front, so VS Code drew no peek view: what the view shows was not looked at');
    }

    const store = result('store');
    report(store.matched === true && /String\?/.test(((store.found || [])[0] || {}).message || ''),
        "a file using a Core Data entity's generated property is type-checked against the generated class",
        (store.found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ') || 'no diagnostics');
    report(result('plain').matched === true && result('flipped').matched === true,
        'a compilation condition added in the project file moves the error to the other branch',
        `${(result('plain').found || []).map((entry) => `line ${entry.line + 1}`).join(', ')} then ${(result('flipped').found || []).map((entry) => `line ${entry.line + 1}`).join(', ')}`);
    report(result('later').count === 1, 'a Swift file created in the synchronized folder gets hover on a type from another file',
        `${result('later').count} result(s)`);
    const before = result('serversBefore').servers || [];
    report(before.length === 1 && JSON.stringify(before) === JSON.stringify(result('serversAfter').servers), 'all with the same SourceKit-LSP process',
        `${before.join(', ')} then ${(result('serversAfter').servers || []).join(', ')}`);

    const firstProcess = servedProcess(log);
    const crash = result('crash');
    const [killed] = crash.before || [];
    const [revived] = crash.after || [];
    report((crash.before || []).length === 1 && killed === firstProcess, 'the process VSXcode logged is the server running on its build server',
        `logged ${firstProcess}, running ${(crash.before || []).join(', ') || 'none'}`);
    report((crash.after || []).length === 1 && revived !== killed, 'a killed server is started again', `${killed}, then ${(crash.after || []).join(', ') || 'none'}`);
    report(result('hoverAgain').count === 1, 'and hover gives exactly one result again', `${result('hoverAgain').count} result(s)`);
    report(new RegExp(`sourcekit-lsp is running again \\(process ${revived}\\)`).test(log), "VSXcode's log names the new process");

    report(result('pick').settled === 'resolved', 'a device is picked through the device picker', result('pick').settled);
    report(/\[file-watcher\]: build graph refreshed, 1 target\(s\), unchanged/.test(log), 'a project-file change that changes nothing refreshes the graph and tells the server nothing');
    report(/\[selection\]: build graph refreshed/.test(log), 'the device pick refreshes the graph');
    const files = result('files').files || [];
    const written = files.filter((file) => !setup.filesBefore.includes(file) && !WRITTEN_BY_STEPS.includes(file) && !file.startsWith('One.xcodeproj/'));
    report(files.length > 0 && written.length === 0, 'the workspace folder gets no Package.swift, .build or settings file', written.join(', '));

    await reportClosed(revived ?? firstProcess, foldersBefore);
    report(fs.existsSync(path.join(setup.indexRoot, 'workspace.json')) && fs.readdirSync(setup.indexRoot).length > 1,
        'the index is kept outside the workspace, under ~/Library/Developer/VSCode/Index', path.basename(setup.indexRoot));

    // ── A reopen: the selection is stored, so the server starts beside the workspace setup ──
    foldersBefore = buildServerFolders();
    const reopened = await openWindow(setup, 'the same folder opened again', {
        environment: inMemory,
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'open', file: 'One/UsesStore.swift' },
            { do: 'diagnostics', name: 'store', file: 'One/UsesStore.swift', lines: [storeLine], timeoutMs: 60000 },
            { do: 'files', name: 'files' }
        ]
    });
    const again = reopened.result('diagnostics');
    report(again.matched === true, "the probe file shows the simulator branch's error again",
        `${seconds(again.at || 0)} after the extensions started`);
    report(reopened.result('hover').count === 1, 'and hover gives exactly one result', `${reopened.result('hover').count} result(s)`);
    report(reopened.result('store').matched === true, 'the Core Data classes are there again');
    report((reopened.result('files').files || []).every((file) => !GENERATED.some((name) => file === name || file.startsWith(`${name}/`))),
        'still nothing generated in the workspace folder');
    await reportClosed(servedProcess(reopened.log), foldersBefore);

    // ── The fallbacks: no SourceKit-LSP to find, then one that exits at once ──
    const fallback = async (label, server, expected, reason) => {
        // Each fallback has to generate on its own: whatever an earlier window generated goes first.
        for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
        const leftovers = filesUnder(setup.workspace)
            .filter((file) => !setup.filesBefore.includes(file) && !WRITTEN_BY_STEPS.includes(file) && !file.startsWith('One.xcodeproj/'));
        const before = buildServerFolders();
        const window = await openWindow(setup, label, {
            environment: { ...inMemory, PATH: `${setup.shim}:${process.env.PATH}`, VSXCODE_EDITOR_CHECK_SERVER: server },
            steps: [
                { do: 'waitForFile', name: 'package', file: 'Package.swift', timeoutMs: 120000 },
                { do: 'wait', ms: 2000 }
            ]
        });
        report(leftovers.length === 0, 'the folder held nothing generated when the window opened', leftovers.join(', '));
        report(expected.test(window.log), reason, (expected.exec(window.log)?.[0] || '').slice(0, 150));
        report(window.result('package').found === true && hasPackage(setup), 'and the workspace gets the generated Package.swift');
        report(!/sourcekit-lsp \(process \d+\) serves|is running again/.test(window.log), 'no server of VSXcode runs');
        const left = [...buildServerFolders()].filter((name) => !before.has(name));
        report(left.length === 0, 'and no build server folder stays', left.join(', '));
    };
    await fallback('no SourceKit-LSP to find', 'missing', /\[language\] in-memory mode needs sourcekit-lsp[^\n]*/,
        'VSXcode says the mode needs sourcekit-lsp and stays with the package');
    await fallback('a SourceKit-LSP that exits at once', 'broken', /\[language\] in-memory mode could not start: [^\n]*; using the generated package/,
        'VSXcode says the start failed and goes back to the package');
}

async function checkPackage(setup) {
    const foldersBefore = buildServerFolders();
    const { result, log } = await openWindow(setup, 'a first open, package mode', {
        steps: [
            { do: 'process', name: 'process' },
            { do: 'waitForFile', name: 'package', file: 'Package.swift', timeoutMs: 120000 },
            { do: 'wait', ms: 3000 },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES }
        ]
    });
    report(result('process').inMemory === null, 'no variable reaches the extension host');
    report(Array.isArray(result('loaded').loaded) && result('loaded').loaded.length === 0, "and the host loads none of the in-memory mode's modules",
        (result('loaded').loaded || []).map((file) => path.relative(REPO, file)).join(', '));
    report(result('package').found === true && hasPackage(setup), 'the workspace gets the generated Package.swift');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(Array.isArray(settings['swift.buildArguments']) && settings['swift.buildArguments'].includes('-sdk'),
        'and the swift.buildArguments block');
    report(log.length > 0 && !/\[language\]/.test(log), "VSXcode's log names no in-memory mode");
    const left = [...buildServerFolders()].filter((name) => !foldersBefore.has(name));
    report(left.length === 0, 'no build server folder appears', left.join(', '));
    report(!fs.existsSync(setup.indexRoot), 'and no index folder for the workspace');
}

async function main() {
    const setup = prepare(requirements());
    try {
        await (IN_MEMORY ? checkInMemory(setup) : checkPackage(setup));
    } finally {
        // The index and the generated classes of a temp workspace are of no use to anyone.
        fs.rmSync(setup.indexRoot, { recursive: true, force: true });
        fs.rmSync(setup.codegenRoot, { recursive: true, force: true });
    }
    if (failures > 0) {
        console.log(`        work folder kept in ${setup.root}`);
        console.log(`\n${failures} editor check failure(s).`);
        process.exit(1);
    }
    fs.rmSync(setup.root, { recursive: true, force: true });
    console.log('\nEditor check OK.');
}

main().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
