#!/usr/bin/env node
/**
 * Editor check: what does the extension do in a real VS Code window?
 *
 * It drives an isolated VS Code: a profile and an extensions folder of its own under the system temp folder (a
 * profile path has to be short, since VS Code binds a socket in it), the Swift extension and LLDB DAP copied in from
 * the user's extensions folder, and two development extensions, VSXcode from this repository and a small helper
 * (scripts/editor-check/helper) that runs a list of steps and writes what it saw. The user's own profile and
 * extensions are never touched. The workspace is a temp copy of the check's own project
 * (scripts/fixtures/background-build/), in a folder whose name holds glob characters: a main target whose one file
 * imports the second target and a local package, and a probe target with the files of the one-target fixture
 * (scripts/fixtures/build-server/), an Objective-C file and a file using a macro, whose deliberate errors no scheme
 * the check builds compiles. The second target's build waits in a script phase while a marker file outside the
 * workspace exists, so the check decides when a build ends.
 *
 * By default it checks the in-memory mode, which a folder without a Package.swift of VSXcode's gets on a fit
 * toolchain, in ten windows on one profile:
 *  - A first open with nothing built, with the client library's message trace on (every message VSXcode's
 *    SourceKit-LSP client sends and receives, in the file VS Code keeps for the client's output channel). The first
 *    background build starts and waits, and the importing file has no diagnostics meanwhile; VSXcode's Build command
 *    stops that build before its own starts and ends with exit code 0, after which the importing file is clean with
 *    no edit and nothing more is built; the lines that Build printed give Xcode's own arguments to the targets it
 *    compiled and make the local package's target one of the build server's, so that at the window's end a file of
 *    the package gets hover on a type from the package's other file. The probe file gets the simulator branch's
 *    error and one hover result;
 *    go-to-definition on an SDK type opens a generated interface under VSXcode's own URI scheme; an Objective-C file
 *    gets hover; nothing about a file outside the folder is sent to the server; Expand Macro makes the server name
 *    its expansions, which open with their text; a file using a Core Data entity is type-checked against the class
 *    momc generates; a compilation condition added in the project file moves an error to the other branch of an
 *    `#if` while the build that change brought is still waiting, and a file created in the synchronized folder is
 *    served, with the same server process; a killed server comes back and answers again; a function added to the
 *    second target and used in the importing file resolves once a background build has ended; the workspace folder
 *    gets no Package.swift, .build or settings file; closing the window while a background build waits leaves no
 *    xcodebuild, ends SourceKit-LSP and removes the build server's folder; the index is kept under
 *    ~/Library/Developer/VSCode/Index.
 *  - A reopen, where the selection is already stored and the server starts beside the workspace setup: no request
 *    waits for a build, one build brings the output up to date, and open files are asked to look again after it.
 *    The arguments kept by the window before are served from the start. Before it opens, the check puts two Swift
 *    files where a remote package's checkout lies (under the scheme's build folder) and one elsewhere under that
 *    folder, and adds a package target for the two to the kept arguments: the first gets hover on a type from the
 *    second through VSXcode's client, the file elsewhere gets none and nothing about it reaches the server. This
 *    window has the message trace on as well.
 *    A package's file is opened last in its window, and what VSXcode's own server answered is read from the trace:
 *    with the Swift extension installed, opening such a file makes that extension take the package's folder for
 *    its own (a server of its own there, an index build in the folder's `.build`, answers for other Swift files
 *    too). The check says which folder it took and removes that build folder before the next window. The window
 *    ends on a project file: the next one restores its editors, and with a package's file in front the Swift
 *    extension would take the package before that window's first step.
 *  - A window beside the Swift extension. It opens with no folder held by that extension and one hover result for a
 *    project file's own symbol. Once a file of the local package is opened that extension takes the folder and the
 *    symbol has two; its next folder event follows within 3 s, VSXcode's notice still open, so VSXcode's listener
 *    holds nothing up. The helper presses the notice's first button: the workspace settings then hold
 *    `swift.sourcekit-lsp.disable: true` and nothing else, and the symbol has one result again. The check removes
 *    the settings file afterwards; what says that VSXcode wrote the entry stays in the profile.
 *  - A window for what would write in package mode: a project-file change and a device pick refresh the build graph
 *    and write nothing. It comes after the two above so that a pick of another kind of destination can't change
 *    what they build.
 *  - A window in which Generate Package.swift is run, after the two package-mode windows below: VSXcode's own
 *    server stops and no entry of its client is left, the manifest is written with VSXcode's marker and the
 *    destination's settings with it, the log holds no failed restart, and the Swift extension's server comes up
 *    with those settings on its command line.
 *  - Two windows with an `xcrun` of the check's own first on the PATH (scripts/lib/xcrun-shim.js), which changes
 *    only the lookup of sourcekit-lsp. Each opens the folder with nothing generated in it. With none to find the
 *    window is in package mode by its toolchain and generates the package; with one that exits at once VSXcode
 *    says why its start failed, runs no server and writes nothing in the folder.
 *  - Two windows on an extensions folder that holds LLDB DAP alone, since the Swift extension is optional.
 *    In-memory mode: a project file gets its diagnostics and one hover result, the local package's file
 *    exactly one hover result and no build folder of the Swift extension's, a generated interface is Swift, a
 *    Build made to fail leaves the failing file's error in the Problems view, and the Restart Language Server
 *    command brings another server process that serves the probe file again with no edit. Package mode (after the
 *    in-memory windows; the check puts an outdated manifest of VSXcode's in the folder, by which this window and
 *    the next are in package mode, and takes the settings away):
 *    Package.swift is regenerated, none of the Swift extension's settings is written, and VSXcode's log says why
 *    and holds no failed write.
 *  - A window in package mode with the Swift extension, after the one above, for which the check puts the entry
 *    back as the notice's choice left it: VSXcode removes the entry it wrote and restarts nothing, and the Swift
 *    extension's server runs with the workspace's swift.buildArguments, as they are then, on its command line.
 * With --package it checks package mode in a folder that holds an outdated Package.swift of VSXcode's, as an
 * existing workspace does: the window gets what the released extension gives, the regenerated Package.swift
 * and the swift.buildArguments block, loads none of the in-memory mode's code, and a Build made to fail leaves
 * the failing file's error in the Problems view, once and as the build tasks always reported it, which the Build
 * that succeeds takes away again.
 *
 * Both runs build for real into ~/Library/Developer/VSCode/DerivedData/VSXcodeCheckMain, the folder of the fixture's
 * scheme. The check refuses to run when a folder named VSXcodeCheck… is already there, and removes the ones its run
 * made.
 *
 * Usage: npm run test:editor                 in-memory mode
 *        npm run test:editor -- --package    package mode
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
/** The check's own project, and the one-target fixture whose files its probe target holds. */
const PROJECT_FIXTURE = path.join(REPO, 'scripts', 'fixtures', 'background-build');
const FIXTURE = path.join(REPO, 'scripts', 'fixtures', 'build-server');
const BUNDLE = 'VSXcodeCheck.xcodeproj/';
const PROJECT = `${BUNDLE}project.xcproj`;
/** Every scheme of the project is named so: what the in-memory windows build goes into folders of these names. */
const SCHEME_PREFIX = 'VSXcodeCheck';
const SCHEME = 'VSXcodeCheckMain';
/** The probe target's settings are found by this line of theirs. */
const PROBE_SETTING = '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.probe",';
/** The file that imports the second target and the package, and the second target's file. */
const USES = 'Main/UsesKit.swift';
const KIT = 'Kit/Kit.swift';
/** A file of the local package; the type it uses is declared in the package's other file. */
const GREETER = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Greeter.swift';
/** What stands in for a remote package's checkout in the scheme's build folder, and a file beside it that is no checkout's. */
const CHECKOUT_ROOT = ['SourcePackages', 'checkouts', 'CheckedOut'];
const CHECKOUT = [...CHECKOUT_ROOT, 'Sources', 'CheckedOut'];
const CHECKOUT_MANIFEST = '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "CheckedOut",\n    products: [.library(name: "CheckedOut", targets: ["CheckedOut"])],\n    targets: [.target(name: "CheckedOut")]\n)\n';
const CHECKOUT_FILES = {
    'One.swift': 'public struct CheckedOutThing {\n    public let other: CheckedOutOther? = nil\n}\n',
    'Two.swift': 'public struct CheckedOutOther {\n    public let value = 1\n}\n'
};
const ELSEWHERE = ['SourcePackages', 'elsewhere', 'NotServed.swift'];
/** A line that makes the second target's file fail to compile, for the builds that are to fail. */
const BROKEN_LINE = '\nlet brokenForTheCheck: Int = "text"\n';
const SWIFT_EXTENSION = 'swiftlang.swift-vscode';
/** The Swift extension's switch for its own language server, and the local package's folder as that extension names it. */
const SERVER_OFF = 'swift.sourcekit-lsp.disable';
const PACKAGE_FOLDER = 'VSXcodeCheckPackage';
/** VSXcode's log lines about its background builds. */
const STARTED = 'background build started';
const ENDED = 'background build ended';
const STOPPED = 'background build stopped';
const LOOKED = 'open files asked to look at the build output again';
/** The refresh a build's lines bring when they changed what is kept of Xcode's arguments. */
const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
const HELPER = path.join(__dirname, 'helper');
/** Which run this is: the in-memory windows, or with --package the one window in package mode. */
const PACKAGE_RUN = process.argv.includes('--package');
/** A manifest VSXcode generated some time ago: its marker line makes the folder an existing workspace, in package mode. */
const OUTDATED_MANIFEST = '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "Outdated")\n';
/** VSXcode's log line for the mode a window is in. */
const IN_MEMORY_BY_RULE = /\[language\] in-memory mode: the workspace root holds no Package\.swift/;
const PACKAGE_BY_MANIFEST = /\[language\] package mode: the workspace root holds VSXcode's Package\.swift/;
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
/** What the steps of the first window write themselves, and what xcodebuild keeps in a local package's folder. */
const WRITTEN_BY_STEPS = ['One/Later.swift'];
const XCODES_OWN = ['VSXcodeCheckPackage/.swiftpm/'];
const OUTSIDE_FILE = 'struct OutsideTheWorkspace {\n    let value = 1\n}\n';
const { writeXcrunShim, shimEnvironment } = require('../lib/xcrun-shim.js');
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
            const message = /^(Sending request|Sending notification|Received request|Received notification|Received response|Sending response) '([^']+?)(?: - \(([^)]*)\))?'/.exec(match[1]);
            current = { kind: message?.[1], method: message?.[2], id: message?.[3], lines: [] };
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
        extensionsWithoutSwift: path.join(root, 'ext-no-swift'),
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

    // The extensions folders: copies of the two VSXcode runs beside, and of LLDB DAP alone.
    for (const [folder, entries] of [
        [setup.extensions, installed.entries],
        [setup.extensionsWithoutSwift, installed.entries.filter((entry) => entry.identifier.id !== SWIFT_EXTENSION)]
    ]) {
        fs.mkdirSync(folder, { recursive: true });
        for (const entry of entries) {
            fs.cpSync(path.join(installed.source, entry.relativeLocation), path.join(folder, entry.relativeLocation), { recursive: true });
        }
        fs.writeFileSync(path.join(folder, 'extensions.json'), JSON.stringify(entries.map((entry) => ({
            ...entry, location: { ...entry.location, path: path.join(folder, entry.relativeLocation) }
        }))));
    }

    // The workspace: the check's project, whose waiting script looks for the marker beside the workspace, the files
    // of the one-target fixture for its probe target, and the extra files.
    setup.marker = path.join(root, 'wait');
    const projectFile = path.join(setup.workspace, PROJECT);
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    const project = fs.readFileSync(path.join(PROJECT_FIXTURE, 'VSXcodeCheck.xcproj.txt'), 'utf8');
    if (project.split('__WAIT_MARKER__').length !== 2 || project.split('__WAIT_AFTER_MARKER__').length !== 2 || project.split(PROBE_SETTING).length !== 2) {
        throw new Error('the project fixture does not hold its two marker placeholders and the probe target\'s setting once each');
    }
    // The second marker is never made here: the main target's own script phase, which another check waits in, ends at once.
    fs.writeFileSync(projectFile, project.replace('__WAIT_MARKER__', () => setup.marker).replace('__WAIT_AFTER_MARKER__', () => `${setup.marker}-after`));
    const sources = {
        ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'sources.json'), 'utf8')).files,
        ...JSON.parse(fs.readFileSync(path.join(PROJECT_FIXTURE, 'sources.json'), 'utf8')).files,
        ...EXTRA_FILES
    };
    setup.sources = sources;
    for (const [relative, text] of Object.entries(sources)) {
        fs.mkdirSync(path.dirname(path.join(setup.workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(setup.workspace, relative), text);
    }
    fs.mkdirSync(path.dirname(setup.outside), { recursive: true });
    fs.writeFileSync(setup.outside, OUTSIDE_FILE);
    setup.filesBefore = filesUnder(setup.workspace);

    writeXcrunShim(setup.shim);

    // Where the compiled extension keeps the workspace's index and its generated Core Data classes; removed at the end,
    // so they have to be where expected.
    const destination = require(path.join(REPO, 'out', 'utils', 'destination.js'));
    setup.indexRoot = destination.indexPathForWorkspace(setup.workspace);
    // Where the in-memory windows build: the folder of the fixture's scheme, among the user's own build folders.
    setup.derivedDataBase = destination.derivedDataBasePath();
    setup.derivedData = destination.derivedDataPathForScheme(SCHEME);
    if (path.dirname(setup.derivedData) !== setup.derivedDataBase || path.basename(setup.derivedData) !== SCHEME) {
        throw new Error(`unexpected build folder ${setup.derivedData}`);
    }
    setup.codegenRoot = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js')).derivedSourcesPathForWorkspace(setup.workspace);
    const developerFolder = path.join(os.homedir(), 'Library', 'Developer', 'VSCode');
    if (path.dirname(setup.indexRoot) !== path.join(developerFolder, 'Index') || path.dirname(setup.codegenRoot) !== path.join(developerFolder, 'DerivedSources')) {
        throw new Error(`unexpected folders ${setup.indexRoot}, ${setup.codegenRoot}`);
    }
    return setup;
}

/** Opens the workspace in a window, lets the helper run the steps, waits for the window to close. */
async function openWindow(setup, label, { steps, environment = {}, trace = false, extensions = setup.extensions }) {
    console.log(`\n${label}`);
    fs.rmSync(setup.resultsFile, { force: true });
    fs.writeFileSync(setup.checkFile, JSON.stringify({ steps, results: setup.resultsFile, logs: setup.logs, channel: CHANNEL_FILE, scheme: EDITOR_SCHEME }));
    const sessionsBefore = new Set(fs.existsSync(setup.logs) ? fs.readdirSync(setup.logs) : []);
    const variables = { ...process.env, ...environment, VSXCODE_EDITOR_CHECK: setup.checkFile };
    const launched = spawnSync('code', [
        '--user-data-dir', setup.userData, '--extensions-dir', extensions,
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
        swiftExtensionLog: read((name) => name === 'swift-vscode-extension.log'),
        trace: readTrace(read((name) => name === CHANNEL_FILE))
    };
}

/**
 * Lays out the files that stand in for a package's checkout and files a target for the two of them in what VSXcode
 * keeps of Xcode's arguments for this workspace: the local package's own entry, under another module name and with
 * the checkout's files. Returns what is wrong when there is no such entry to start from.
 */
async function addCheckoutTarget(setup) {
    const { readRecord, recordFile, writeRecord } = require(path.join(REPO, 'out', 'buildServer', 'xcodeArguments.js'));
    const { workspaceKey } = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js'));
    const file = recordFile(setup.derivedData, workspaceKey(setup.workspace));
    const record = readRecord(file);
    const folder = record.folders['Debug-iphonesimulator'] || {};
    const local = Object.entries(folder).find(([key]) => key.startsWith('VSXcodeCheckPackage\tVSXcodeCheckPackage\t'));
    if (!local) {
        return `the window before kept no arguments for the local package's target in ${path.basename(file)}`;
    }
    const files = Object.keys(CHECKOUT_FILES).map((name) => path.join(setup.derivedData, ...CHECKOUT, name));
    for (const [name, text] of Object.entries(CHECKOUT_FILES)) {
        fs.mkdirSync(path.join(setup.derivedData, ...CHECKOUT), { recursive: true });
        fs.writeFileSync(path.join(setup.derivedData, ...CHECKOUT, name), text);
    }
    // As a checkout has: its package's manifest.
    fs.writeFileSync(path.join(setup.derivedData, ...CHECKOUT_ROOT, 'Package.swift'), CHECKOUT_MANIFEST);
    fs.mkdirSync(path.dirname(path.join(setup.derivedData, ...ELSEWHERE)), { recursive: true });
    fs.writeFileSync(path.join(setup.derivedData, ...ELSEWHERE), 'struct NotServedThing {\n    let value = 1\n}\n');
    const [key, entry] = local;
    folder[`CheckedOut\tCheckedOut\t${key.split('\t')[2]}`] = {
        arguments: entry.arguments.map((argument, index) => (entry.arguments[index - 1] === '-module-name' ? 'CheckedOut' : argument)),
        files
    };
    await writeRecord(file, record);
    return undefined;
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

// The last one a window's log names: after a restart, the server that was running when the window closed.
const servedProcess = (log) => Number([...log.matchAll(/sourcekit-lsp \(process (\d+)\) serves/g)].pop()?.[1]);
/**
 * What VSXcode's own server answered to the hover requests its client sent for a file, from the client's message
 * trace: the window's hover count is every provider's, and the Swift extension answers too for a package it took.
 */
function hoversThrough(trace, file) {
    return trace
        .filter((entry) => entry.kind === 'Sending request' && entry.method === 'textDocument/hover' && decodeURIComponent(entry.body?.textDocument?.uri || '').endsWith(file))
        .map((request) => trace.find((entry) => entry.kind === 'Received response' && entry.method === 'textDocument/hover' && entry.id === request.id)?.body?.contents?.value)
        .filter((value) => typeof value === 'string');
}
/** The package folders the Swift extension took for its own in a window, from its log. */
const takenBySwiftExtension = (log) => [...log.matchAll(/Focus package uri: adding new package folder (.+)/g)].map((match) => match[1].trim());
/**
 * With the Swift extension installed, opening a file of a package makes that extension take the package's folder: it
 * starts a server of its own there, which builds an index into the folder's `.build` and answers for other Swift
 * files too. That is its doing, not VSXcode's: the check says so and removes the folder, so that the windows after
 * hold only what VSXcode leaves.
 */
function removeSwiftExtensionBuild(setup, window) {
    const taken = takenBySwiftExtension(window.swiftExtensionLog);
    const built = path.join(setup.workspace, 'VSXcodeCheckPackage', '.build');
    if (taken.length > 0 || fs.existsSync(built)) {
        note(`the Swift extension took ${taken.map((folder) => path.basename(folder)).join(', ') || 'no folder it logged'} for its own when a file of it was opened${fs.existsSync(built) ? "; its build folder in the local package's folder is removed" : ''}`);
    }
    fs.rmSync(built, { recursive: true, force: true });
}
const hasPackage = (setup) => fs.existsSync(path.join(setup.workspace, 'Package.swift'))
    && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8').includes('// Managed by VSXcode');

/** The xcodebuild processes for the fixture's build folder. */
function buildsRunning(setup) {
    const folder = setup.derivedData.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return spawnSync('pgrep', ['-f', `xcodebuild.*${folder}`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
}

async function checkInMemory(setup) {
    const probe = path.join(setup.workspace, 'One', 'Probe.swift');
    const simulatorLine = lineOf(probe, 'onlyOnSimulator');
    const flip = path.join(setup.workspace, 'One', 'Flip.swift');
    const storeLine = lineOf(path.join(setup.workspace, 'One', 'UsesStore.swift'), 'item.title');
    const written = (files) => files.filter((file) => !setup.filesBefore.includes(file) && !WRITTEN_BY_STEPS.includes(file)
        && !file.startsWith(BUNDLE) && !XCODES_OWN.some((own) => file.startsWith(own)));

    // ── A first open, with nothing built: the first build waits in the script phase ──
    fs.writeFileSync(setup.marker, '');
    let foldersBefore = buildServerFolders();
    const first = await openWindow(setup, 'a first open, in-memory mode', {
        trace: true,
        steps: [
            { do: 'process', name: 'process' },
            // The background builds: the importing file, the first build held, VSXcode's own Build beside it.
            { do: 'open', file: USES },
            { do: 'waitForLog', name: 'firstBuild', pattern: `${STARTED}: nothing is built yet`, timeoutMs: 120000 },
            // The Core Data classes the start left for a refresh change the graph: after it, nothing changes while the
            // user's Build runs, so that build does all a background build would.
            { do: 'waitForLog', name: 'models', pattern: '\\[models\\]: build graph refreshed', timeoutMs: 60000 },
            { do: 'wait', ms: 1000 },
            { do: 'diagnostics', name: 'held', file: USES, lines: [], timeoutMs: 2000 },
            {
                do: 'command', name: 'build', command: 'vsxcode.sidebar.build', meanwhile: [
                    { do: 'waitForLog', name: 'stoppedForBuild', pattern: `${STOPPED} after [\\d.]+ s: your build or run starts`, timeoutMs: 60000 },
                    // The request that waited is answered once the build is gone, with nothing built yet.
                    { do: 'diagnostics', name: 'missing', file: USES, lines: [0], timeoutMs: 60000 },
                    // The user's build waits in the same script phase until here.
                    { do: 'remove', file: setup.marker }
                ]
            },
            { do: 'diagnostics', name: 'clean', file: USES, lines: [], timeoutMs: 60000 },
            { do: 'wait', ms: 3000 },
            { do: 'logCount', name: 'afterBuild', patterns: { started: STARTED, looked: LOOKED } },
            // The Build printed the driver's lines: Xcode's arguments for the two targets it compiled, and the package's target.
            { do: 'waitForLog', name: 'recorded', pattern: `${RECORDED}, 4 target\\(s\\), 3 with Xcode's arguments, changed`, timeoutMs: 30000 },
            { do: 'wait', ms: 2000 },
            { do: 'logCount', name: 'afterRecorded', patterns: { started: STARTED } },
            // The probe target's files.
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
            // The marker is back, so the build the change brings waits: the new diagnostics must not wait for it.
            { do: 'open', file: 'One/Flip.swift' },
            { do: 'diagnostics', name: 'plain', file: 'One/Flip.swift', lines: [lineOf(flip, 'plain branch')], timeoutMs: 60000 },
            { do: 'servers', name: 'serversBefore' },
            // No build may be under way when the marker comes back: the one the change brings is to be the one that waits.
            { do: 'buildsSettled', name: 'settledBeforeFlip' },
            { do: 'write', file: setup.marker, text: '' },
            { do: 'replace', file: PROJECT, find: PROBE_SETTING, with: `${PROBE_SETTING}\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "FLIPPED",` },
            { do: 'diagnostics', name: 'flipped', file: 'One/Flip.swift', lines: [lineOf(flip, 'flipped branch')], timeoutMs: 20000 },
            { do: 'logCount', name: 'whileFlipped', patterns: { started: STARTED, over: `${ENDED}|${STOPPED}` } },
            { do: 'remove', file: setup.marker },
            { do: 'write', file: 'One/Later.swift', text: 'struct LaterThing {\n    let other: OtherThing? = nil\n}\n' },
            { do: 'open', file: 'One/Later.swift' },
            { do: 'hover', name: 'later', file: 'One/Later.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            { do: 'servers', name: 'serversAfter' },
            { do: 'open', file: 'One/Probe.swift' },
            // A crash: the client library starts the server again, and it has to find the build server again.
            { do: 'crashServer', name: 'crash' },
            { do: 'hover', name: 'hoverAgain', file: 'One/Probe.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            // A background build of its own: a function added to the second target and used in the importing file.
            // Written once the builds have settled: a file written within a second after a build's end would count
            // as written while that build ran, and one that started before the two writes would compile between them.
            { do: 'buildsSettled', name: 'settledBeforeAdded' },
            { do: 'logCount', name: 'beforeAdded', patterns: { built: `${ENDED}: exit 0` } },
            { do: 'write', file: KIT, text: `${setup.sources[KIT]}\npublic func addedLater() -> Int {\n    1\n}\n` },
            { do: 'write', file: USES, text: `${setup.sources[USES]}\nfunc usesAddedLater() -> Int {\n    addedLater()\n}\n` },
            { do: 'open', file: USES },
            { do: 'hover', name: 'added', file: USES, find: 'addedLater()', offset: 2, atLeast: 1, timeoutMs: 90000 },
            { do: 'diagnostics', name: 'addedClean', file: USES, lines: [], timeoutMs: 60000 },
            { do: 'logCount', name: 'afterAdded', patterns: { built: `${ENDED}: exit 0` } },
            { do: 'files', name: 'files' },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES },
            // A file of the local package, after every look at what the window holds and at what answers in it: with
            // the Swift extension installed, opening it makes that extension take the package's folder for its own.
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            // The window closes while a background build waits: the marker is back, a file of the second target is
            // saved, and the importing file comes to the front.
            { do: 'buildsSettled', name: 'settledBeforeClose' },
            { do: 'logCount', name: 'beforeClose', patterns: { started: STARTED } },
            { do: 'write', file: setup.marker, text: '' },
            { do: 'append', file: KIT, text: '\n// saved before the window closes\n' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'open', file: USES },
            { do: 'waitForLog', name: 'waitingAtClose', pattern: STARTED, above: { name: 'beforeClose', key: 'started' }, timeoutMs: 60000 }
        ]
    });
    const buildsAfterClose = buildsRunning(setup);
    fs.rmSync(setup.marker, { force: true });
    const { result, log, trace } = first;
    const sent = trace.filter((entry) => entry.kind === 'Sending request' || entry.kind === 'Sending notification');
    const initialize = sent.find((entry) => entry.method === 'initialize')?.body;

    report(IN_MEMORY_BY_RULE.test(log), "the window is in in-memory mode by the rule: no Package.swift of VSXcode's, a fit toolchain",
        (/\[language\] (in-memory|package) mode: [^\n]*/.exec(log) || [])[0]);
    report((result('loaded').loaded || []).length === IN_MEMORY_MODULES.length, "and the host loads the mode's own modules",
        `${(result('loaded').loaded || []).length} of ${IN_MEMORY_MODULES.length}`);

    const messages = (name) => (result(name).found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ') || 'no diagnostics';
    report(result('firstBuild').found === true && result('held').matched === true,
        'with nothing built the first background build starts, and the importing file has no diagnostics while it runs', messages('held'));
    const buildTasks = result('build').tasks || [];
    report(result('stoppedForBuild').found === true, "VSXcode's Build command stops the background build before its own starts");
    report(result('missing').matched === true && /No such module/.test(messages('missing')),
        'the importing file then shows that nothing is built yet', messages('missing'));
    report(buildTasks.length === 1 && buildTasks[0].name === 'Build' && buildTasks[0].exitCode === 0,
        'and the Build task ends with exit code 0, in the build folder the stopped build left',
        buildTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ') || 'no task ended');
    report(result('clean').matched === true, 'after it the importing file is clean, with no edit', messages('clean'));
    const afterBuild = result('afterBuild').counts || {};
    report(afterBuild.started === 1 && afterBuild.looked >= 1, "no background build follows: the user's Build did what one would do",
        `${afterBuild.started} background build(s) started, open files asked to look ${afterBuild.looked} time(s)`);
    const afterRecorded = result('afterRecorded').counts || {};
    report(result('recorded').found === true, "the lines that Build printed give the two targets it compiled Xcode's own arguments and add the package's target",
        "4 targets, 3 of them with Xcode's arguments");
    report(afterRecorded.started === 1, 'and still no background build follows that Build', `${afterRecorded.started} background build(s) started`);

    const diagnostics = result('diagnostics');
    report(diagnostics.matched === true && (diagnostics.found || []).every((entry) => entry.source === 'SourceKit'),
        "the probe file shows the simulator branch's error and no other",
        `${(diagnostics.found || []).map((entry) => `line ${entry.line + 1} [${entry.source}] ${entry.message}`).join(' | ') || 'no diagnostics'}`);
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
    const whileFlipped = result('whileFlipped').counts || {};
    report(result('settledBeforeFlip').settled === true && result('flipped').matched === true && whileFlipped.started - whileFlipped.over === 1,
        'and does so while the build that change brought is still waiting: a changed model is not held for a build',
        `${whileFlipped.started} background build(s) started, ${whileFlipped.over} over; the error moved ${seconds((result('flipped').at || 0) - (result('serversBefore').at || 0))} after the change`);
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

    const builtBefore = (result('beforeAdded').counts || {}).built;
    const builtAfter = (result('afterAdded').counts || {}).built;
    report(result('added').count >= 1 && /addedLater/.test(result('added').text || '') && builtAfter > builtBefore && (result('build').tasks || []).length === 1,
        'a function added to the second target resolves in the importing file once a background build has ended, with no build of the user\'s',
        `${builtAfter - builtBefore} background build(s) ended with exit 0; hover: ${(result('added').text || '').slice(0, 60)}`);
    report(result('addedClean').matched === true, 'and the importing file is clean', messages('addedClean'));

    const files = result('files').files || [];
    report(files.length > 0 && written(files).length === 0, 'the workspace folder gets no Package.swift, .build or settings file', written(files).join(', '));
    const packageHovers = hoversThrough(trace, GREETER);
    report(result('packageHover').count >= 1 && packageHovers.some((text) => /enum PackageWords/.test(text)),
        "a file of the local package gets hover on a type from the package's other file, answered by VSXcode's own server",
        `${result('packageHover').count} result(s) in the window; VSXcode's: ${(packageHovers[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);

    report(result('waitingAtClose').found === true && buildsAfterClose === 0,
        'closing the window while a background build waits leaves no xcodebuild for the build folder',
        result('waitingAtClose').found === true ? `${buildsAfterClose} process(es)` : 'no build was waiting');
    await reportClosed(revived ?? firstProcess, foldersBefore);
    report(fs.existsSync(path.join(setup.indexRoot, 'workspace.json')) && fs.readdirSync(setup.indexRoot).length > 1,
        'the index is kept outside the workspace, under ~/Library/Developer/VSCode/Index', path.basename(setup.indexRoot));
    removeSwiftExtensionBuild(setup, first);

    // ── A reopen: the selection is stored, so the server starts beside the workspace setup; build output exists ──
    // A remote package's sources lie in the scheme's build folder, where no build of this project puts any: the check
    // lays out two files there and files a target for them with the module's own writer, as a build's lines would.
    const checkoutOne = path.join(setup.derivedData, ...CHECKOUT, 'One.swift');
    const elsewhere = path.join(setup.derivedData, ...ELSEWHERE);
    const kept = await addCheckoutTarget(setup);
    foldersBefore = buildServerFolders();
    const reopened = await openWindow(setup, 'the same folder opened again', {
        trace: true,
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'open', file: 'One/UsesStore.swift' },
            { do: 'diagnostics', name: 'store', file: 'One/UsesStore.swift', lines: [storeLine], timeoutMs: 60000 },
            { do: 'waitForLog', name: 'built', pattern: ENDED, timeoutMs: 120000 },
            { do: 'waitForLog', name: 'looked', pattern: LOOKED, timeoutMs: 30000 },
            { do: 'open', file: USES },
            { do: 'diagnostics', name: 'uses', file: USES, lines: [], timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            { do: 'files', name: 'files' },
            // The file that is no checkout's first, while nothing else in the window answers for a Swift file: the
            // Swift extension takes a package's folder for its own once a file of it is opened.
            { do: 'open', file: elsewhere },
            { do: 'wait', ms: 3000 },
            { do: 'hover', name: 'elsewhere', file: elsewhere, find: 'NotServedThing', offset: 2 },
            // The targets that only Xcode's lines give: the one filed for the checkout, and the local package's.
            { do: 'open', file: checkoutOne },
            { do: 'hover', name: 'checkout', file: checkoutOne, find: 'CheckedOutOther', offset: 2, atLeast: 1, timeoutMs: 60000 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            // The window ends on a project file: the next one restores this window's editors, and with a package's
            // file in front the Swift extension would take the package before that window's first step.
            { do: 'open', file: USES },
            { do: 'wait', ms: 1000 }
        ]
    });
    const again = reopened.result('diagnostics');
    report(again.matched === true, "the probe file shows the simulator branch's error again",
        `${seconds(again.at || 0)} after the extensions started`);
    report(reopened.result('hover').count === 1, 'and hover gives exactly one result', `${reopened.result('hover').count} result(s)`);
    report(reopened.result('store').matched === true, 'the Core Data classes are there again');
    report(new RegExp(`${STARTED}: the build output is older than the workspace`).test(reopened.log) && !new RegExp(`${STARTED}: nothing is built yet`).test(reopened.log),
        'with build output from the window before, no request waits for a build: one is owed and runs beside the editor');
    report(reopened.result('built').found === true && reopened.result('looked').found === true && reopened.log.indexOf(LOOKED) > reopened.log.indexOf(ENDED),
        'and open files are asked to look again when it has ended');
    report(reopened.result('uses').matched === true, 'the importing file is clean');
    report(kept === undefined && /serves .* from VSXcode's build server: 5 target\(s\), 4 with Xcode's arguments for simulator/.test(reopened.log),
        "the arguments kept by the window before are served from the start: Xcode's for the two targets it compiled, the package's target and the checkout's",
        kept || (/serves [^\n]* from VSXcode's build server: ([^;\n]*)/.exec(reopened.log) || [])[1]);
    const reopenedSent = reopened.trace.filter((entry) => entry.kind === 'Sending request' || entry.kind === 'Sending notification');
    const aboutElsewhere = reopenedSent.filter((entry) => entry.text.includes(ELSEWHERE.join('/')));
    report(reopened.result('elsewhere').count === 0 && reopenedSent.length > 0 && aboutElsewhere.length === 0,
        "a Swift file in the scheme's build folder that is no checkout's gets no hover, and nothing about it is sent to the server",
        reopenedSent.length === 0 ? 'no message trace' : `${reopened.result('elsewhere').count} result(s); ${[...new Set(aboutElsewhere.map((entry) => entry.method))].join(', ')}`);
    const checkoutHovers = hoversThrough(reopened.trace, path.join(...CHECKOUT, 'One.swift'));
    report(reopened.result('checkout').count >= 1 && checkoutHovers.some((text) => /struct CheckedOutOther/.test(text)),
        "a file of a package's checkout there gets hover on a type from the target's other file, answered by VSXcode's own server",
        `${reopened.result('checkout').count} result(s) in the window; VSXcode's: ${(checkoutHovers[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);
    const packageHoversAgain = hoversThrough(reopened.trace, GREETER);
    report(reopened.result('packageHover').count >= 1 && packageHoversAgain.some((text) => /enum PackageWords/.test(text)),
        "and so does a file of the local package", `${reopened.result('packageHover').count} result(s) in the window; VSXcode's: ${(packageHoversAgain[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);
    report((reopened.result('files').files || []).every((file) => !GENERATED.some((name) => file === name || file.startsWith(`${name}/`))),
        'still nothing generated in the workspace folder');
    await reportClosed(servedProcess(reopened.log), foldersBefore);
    removeSwiftExtensionBuild(setup, reopened);

    // ── Beside the Swift extension: once it takes the local package its own server answers too, and VSXcode offers to turn it off ──
    foldersBefore = buildServerFolders();
    const beside = await openWindow(setup, "the Swift extension's server starts beside VSXcode's", {
        steps: [
            { do: 'swiftFolders', name: 'atStart' },
            { do: 'hover', name: 'served', file: USES, find: 'UsesKit', offset: 2, atLeast: 1, timeoutMs: 120000 },
            // Long enough for a second server to answer, were one running.
            { do: 'wait', ms: 4000 },
            { do: 'hover', name: 'before', file: USES, find: 'UsesKit', offset: 2 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'doubled', file: USES, find: 'UsesKit', offset: 2, atLeast: 2, timeoutMs: 30000 },
            // The folder event that follows the one the notice answers; a listener that waited for the notice's
            // answer would hold it back until the button is pressed, so the step would run into its limit.
            { do: 'swiftFolders', name: 'taken', awaitEvent: { operation: 'focus', folder: PACKAGE_FOLDER }, timeoutMs: 10000 },
            { do: 'acceptNotice', name: 'pressed' },
            { do: 'waitForFile', name: 'settings', file: '.vscode/settings.json', timeoutMs: 15000 },
            { do: 'hover', name: 'after', file: USES, find: 'UsesKit', offset: 2, exactly: 1, timeoutMs: 20000 },
            { do: 'wait', ms: 1000 }
        ]
    });
    const heldAtStart = beside.result('atStart').held;
    report(Array.isArray(heldAtStart) && heldAtStart.length === 0 && beside.result('before').count === 1,
        "the window opens with no folder held by the Swift extension, and a project file's own symbol has one hover result",
        `${JSON.stringify(heldAtStart)}; ${beside.result('before').count} result(s)`);
    const folderEvents = beside.result('taken').events || [];
    const taken = folderEvents.find((event) => event.operation === 'add' && event.folder === PACKAGE_FOLDER);
    const focused = taken && folderEvents.find((event) => event.operation === 'focus' && event.folder === PACKAGE_FOLDER && event.at >= taken.at);
    report(taken !== undefined && beside.result('doubled').count === 2,
        'once a file of the local package is opened the Swift extension takes its folder, and the same symbol has two',
        `${beside.result('doubled').count} result(s); ${folderEvents.map((event) => event.operation).join(', ') || 'no folder event'}`);
    report(/\[swift-extension\] the Swift extension holds a folder here and its language server is on/.test(beside.log), 'VSXcode sees it and says so');
    report(focused !== undefined && focused.at - taken.at <= 3000 && focused.at < (beside.result('pressed').at || 0),
        "the Swift extension's next folder event is not held up by the notice, which is still open",
        focused ? `${focused.at - taken.at} ms after it took the folder, ${seconds((beside.result('pressed').at || 0) - focused.at)} before the notice was answered` : 'no focus event for the folder');
    let besideSettings;
    try { besideSettings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(beside.result('settings').found === true && besideSettings !== undefined && besideSettings[SERVER_OFF] === true && Object.keys(besideSettings).length === 1,
        `the notice's first choice writes ${SERVER_OFF} to the workspace settings and nothing else`, besideSettings ? Object.keys(besideSettings).join(', ') : 'no settings file');
    report(new RegExp(`\\[swift-extension\\] wrote ${SERVER_OFF.replace(/\./g, '\\.')} to the workspace settings`).test(beside.log), "VSXcode's log says so");
    report(beside.result('after').count === 1, 'and the symbol has one hover result again', `${beside.result('after').count} result(s)`);
    await reportClosed(servedProcess(beside.log), foldersBefore);
    // The windows after find the folder as before: the entry goes (VSXcode's own mark of it stays in the profile, for
    // the package-mode window further down), and so does what the Swift extension built.
    fs.rmSync(path.join(setup.workspace, '.vscode'), { recursive: true, force: true });
    removeSwiftExtensionBuild(setup, beside);

    // ── Without the Swift extension: VSXcode's own client is the only one, also for the local package's files ──
    foldersBefore = buildServerFolders();
    const alone = await openWindow(setup, 'in-memory mode without the Swift extension', {
        extensions: setup.extensionsWithoutSwift,
        steps: [
            { do: 'process', name: 'process' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'definition', name: 'definition', file: 'One/Probe.swift', find: 'UILabel', offset: 2 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            // Long enough for a second server to have started, were there one to start.
            { do: 'wait', ms: 4000 },
            { do: 'hover', name: 'packageHoverLater', file: GREETER, find: 'PackageWords', offset: 2 },
            // A build that fails: its error reaches the Problems view through VSXcode's own matcher.
            { do: 'buildsSettled', name: 'settled' },
            { do: 'append', file: KIT, text: BROKEN_LINE },
            { do: 'command', name: 'failedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFailedBuild', file: path.basename(KIT), atLeast: 1, timeoutMs: 20000 },
            { do: 'replace', file: KIT, find: BROKEN_LINE, with: '' },
            { do: 'wait', ms: 1500 },
            // The restart command: another server process, which serves the probe file again with no edit.
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'servers', name: 'serversBefore' },
            { do: 'command', name: 'restart', command: 'vsxcode.restartLanguageServer' },
            { do: 'servers', name: 'serversAfter' },
            { do: 'diagnostics', name: 'diagnosticsAfterRestart', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 60000 },
            { do: 'hover', name: 'hoverAfterRestart', file: 'One/Probe.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(alone.result('process').swiftExtension === false, 'the window has no Swift extension');
    report(alone.result('diagnostics').matched === true && alone.result('hover').count === 1,
        "VSXcode's client serves the project's files: the probe file's error, and one hover result", `${alone.result('hover').count} result(s)`);
    const interface_ = alone.result('definition');
    report(interface_.scheme === EDITOR_SCHEME && interface_.language === 'swift', 'a generated interface is shown as Swift', `${interface_.scheme}, ${interface_.language}`);
    report(alone.result('packageHover').count >= 1 && alone.result('packageHoverLater').count === 1 && /PackageWords/.test(alone.result('packageHoverLater').text || ''),
        "the local package's file gets exactly one hover result on a type from the package's other file", `${alone.result('packageHoverLater').count} result(s)`);
    report(!fs.existsSync(path.join(setup.workspace, 'VSXcodeCheckPackage', '.build')), "and the package's folder gets no build folder: nothing but VSXcode serves it");
    const aloneTasks = alone.result('failedBuild').tasks || [];
    const aloneReported = alone.result('afterFailedBuild').found || [];
    report(aloneTasks.some((task) => task.name === 'Build' && task.exitCode !== 0) && aloneReported.length === 1 && aloneReported[0].source === 'swiftc' && aloneReported[0].severity === 0,
        "a Build made to fail leaves the failing file's error in the Problems view",
        `${aloneTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ')}; ${aloneReported.map((entry) => `[${entry.source}] ${entry.message}`).join(' | ') || 'no entry'}`);
    const serversBefore = alone.result('serversBefore').servers || [];
    const serversAfter = alone.result('serversAfter').servers || [];
    report(serversBefore.length === 1 && serversAfter.length === 1 && serversAfter[0] !== serversBefore[0],
        "the Restart Language Server command brings another server process of VSXcode's", `${serversBefore.length} before, ${serversAfter.length} after`);
    report(alone.result('diagnosticsAfterRestart').matched === true && alone.result('hoverAfterRestart').count === 1 && !/could not start again/.test(alone.log),
        'which serves the probe file again with no edit: its one error, and one hover result', `${alone.result('hoverAfterRestart').count} result(s)`);
    const aloneFiles = alone.result('files').files || [];
    report(aloneFiles.length > 0 && written(aloneFiles).length === 0, 'and nothing is generated in the workspace folder', written(aloneFiles).join(', '));
    await reportClosed(servedProcess(alone.log), foldersBefore);

    // ── What would regenerate Package.swift or write the settings block in package mode: a project-file change, a device pick ──
    foldersBefore = buildServerFolders();
    const picking = await openWindow(setup, 'a project-file change and a device pick', {
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'append', file: PROJECT, text: '\n' },
            { do: 'wait', ms: 5000 },
            { do: 'pickDevice', name: 'pick', waitMs: 12000 },
            { do: 'wait', ms: 3000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(picking.result('pick').settled === 'resolved', 'a device is picked through the device picker', picking.result('pick').settled);
    report(/\[file-watcher\]: build graph refreshed, 5 target\(s\), 4 with Xcode's arguments, unchanged/.test(picking.log),
        'a project-file change that changes nothing refreshes the graph and tells the server nothing',
        (/\[file-watcher\]: build graph refreshed[^\n]*/.exec(picking.log) || [])[0]);
    report(/\[selection\]: build graph refreshed/.test(picking.log), 'the device pick refreshes the graph');
    const pickedFiles = picking.result('files').files || [];
    report(pickedFiles.length > 0 && written(pickedFiles).length === 0, 'and neither writes a file in the workspace folder', written(pickedFiles).join(', '));
    await reportClosed(servedProcess(picking.log), foldersBefore);

    // ── Package mode without the Swift extension: the package is generated, and nothing of that extension's is written ──
    // The folder as an existing workspace of that kind has it: an outdated manifest of VSXcode's, and no settings.
    // By that manifest this window and the next are in package mode.
    for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    const packageAlone = await openWindow(setup, 'package mode without the Swift extension', {
        extensions: setup.extensionsWithoutSwift,
        steps: [
            { do: 'process', name: 'process' },
            { do: 'waitForLog', name: 'configured', pattern: 'the Swift extension is not installed or not enabled', timeoutMs: 120000 },
            { do: 'wait', ms: 3000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(packageAlone.result('process').swiftExtension === false && PACKAGE_BY_MANIFEST.test(packageAlone.log),
        "the window has no Swift extension and is in package mode by VSXcode's manifest");
    report(packageAlone.result('configured').found === true && hasPackage(setup) && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8') !== OUTDATED_MANIFEST,
        'the outdated Package.swift is regenerated');
    report(!(packageAlone.result('files').files || []).some((file) => file.startsWith('.vscode/')), "none of the Swift extension's settings is written",
        (packageAlone.result('files').files || []).filter((file) => file.startsWith('.vscode/')).join(', '));
    report(/the Swift extension is not installed or not enabled/.test(packageAlone.log) && !/could not write|restart failed/.test(packageAlone.log),
        "VSXcode's log says why, and holds no failed write or restart");

    // ── Package mode with the Swift extension, after VSXcode turned its server off in in-memory mode ──
    // The entry as the notice's choice left it; what says that VSXcode wrote it is in the profile since that window.
    fs.mkdirSync(path.join(setup.workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), JSON.stringify({ [SERVER_OFF]: true }, null, 4));
    const serverBack = await openWindow(setup, "package mode after the Swift extension's server was turned off", {
        steps: [
            { do: 'process', name: 'process' },
            { do: 'waitForLog', name: 'removed', pattern: `removed ${SERVER_OFF.replace(/\./g, '\\.')}, which VSXcode wrote here`, timeoutMs: 120000 },
            { do: 'languageServers', name: 'servers', atLeast: 1, timeoutMs: 30000 },
            { do: 'wait', ms: 2000 }
        ]
    });
    report(serverBack.result('process').swiftExtension === true && PACKAGE_BY_MANIFEST.test(serverBack.log), "the window has the Swift extension and is in package mode by VSXcode's manifest");
    report(serverBack.result('removed').found === true && !/destination arguments changed; restarting the language server|restart failed/.test(serverBack.log),
        'VSXcode removes the entry it wrote, and restarts nothing in that window');
    let backSettings = {};
    try { backSettings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(!(SERVER_OFF in backSettings), 'the workspace settings no longer hold it', Object.keys(backSettings).join(', ') || 'no settings');
    // Whatever destination the pick window stored: for a simulator or a device VSXcode's block, for My Mac none of its own.
    const block = Array.isArray(backSettings['swift.buildArguments']) ? backSettings['swift.buildArguments'] : [];
    const servers = serverBack.result('servers').servers || [];
    report(servers.length >= 1 && servers.every((given) => (block.length > 0 ? given.includes(block.join(' ')) : !given.includes('-Xswiftc'))),
        "and the Swift extension's server runs with the workspace's swift.buildArguments as they are now",
        `${servers.length} server(s); ${block.length} argument(s) in the settings; the first got ${(servers[0] || '').split(' ').length} word(s)`);

    // ── Generate Package.swift in an in-memory window: the way into package mode ──
    // After the package-mode windows: with the Swift extension there the command's settings pass also clears what says
    // that VSXcode turned that extension's server off, which the window above needs. The folder holds nothing generated.
    for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    foldersBefore = buildServerFolders();
    const generating = await openWindow(setup, 'Generate Package.swift in an in-memory window', {
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'before', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'buildsSettled', name: 'settled' },
            { do: 'command', name: 'generate', command: 'vsxcode.createFromXcodeproj' },
            { do: 'servers', name: 'own' },
            // Whatever VSXcode's client had reported for the file is gone with it.
            { do: 'diagnostics', name: 'left', file: 'One/Probe.swift', lines: [], timeoutMs: 5000 },
            { do: 'languageServers', name: 'servers', atLeast: 1, timeoutMs: 60000 },
            { do: 'wait', ms: 2000 }
        ]
    });
    report(IN_MEMORY_BY_RULE.test(generating.log) && generating.result('before').matched === true, "the window opens in in-memory mode, with the probe file's error from VSXcode's client");
    report(/\[language\] in-memory mode ends: Package\.swift is generated on request/.test(generating.log) && (generating.result('own').servers || ['?']).length === 0,
        "the command ends the mode: no server of VSXcode's runs after it", `${(generating.result('own').servers || []).length} server(s)`);
    report(generating.result('left').matched === true, "and no entry of its client is left for the probe file",
        (generating.result('left').found || []).map((entry) => `[${entry.source}] ${entry.message}`).join(' | '));
    let generatedSettings = {};
    try { generatedSettings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* none written: My Mac has no block */ }
    // Whatever destination the pick window stored: for a simulator or a device VSXcode's block, for My Mac none of its own.
    const generatedBlock = Array.isArray(generatedSettings['swift.buildArguments']) ? generatedSettings['swift.buildArguments'] : [];
    report(hasPackage(setup) && !/restart failed|could not write/.test(generating.log), "the manifest is written with VSXcode's marker, and the log holds no failed restart or write");
    const generatedServers = generating.result('servers').servers || [];
    report(generatedServers.length >= 1 && generatedServers.every((given) => (generatedBlock.length > 0 ? given.includes(generatedBlock.join(' ')) : !given.includes('-Xswiftc'))),
        "the Swift extension's server comes up with the workspace's swift.buildArguments as the command left them",
        `${generatedServers.length} server(s); ${generatedBlock.length} argument(s) in the settings`);
    await reportClosed(servedProcess(generating.log), foldersBefore);
    removeSwiftExtensionBuild(setup, generating);

    // ── A toolchain without SourceKit-LSP, and a start that fails: none to find, then one that exits at once ──
    const withShim = async (label, lookup, steps) => {
        // Each opens the folder with nothing generated in it: whatever an earlier window generated goes first.
        for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
        const leftovers = written(filesUnder(setup.workspace));
        const before = buildServerFolders();
        const window = await openWindow(setup, label, { environment: shimEnvironment(setup.shim, lookup), steps });
        report(leftovers.length === 0, 'the folder held nothing generated when the window opened', leftovers.join(', '));
        report(!/sourcekit-lsp \(process \d+\) serves|is running again/.test(window.log), 'no server of VSXcode runs');
        const left = [...buildServerFolders()].filter((name) => !before.has(name));
        report(left.length === 0, 'and no build server folder stays', left.join(', '));
        return window;
    };
    const unfit = await withShim('no SourceKit-LSP to find', 'missing', [
        { do: 'waitForFile', name: 'package', file: 'Package.swift', timeoutMs: 120000 },
        { do: 'wait', ms: 2000 }
    ]);
    const byToolchain = /\[language\] package mode: in-memory mode needs sourcekit-lsp[^\n]*/;
    report(byToolchain.test(unfit.log), 'VSXcode says that the in-memory mode needs sourcekit-lsp: the window is in package mode by its toolchain',
        (byToolchain.exec(unfit.log)?.[0] || '').slice(0, 150));
    report(unfit.result('package').found === true && hasPackage(setup), 'and the workspace gets the generated Package.swift, as on an older Xcode');

    const failing = await withShim('a SourceKit-LSP that exits at once', 'broken', [
        { do: 'waitForLog', name: 'failed', pattern: "VSXcode's language support could not start: ", timeoutMs: 120000 },
        { do: 'wait', ms: 3000 },
        { do: 'files', name: 'files' }
    ]);
    const failure = /\[language\] VSXcode's language support could not start: [^\n]*/;
    report(IN_MEMORY_BY_RULE.test(failing.log) && failing.result('failed').found === true, 'in in-memory mode, VSXcode says why its own language support could not start',
        (failure.exec(failing.log)?.[0] || '').slice(0, 150));
    const failingFiles = failing.result('files').files || [];
    report(failingFiles.length > 0 && written(failingFiles).length === 0 && !fs.existsSync(path.join(setup.workspace, 'Package.swift')),
        'and nothing is generated in its place: no Package.swift, no settings file', written(failingFiles).join(', '));
}

async function checkPackage(setup) {
    const foldersBefore = buildServerFolders();
    // The folder as an existing workspace has it: a manifest VSXcode generated some time ago.
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    const { result, log } = await openWindow(setup, 'an existing workspace, package mode', {
        steps: [
            { do: 'process', name: 'process' },
            // The settings are written right before the manifest.
            { do: 'waitForLog', name: 'package', pattern: 'destination arguments changed', timeoutMs: 120000 },
            { do: 'wait', ms: 3000 },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES },
            // What a build reports reaches the Problems view through VSXcode's own matcher.
            { do: 'append', file: KIT, text: BROKEN_LINE },
            { do: 'command', name: 'failedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFailedBuild', file: path.basename(KIT), atLeast: 1, timeoutMs: 20000 },
            { do: 'replace', file: KIT, find: BROKEN_LINE, with: '' },
            { do: 'command', name: 'fixedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFixedBuild', file: path.basename(KIT), exactly: 0, timeoutMs: 20000 }
        ]
    });
    report(PACKAGE_BY_MANIFEST.test(log), "the window is in package mode by VSXcode's manifest in the folder", (/\[language\] (in-memory|package) mode: [^\n]*/.exec(log) || [])[0]);
    report(Array.isArray(result('loaded').loaded) && result('loaded').loaded.length === 0, "and the host loads none of the in-memory mode's modules",
        (result('loaded').loaded || []).map((file) => path.relative(REPO, file)).join(', '));
    report(result('package').found === true && hasPackage(setup) && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8') !== OUTDATED_MANIFEST,
        'the outdated Package.swift is regenerated');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(Array.isArray(settings['swift.buildArguments']) && settings['swift.buildArguments'].includes('-sdk'),
        'and the swift.buildArguments block');
    report(log.length > 0 && !/\[language\] (?!package mode: )/.test(log), "VSXcode's log holds nothing of the in-memory mode beyond the line that names the mode");
    const failedTasks = result('failedBuild').tasks || [];
    const reported = result('afterFailedBuild').found || [];
    report(failedTasks.some((task) => task.name === 'Build' && task.exitCode !== 0) && reported.length === 1 && reported[0].source === 'swiftc' && reported[0].severity === 0
        && /cannot convert value/.test(reported[0].message),
        "a Build made to fail leaves the failing file's error in the Problems view, once, with the source the build tasks always gave",
        `${failedTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ')}; ${reported.map((entry) => `[${entry.source}] ${entry.message}`).join(' | ') || 'no entry'}`);
    report((result('fixedBuild').tasks || []).some((task) => task.name === 'Build' && task.exitCode === 0) && result('afterFixedBuild').matched === true,
        'and the Build that succeeds takes it away', (result('afterFixedBuild').found || []).map((entry) => `[${entry.source}] ${entry.message}`).join(' | '));
    const left = [...buildServerFolders()].filter((name) => !foldersBefore.has(name));
    report(left.length === 0, 'no build server folder appears', left.join(', '));
    report(!fs.existsSync(setup.indexRoot), 'and no index folder for the workspace');
}

/** The build folders under VSXcode's DerivedData that carry the fixture's scheme names. */
function fixtureBuildFolders(setup) {
    try {
        return fs.readdirSync(setup.derivedDataBase).filter((name) => name.startsWith(SCHEME_PREFIX));
    } catch {
        return [];
    }
}

async function main() {
    const setup = prepare(requirements());
    if (fixtureBuildFolders(setup).length > 0) {
        fs.rmSync(setup.root, { recursive: true, force: true });
        stop(`builds into ${setup.derivedDataBase} under its fixture's scheme names and deletes what it built: ${fixtureBuildFolders(setup).join(', ')} exist${fixtureBuildFolders(setup).length === 1 ? 's' : ''} there already. Remove or rename ${fixtureBuildFolders(setup).length === 1 ? 'it' : 'them'} first.`);
    }
    try {
        await (PACKAGE_RUN ? checkPackage(setup) : checkInMemory(setup));
    } finally {
        // The marker goes first: a waiting script of a stopped build ends with it.
        fs.rmSync(setup.marker, { force: true });
        // The index and the generated classes of a temp workspace are of no use to anyone.
        fs.rmSync(setup.indexRoot, { recursive: true, force: true });
        fs.rmSync(setup.codegenRoot, { recursive: true, force: true });
        // Built by this run: none of the name was there at its start.
        for (const name of fixtureBuildFolders(setup)) {
            fs.rmSync(path.join(setup.derivedDataBase, name), { recursive: true, force: true });
        }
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
