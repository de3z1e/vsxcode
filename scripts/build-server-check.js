#!/usr/bin/env node
/**
 * Build server check: does the build server (src/buildServer/server.ts) serve the real SourceKit-LSP from memory?
 *
 * The one-target fixture (scripts/fixtures/build-server/) is laid out in a temp folder. Its probe file holds a
 * different error in each branch of `#if targetEnvironment(simulator)`, so the diagnostics say which destination's
 * arguments the language server got. The compiled server is started in this process with the fixture's build graph
 * for a simulator; Xcode's `sourcekit-lsp` is launched with nothing but `XDG_DATA_HOME` pointing at the server's
 * folder and driven over stdio as an editor that pulls diagnostics. It must find the server, show the simulator
 * branch's error, answer a hover across files, refresh when the model changes to the device graph (and not when it
 * doesn't change), refresh after preparing, keep its index outside the workspace and leave the workspace folder as
 * it was. After the session the server must remove its socket and folder. Its folder carries its process id, and at
 * its start it must remove a folder whose process is gone while leaving the folders of live processes alone.
 *
 * And a file that two targets hold: SourceKit-LSP takes the target whose name sorts first while both list the file
 * among their sources, and the one target that lists it once the other's list has lost it
 * (src/buildServer/sharedSources.ts), which is what VSXcode's rule for such files rests on.
 *
 * And the manifests of a workspace's packages (src/buildServer/packageManifests.ts): the tools-version line read as
 * SwiftPM reads it (the lines measured with `swift package tools-version`), the language mode by tools version, the
 * minimum macOS version of PackageDescription as the library itself states it (`vtool -show-build`) and 10.15 where its
 * interface is missing, the package folders and the events that may change them; then manifests at tools 5.7, 6.0 and
 * 6.2, a macro package's and one with an error, their targets made by the module, served to the real SourceKit-LSP:
 * tagged `not-buildable`, none is prepared or indexed before a file is opened; once opened, each has a hover result on
 * `Package(` and no diagnostics but the error; `swiftc -typecheck` agrees; nothing comes into the package folders.
 *
 * Usage: npm run test:build-server          needs a full Xcode with Swift 6.4 or later
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:build-server` — Check that the build server (`src/buildServer/server.ts`) serves the real SourceKit-LSP
// from memory. The one-target fixture in `scripts/fixtures/build-server/` is laid out in a temp folder; its probe file
// holds a different error in each branch of `#if targetEnvironment(simulator)`. The compiled server is started in the
// check's process with the fixture's build graph for a simulator, and Xcode's `sourcekit-lsp` is launched with only
// `XDG_DATA_HOME` pointing at the server's folder and driven over stdio as an editor that pulls diagnostics. It must
// see: the folder (mode 700), the socket (mode 600, a path that fits a unix socket address) and the connection file
// naming `nc`; the server reached; the simulator branch's error and no other; hover on a type from the other file;
// preparing reaching the owner's callback and a refresh request after it returns (the server answers `{}`: with `null`
// SourceKit-LSP skips that refresh); an equal model bringing no refresh; `changed()` making the next diagnostics
// request ask to prepare again, which none did before it; the device model bringing a refresh, then the device branch's
// error; a file outside the workspace that the target's sources and arguments name, as a source Xcode generates is,
// compiled with the target (the probe document, changed in the editor only, uses what it declares) and, replaced by
// another file under its name, read anew at the next diagnostics request with nothing sent and nothing asked; the index
// written where the server said and the workspace folder unchanged; a clean shutdown; socket and folder gone after
// dispose. The server's folder must carry its process id, and a start must remove a folder left by a process that is
// gone while leaving those of live processes (the check's own, another's) and one whose name carries no id. And a file
// two targets hold (the fixture's target served twice under two names, each with a condition of its own, the probe file
// warning by the condition it sees): while both list it among their sources SourceKit-LSP takes the target whose name
// sorts first, and passed through VSXcode's rule (`src/buildServer/sharedSources.ts`) it is taken as the one target
// that still lists it, the selected one or the one a build has compiled. And the manifests of a workspace's packages
// (`src/buildServer/packageManifests.ts`): the tools-version line read as SwiftPM reads it (ten forms it accepts and
// four it refuses, measured with `swift package tools-version`), the language mode by tools version,
// PackageDescription's minimum macOS version read from its interface as `vtool -show-build` gives the library's, 10.15
// where the interface is missing, the package folders (relative, sorted, the root's left out) and the events that may
// change them, the arguments (SwiftPM's, then the module cache, then the manifest) and the target (not buildable); then
// manifests at tools 5.7, 6.0 and 6.2, a macro package's and one with an error, served to the real SourceKit-LSP: none
// is prepared or indexed before a file is opened, each then has a hover result on `Package(` and no diagnostics but the
// error, `swiftc -typecheck` agrees, and nothing comes into the package folders. Requires a full Xcode with Swift 6.4
// or later; **re-run after every Xcode upgrade**.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURE = path.join(__dirname, 'fixtures', 'build-server');
/** The 104 characters a unix socket path may have on macOS, its terminator included. */
const SOCKET_PATH_LIMIT = 104;

const { buildGraph } = require(path.join(OUT, 'buildServer/buildGraph.js'));
const { startBuildServer } = require(path.join(OUT, 'buildServer/server.js'));
const { oneHolderPerSource } = require(path.join(OUT, 'buildServer/sharedSources.js'));
const manifests = require(path.join(OUT, 'buildServer/packageManifests.js'));
const { compareVersions } = require('./lib/xcodebuild.js');
const { LanguageServer, until, sleep } = require('./lib/language-server.js');

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}


/** Poll until the condition holds; false when it doesn't within the time. */

function filesUnder(folder, relative = '', found = []) {
    for (const entry of fs.readdirSync(path.join(folder, relative), { withFileTypes: true })) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { filesUnder(folder, place, found); } else { found.push(place); }
    }
    return found.sort();
}

/** Where a text first occurs in a file, as a zero-based line and character, `offset` characters in. */
function positionOf(file, needle, offset = 0) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let line = 0; line < lines.length; line += 1) {
        const character = lines[line].indexOf(needle);
        if (character !== -1) { return { line, character: character + offset }; }
    }
    throw new Error(`"${needle}" is not in ${file}`);
}

function environmentOrExit() {
    let sourcekitLSP;
    let swiftVersion;
    try {
        sourcekitLSP = execFileSync('xcrun', ['--find', 'sourcekit-lsp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        swiftVersion = execFileSync('xcrun', ['swiftc', '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            .match(/Apple Swift version (\d+\.\d+)/)?.[1];
    } catch {
        // Reported below.
    }
    if (!sourcekitLSP || !swiftVersion || compareVersions(swiftVersion, '6.4') < 0) {
        console.error(`test:build-server needs a full Xcode with Swift 6.4 or later selected; found ${swiftVersion ? `Swift ${swiftVersion}` : 'no Swift toolchain'}.`);
        process.exit(1);
    }
    return {
        sourcekitLSP,
        swiftVersion,
        developerDir: execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim(),
        architecture: os.arch() === 'x64' ? 'x86_64' : 'arm64'
    };
}

/**
 * The fixture's target served twice under two names, each with a compilation condition of its own; the probe file
 * warns by the condition it sees, so its diagnostics say which target SourceKit-LSP took for it.
 */
async function takenAs(environment, arrange) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-build-server-shared-')));
    const workspace = path.join(root, 'One');
    const storage = path.join(root, 'storage');
    const projectText = fs.readFileSync(path.join(FIXTURE, 'One.xcproj.txt'), 'utf8');
    fs.mkdirSync(path.join(workspace, 'One.xcodeproj'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'One.xcodeproj', 'project.xcproj'), projectText);
    fs.mkdirSync(path.join(workspace, 'One'), { recursive: true });
    const probe = path.join(workspace, 'One', 'Probe.swift');
    fs.writeFileSync(probe, '#if FIRST\n#warning("taken as First")\n#elseif SECOND\n#warning("taken as Second")\n#else\n#warning("taken as neither")\n#endif\nstruct ProbeThing {}\n');
    fs.writeFileSync(path.join(workspace, 'One', 'Other.swift'), 'struct OtherThing {}\n');
    const [one] = buildGraph({
        contents: projectText, projectDir: workspace, configurationName: 'Debug', destination: 'simulator',
        developerDir: environment.developerDir, productsRoot: path.join(storage, 'Products'),
        moduleCachePath: path.join(storage, 'ModuleCache'), toolchainSwiftVersion: environment.swiftVersion,
        hostArchitecture: environment.architecture
    });
    const copy = (name, condition) => ({ ...one, name, moduleName: name, compilerArguments: [...one.compilerArguments.map((argument) => (argument === one.moduleName ? name : argument)), `-D${condition}`] });
    const server = await startBuildServer({ projectDir: workspace, targets: [...arrange([copy('First', 'FIRST'), copy('Second', 'SECOND')])] }, {
        version: '0.0.0-check', indexStorePath: path.join(storage, 'index-store'), indexDatabasePath: path.join(storage, 'index-db'),
        prepare: async () => undefined, logger: () => undefined
    });
    const languageServer = new LanguageServer(environment.sourcekitLSP, { cwd: workspace, env: { ...process.env, XDG_DATA_HOME: server.dataHome } });
    const rootUri = pathToFileURL(workspace).href;
    let seen = 'no diagnostics';
    try {
        await languageServer.request('initialize', {
            processId: process.pid, rootUri, rootPath: workspace, workspaceFolders: [{ uri: rootUri, name: 'One' }],
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            capabilities: {
                general: { positionEncodings: ['utf-16'] },
                textDocument: { publishDiagnostics: { relatedInformation: true }, diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true } },
                workspace: { workspaceFolders: true, configuration: true, diagnostics: { refreshSupport: true } },
                window: { workDoneProgress: true }
            }
        });
        languageServer.notify('initialized', {});
        const uri = pathToFileURL(probe).href;
        languageServer.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'swift', version: 1, text: fs.readFileSync(probe, 'utf8') } });
        for (let attempt = 0; attempt < 40 && seen === 'no diagnostics'; attempt += 1) {
            const pulled = await languageServer.request('textDocument/diagnostic', { textDocument: { uri } }, 60000).catch(() => undefined);
            const messages = ((pulled && pulled.items) || []).map((item) => item.message);
            if (messages.length > 0) { seen = messages.join(' | '); } else { await sleep(500); }
        }
    } finally {
        await languageServer.stop().catch(() => undefined);
        await server.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
    return seen;
}

async function checkSharedFile(environment) {
    console.log('a file two targets hold');
    const asGiven = await takenAs(environment, (targets) => targets);
    report(/taken as First/i.test(asGiven), 'while both list it among their sources, SourceKit-LSP takes the target whose name sorts first', asGiven);
    const selected = await takenAs(environment, (targets) => oneHolderPerSource(targets, { compiled: new Set(), selected: 'Second' }));
    report(/taken as Second/i.test(selected), "served by VSXcode's rule with the other target selected, it is taken as that one, which alone lists it", selected);
    const compiled = await takenAs(environment, (targets) => oneHolderPerSource(targets, { compiled: new Set(['Second']), selected: 'First' }));
    report(/taken as Second/i.test(compiled), 'and as the one a build has compiled, where the other is selected', compiled);
}

/** The rules of src/buildServer/packageManifests.ts that need no language server. */
function checkManifestRules(environment) {
    console.log("the manifests of a workspace's packages");
    const version = (line) => {
        const tools = manifests.readToolsVersion(line);
        return tools ? `${tools.major}.${tools.minor}.${tools.patch}` : undefined;
    };
    // Measured with `swift package tools-version` (Xcode 27.2): what SwiftPM accepts, and what it refuses.
    const accepted = [
        ['// swift-tools-version:5.9', '5.9.0'], ['// swift-tools-version: 5.9', '5.9.0'], ['//swift-tools-version:5.9', '5.9.0'],
        ['//   swift-tools-version:   5.9', '5.9.0'], ['// Swift-Tools-Version: 5.9', '5.9.0'], ['// swift-tools-version:5.9.2', '5.9.2'],
        ['// swift-tools-version:6.0;(xcode-16.0)', '6.0.0'], ['// swift-tools-version:4.0', '4.0.0'], ['// swift-tools-version:4.2', '4.2.0'],
        ['// swift-tools-version:6.3', '6.3.0']
    ];
    const refused = ['// swift-tools-version:6', '/// swift-tools-version:5.9', '// swift-tools-version:5.9 trailing words', '// a comment first'];
    const misread = accepted.filter(([line, expected]) => version(`${line}\nimport PackageDescription\n`) !== expected).map(([line]) => line);
    report(misread.length === 0 && refused.every((line) => version(`${line}\n`) === undefined),
        'a tools-version line is read as SwiftPM reads it: ten forms it accepts, four it refuses', misread.join(' | ') || refused.filter((line) => version(line)).join(' | '));
    const modes = ['4.0', '4.2', '5.0', '5.9', '6.0', '6.3', '7.0'].map((tools) => manifests.manifestLanguageMode(manifests.readToolsVersion(`// swift-tools-version:${tools}`)));
    report(modes.join(' ') === '4 4.2 5 5 6 6 6', 'the language mode: 4 below 4.2, 4.2, then the major, measured to 6.3, and 6 above', modes.join(' '));

    // PackageDescription's own minimum, as the library states it: what SwiftPM checks a manifest for.
    const manifestAPI = manifests.manifestAPIFolder(environment.developerDir);
    const shown = spawnSync('xcrun', ['vtool', '-show-build', path.join(manifestAPI, 'libPackageDescription.dylib')], { encoding: 'utf8' }).stdout || '';
    const slice = shown.split(/architecture /).find((part) => part.startsWith(environment.architecture)) || '';
    const minos = (/minos (\d+(?:\.\d+)*)/.exec(slice) || [])[1];
    const read = manifests.packageDescriptionMinimum(manifestAPI, environment.architecture);
    report(minos !== undefined && read === minos, "PackageDescription's minimum macOS version is read from its interface, as vtool shows the library's", `${read}; vtool: ${minos}`);
    report(manifests.packageDescriptionMinimum(path.join(os.tmpdir(), 'vsxcode-no-such-folder'), environment.architecture) === manifests.FALLBACK_MINIMUM
        && manifests.FALLBACK_MINIMUM === '10.15', "where PackageDescription's interface can't be read, 10.15");

    // The package folders and the events that may change them.
    const workspace = '/w/Proj';
    const folders = manifests.packageFolders(workspace, ['/w/Proj/Packages/Zed/Package.swift', '/w/Proj/Package.swift', '/w/Proj/Packages/Kit/Package.swift', '/w/Other/Package.swift', '/w/Proj/Packages/Kit/Package.swift']);
    report(folders.join(' ') === 'Packages/Kit Packages/Zed', "the package folders are relative and sorted, once each; the workspace folder's own manifest and one outside it are left out", folders.join(' '));
    const skips = (name) => name === 'node_modules' || name.endsWith('.xcodeproj');
    const event = (relative, kind, isFolder = false) => manifests.packageEventOf(relative, kind, () => isFolder, skips);
    const events = [
        event('Packages/Kit/Package.swift', 'created'), event('Packages/Kit/Package.swift', 'deleted'), event('Packages/Kit/Package.swift', 'changed'),
        event('Packages/Moved', 'created', true), event('Packages/Moved', 'deleted'), event('Packages/Kit/Kit.swift', 'created'), event('Packages/Kit/Kit.swift', 'changed'),
        event('.build/checkouts/Dep/Package.swift', 'created'), event('node_modules/tool/Package.swift', 'created'), event('App.xcodeproj/Package.swift', 'created'),
        event('../Elsewhere/Package.swift', 'created'), event('Packages/Kit/notes.txt', 'deleted')
    ];
    report(events.map((each) => each || '-').join(' ') === 'folders folders manifest folders folders - - - - - - -', 'a Package.swift created or deleted, or a folder created or deleted, may change the package folders; a changed one its text; nothing else, and nothing under a dot-folder, a skipped folder or outside',
        events.map((each) => each || '-').join(' '));

    // The arguments: SwiftPM's, then the module cache, then the manifest, last.
    const toolchain = { developerDir: environment.developerDir, architecture: environment.architecture, minimum: '14.0' };
    const list = manifests.manifestArguments('/w/Proj/Packages/Kit/Package.swift', manifests.readToolsVersion('// swift-tools-version:5.9'), toolchain, '/cache');
    const after = (flag) => list[list.indexOf(flag) + 1];
    report(list[list.length - 1] === '/w/Proj/Packages/Kit/Package.swift' && list[list.length - 3] === '-module-cache-path' && list[list.length - 2] === '/cache'
        && after('-swift-version') === '5' && after('-package-description-version') === '5.9.0' && after('-target') === `${environment.architecture}-apple-macosx14.0`
        && after('-module-name') === 'main' && list.includes(manifestAPI),
        "a manifest's arguments: SwiftPM's, with its language and package-description versions, then the module cache, then the manifest, last", list.slice(-6).join(' '));
    const target = manifests.manifestTarget('/w/Proj', path.join('Packages', 'Kit'), '// swift-tools-version:5.9', toolchain, '/cache');
    report(target !== undefined && target.name === 'Packages/Kit/Package.swift' && JSON.stringify(target.sources) === JSON.stringify(['/w/Proj/Packages/Kit/Package.swift'])
        && target.notBuildable === true && target.dependencies.length === 0 && target.platform === 'macOS'
        && manifests.manifestTarget('/w/Proj', 'Bad', '// a comment first', toolchain, '/cache') === undefined,
        "a manifest's target is named by its folder and file, holds the manifest alone and is not buildable; a line SwiftPM refuses gets none", target && target.name);
}

/**
 * Manifests at three tools versions, a macro package's and one with an error, served to the real SourceKit-LSP with the
 * targets the module makes: nothing prepared or indexed before a file is opened, then answers, no diagnostics but the
 * error, `swiftc -typecheck` in agreement, and nothing written into the package folders.
 */
async function checkManifestsServed(environment) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-build-server-manifests-')));
    const workspace = path.join(root, 'Work');
    const storage = path.join(root, 'storage');
    const moduleCache = path.join(storage, 'ModuleCache');
    const plain = (name, tools) => `// swift-tools-version: ${tools}\nimport PackageDescription\n\nlet package = Package(\n    name: "${name}",\n    products: [.library(name: "${name}", targets: ["${name}"])],\n    targets: [.target(name: "${name}")]\n)\n`;
    const cases = [
        { folder: 'Kit57', text: plain('Kit57', '5.7') },
        { folder: 'Kit60', text: plain('Kit60', '6.0') },
        { folder: path.join('Packages', 'Kit62'), text: plain('Kit62', '6.2') },
        { folder: 'Macros', text: '// swift-tools-version: 6.0\nimport PackageDescription\nimport CompilerPluginSupport\n\nlet package = Package(\n    name: "Macros",\n    platforms: [.macOS(.v13)],\n    targets: [.macro(name: "MacrosPlugin", dependencies: [])]\n)\n' },
        { folder: 'Broken', text: `${plain('Broken', '6.0')}let wrong: Int = "text"\n`, error: true }
    ];
    const toolchain = manifests.manifestToolchain(environment.developerDir, environment.architecture);
    for (const entry of cases) {
        entry.manifest = path.join(workspace, entry.folder, 'Package.swift');
        fs.mkdirSync(path.dirname(entry.manifest), { recursive: true });
        fs.writeFileSync(entry.manifest, entry.text);
        entry.target = manifests.manifestTarget(workspace, entry.folder, entry.text.split('\n')[0], toolchain, moduleCache);
    }
    const before = filesUnder(workspace);
    report(cases.every((entry) => entry.target && entry.target.notBuildable === true && entry.target.sources.length === 1 && entry.target.sources[0] === entry.manifest),
        "each manifest's target holds the manifest alone and is not buildable", cases.map((entry) => entry.target && entry.target.name).join(', '));
    const checked = cases.map((entry) => spawnSync('xcrun', ['swiftc', '-typecheck', ...entry.target.compilerArguments], { cwd: path.dirname(entry.manifest), encoding: 'utf8' }).status);
    report(cases.every((entry, index) => (checked[index] === 0) !== Boolean(entry.error)), "swiftc -typecheck passes with each target's arguments, and fails for the manifest with an error",
        cases.map((entry, index) => `${entry.folder}: exit ${checked[index]}`).join(', '));

    const prepared = [];
    const server = await startBuildServer({ projectDir: workspace, targets: cases.map((entry) => entry.target) }, {
        version: '0.0.0-check', indexStorePath: path.join(storage, 'index-store'), indexDatabasePath: path.join(storage, 'index-db'),
        prepare: async (names) => { prepared.push(...names); }, logger: () => undefined
    });
    const languageServer = new LanguageServer(environment.sourcekitLSP, { cwd: workspace, env: { ...process.env, XDG_DATA_HOME: server.dataHome } });
    const rootUri = pathToFileURL(workspace).href;
    // Index units whose bytes name a manifest: what the background index made of one.
    const unitsNamingManifests = () => {
        const units = path.join(storage, 'index-store', 'v5', 'units');
        return fs.existsSync(units) ? fs.readdirSync(units).filter((name) => fs.readFileSync(path.join(units, name)).includes(Buffer.from('Package.swift'))).length : 0;
    };
    try {
        await languageServer.request('initialize', {
            processId: process.pid, rootUri, rootPath: workspace, workspaceFolders: [{ uri: rootUri, name: 'Work' }],
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            capabilities: {
                general: { positionEncodings: ['utf-16'] },
                textDocument: { publishDiagnostics: { relatedInformation: true }, diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true }, hover: { contentFormat: ['markdown', 'plaintext'] } },
                workspace: { workspaceFolders: true, configuration: true, diagnostics: { refreshSupport: true } },
                window: { workDoneProgress: true }
            }
        });
        languageServer.notify('initialized', {});
        // Untagged, the background index asked to prepare every manifest and indexed one within 15 s (measured).
        await sleep(15000);
        report(prepared.length === 0 && unitsNamingManifests() === 0, 'before a file is opened, SourceKit-LSP prepares no manifest and its background index takes none',
            `${prepared.length} prepared; ${unitsNamingManifests()} unit(s)`);
        for (const entry of cases) {
            const uri = pathToFileURL(entry.manifest).href;
            languageServer.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'swift', version: 1, text: entry.text } });
            entry.messages = [];
            for (let attempt = 0; attempt < (entry.error ? 40 : 6); attempt += 1) {
                const pulled = await languageServer.request('textDocument/diagnostic', { textDocument: { uri } }, 60000).catch(() => undefined);
                entry.messages = ((pulled && pulled.items) || []).map((item) => item.message);
                if (entry.messages.length > 0) { break; }
                await sleep(500);
            }
            const place = positionOf(entry.manifest, 'Package(', 2);
            const hover = await languageServer.request('textDocument/hover', { textDocument: { uri }, position: place }, 60000).catch(() => undefined);
            entry.hover = hover && hover.contents ? (typeof hover.contents === 'string' ? hover.contents : hover.contents.value || '') : '';
        }
        report(cases.every((entry) => /class Package/.test(entry.hover)), 'once opened, each manifest has a hover result on Package(', cases.filter((entry) => !/class Package/.test(entry.hover)).map((entry) => entry.folder).join(', '));
        report(cases.every((entry) => (entry.error ? entry.messages.some((message) => /cannot convert value of type 'String'/i.test(message)) : entry.messages.length === 0)),
            "no diagnostics but the error of the manifest that has one", cases.map((entry) => `${entry.folder}: ${entry.messages.join(' | ') || 'none'}`).join('; ').slice(0, 300));
        const after = filesUnder(workspace);
        report(JSON.stringify(after) === JSON.stringify(before), 'nothing comes into the package folders', after.filter((file) => !before.includes(file)).join(', '));
    } finally {
        await languageServer.stop().catch(() => undefined);
        await server.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function main() {
    const environment = environmentOrExit();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-build-server-')));
    const workspace = path.join(root, 'One');
    const storage = path.join(root, 'storage');
    const projectText = fs.readFileSync(path.join(FIXTURE, 'One.xcproj.txt'), 'utf8');
    fs.mkdirSync(path.join(workspace, 'One.xcodeproj'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'One.xcodeproj', 'project.xcproj'), projectText);
    for (const [relative, text] of Object.entries(JSON.parse(fs.readFileSync(path.join(FIXTURE, 'sources.json'), 'utf8')).files)) {
        fs.mkdirSync(path.dirname(path.join(workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(workspace, relative), text);
    }
    const workspaceBefore = filesUnder(workspace);

    const modelFor = (destination) => ({
        projectDir: workspace,
        targets: buildGraph({
            contents: projectText, projectDir: workspace, configurationName: 'Debug', destination,
            developerDir: environment.developerDir, productsRoot: path.join(storage, 'Products'),
            moduleCachePath: path.join(storage, 'ModuleCache'), toolchainSwiftVersion: environment.swiftVersion,
            hostArchitecture: environment.architecture
        })
    });
    const simulatorModel = modelFor('simulator');
    const deviceModel = modelFor('device');

    const log = [];
    /** Each call of the server's prepare callback, with the time it resolved. */
    const prepared = [];
    const indexStore = path.join(storage, 'index-store');
    let languageServer;
    let server;
    // Other hosts' leftovers: one whose host exited, one of a live process, one whose name carries no process id.
    const exited = spawnSync('/usr/bin/true').pid;
    const bystander = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
    const leftovers = {
        abandoned: path.join(os.tmpdir(), `vsxcode-bsp-${exited}-Check1`),
        live: path.join(os.tmpdir(), `vsxcode-bsp-${process.pid}-Check2`),
        unnamed: path.join(os.tmpdir(), 'vsxcode-bsp-Check3'),
        // A live process that isn't this one: its folder is kept because the process runs, not because it is ours.
        other: path.join(os.tmpdir(), `vsxcode-bsp-${bystander.pid}-Check4`)
    };
    for (const folder of Object.values(leftovers)) {
        fs.mkdirSync(path.join(folder, 'bsp'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'bsp', 'vsxcode.json'), '{}\n');
    }
    try {
        console.log('the server');
        server = await startBuildServer(simulatorModel, {
            version: '0.0.0-check',
            indexStorePath: indexStore,
            indexDatabasePath: path.join(storage, 'index-db'),
            prepare: async (names) => {
                await sleep(300);
                prepared.push({ names, at: Date.now() });
            },
            logger: (message) => log.push(message)
        });
        report(!fs.existsSync(leftovers.abandoned), 'starting removes the folder a host that is gone left behind');
        report(fs.existsSync(leftovers.live) && fs.existsSync(leftovers.other) && fs.existsSync(leftovers.unnamed),
            'and leaves the folders of live processes, its own and another, and one that names no process');
        report(new RegExp(`^vsxcode-bsp-${process.pid}-[A-Za-z0-9]{6}$`).test(path.basename(server.dataHome)),
            'its own folder carries its process id from the start', path.basename(server.dataHome));
        const socket = path.join(server.dataHome, 'bsp.sock');
        const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);
        report(mode(server.dataHome) === '700', 'its folder is the user\'s alone', `mode ${mode(server.dataHome)}`);
        report(fs.statSync(socket).isSocket() && mode(socket) === '600', 'its socket is the user\'s alone', `mode ${mode(socket)}`);
        report(Buffer.byteLength(socket) < SOCKET_PATH_LIMIT, 'the socket path fits a unix socket address', `${Buffer.byteLength(socket)} of ${SOCKET_PATH_LIMIT - 1} bytes`);
        const connectionFile = JSON.parse(fs.readFileSync(path.join(server.dataHome, 'bsp', 'vsxcode.json'), 'utf8'));
        report(JSON.stringify(connectionFile.argv) === JSON.stringify(['/usr/bin/nc', '-U', socket]) && fs.existsSync('/usr/bin/nc'),
            'the connection file reaches the socket with nc', JSON.stringify(connectionFile.argv));

        console.log('SourceKit-LSP against it');
        languageServer = new LanguageServer(environment.sourcekitLSP, { cwd: workspace, env: { ...process.env, XDG_DATA_HOME: server.dataHome } });
        const rootUri = pathToFileURL(workspace).href;
        await languageServer.request('initialize', {
            processId: process.pid,
            rootUri,
            rootPath: workspace,
            workspaceFolders: [{ uri: rootUri, name: 'One' }],
            // Background preparation is what calls buildTarget/prepare, and background indexing what writes the index.
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            capabilities: {
                general: { positionEncodings: ['utf-16'] },
                textDocument: {
                    publishDiagnostics: { relatedInformation: true },
                    diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true },
                    hover: { contentFormat: ['markdown', 'plaintext'] }
                },
                workspace: { workspaceFolders: true, configuration: true, diagnostics: { refreshSupport: true } },
                window: { workDoneProgress: true }
            }
        });
        languageServer.notify('initialized', {});

        const probe = path.join(workspace, 'One', 'Probe.swift');
        const probeUri = pathToFileURL(probe).href;
        const simulatorLine = positionOf(probe, 'onlyOnSimulator').line;
        const deviceLine = positionOf(probe, 'onlyOnDevice').line;
        languageServer.notify('textDocument/didOpen', { textDocument: { uri: probeUri, languageId: 'swift', version: 1, text: fs.readFileSync(probe, 'utf8') } });

        const onSimulator = await languageServer.diagnosticsOnLines(probeUri, [simulatorLine], 60000);
        report(log.some((line) => line.includes('SourceKit-LSP connected') && line.includes(rootUri)), 'it finds the server through XDG_DATA_HOME');
        report(onSimulator.matched, 'the probe file shows the simulator branch\'s error and no other', onSimulator.summary);

        const hover = await languageServer.request('textDocument/hover', { textDocument: { uri: probeUri }, position: positionOf(probe, 'OtherThing', 2) });
        const hoverText = hover ? (typeof hover.contents === 'string' ? hover.contents : hover.contents.value || JSON.stringify(hover.contents)) : '';
        report(hoverText.includes('struct OtherThing'), 'hover resolves a type declared in the other file', hoverText.replace(/\s+/g, ' ').slice(0, 80));

        const refreshedAfterPreparing = await until(() => prepared.length > 0 && languageServer.refreshesSince(prepared[0].at).length > 0, 30000);
        report(prepared.length > 0 && prepared.every((call) => JSON.stringify(call.names) === JSON.stringify(['One'])),
            'preparing reaches the owner\'s callback with the target\'s name', `${prepared.length} call(s)`);
        report(refreshedAfterPreparing, 'it asks for a refresh once preparing has returned');

        // Quiet first, so a refresh that follows an earlier preparation isn't counted against the unchanged model.
        await until(() => languageServer.requests.length > 0 && Date.now() - languageServer.requests[languageServer.requests.length - 1].at > 2000, 30000);
        const beforeSame = Date.now();
        const sameChanged = server.update(modelFor('simulator'));
        await sleep(1500);
        report(sameChanged === false && languageServer.refreshesSince(beforeSame).length === 0,
            'an equal model changes nothing and brings no refresh', `update returned ${sameChanged}, ${languageServer.refreshesSince(beforeSame).length} refresh request(s)`);

        // `changed()`: the notice although the model is the same. SourceKit-LSP then takes the target's preparation for
        // out of date, so the next diagnostics request asks to prepare it; before the notice it doesn't.
        const preparedBefore = prepared.length;
        await languageServer.diagnostics(probeUri);
        await sleep(500);
        const quiet = prepared.length === preparedBefore;
        server.changed();
        // The notice and the request travel on different connections: asked until the notice has been taken.
        const askedAgain = await until(async () => {
            await languageServer.diagnostics(probeUri);
            return prepared.length > preparedBefore;
        }, 20000, 300);
        report(quiet && askedAgain, 'changed() sends the notice with the model unchanged: a diagnostics request then asks to prepare again, and none did before',
            `${prepared.length - preparedBefore} call(s) after the notice${quiet ? '' : '; one came before it'}`);
        // Quiet again before the next case counts refresh requests.
        await until(() => Date.now() - languageServer.requests[languageServer.requests.length - 1].at > 2000, 30000);

        const beforeDevice = Date.now();
        const deviceChanged = server.update(deviceModel);
        const refreshed = await until(() => languageServer.refreshesSince(beforeDevice).length > 0, 30000);
        report(deviceChanged === true && refreshed, 'the device model brings a refresh request',
            refreshed ? `after ${languageServer.refreshesSince(beforeDevice)[0].at - beforeDevice} ms` : `update returned ${deviceChanged}`);
        const onDevice = await languageServer.diagnosticsOnLines(probeUri, [deviceLine], 60000);
        report(onDevice.matched, 'the probe file then shows the device branch\'s error and no other', onDevice.summary);

        // A source Xcode generates in a build, as VSXcode serves it: a file outside the workspace, among the target's
        // sources and arguments. A build replaces it by another file under the same name, of which the editor reports
        // nothing. The probe document uses it in the editor only, so the workspace stays as it is.
        const generated = path.join(storage, 'Generated', 'GeneratedThing.swift');
        fs.mkdirSync(path.dirname(generated), { recursive: true });
        fs.writeFileSync(generated, 'enum GeneratedThing {\n    static let first = 1\n}\n');
        const withGenerated = { ...deviceModel, targets: deviceModel.targets.map((target) => ({ ...target, sources: [...target.sources, generated], compilerArguments: [...target.compilerArguments, generated] })) };
        const probeText = fs.readFileSync(probe, 'utf8');
        const usingLine = probeText.split('\n').length - 1;
        server.update(withGenerated);
        languageServer.notify('textDocument/didChange', { textDocument: { uri: probeUri, version: 2 }, contentChanges: [{ text: `${probeText}let usesGenerated: Int = GeneratedThing.first\n` }] });
        const withIt = await languageServer.diagnosticsOnLines(probeUri, [deviceLine], 60000);
        report(withIt.matched, 'a file outside the workspace that the arguments name is compiled with the target: a use of what it declares is no error', withIt.summary);
        await until(() => Date.now() - languageServer.requests[languageServer.requests.length - 1].at > 2000, 30000);
        const beforeReplaced = Date.now();
        const preparedBeforeReplaced = prepared.length;
        const firstFile = fs.statSync(generated).ino;
        fs.writeFileSync(`${generated}.new`, 'enum GeneratedThing {\n    static let second = 2\n}\n');
        fs.renameSync(`${generated}.new`, generated);
        const replaced = await languageServer.diagnosticsOnLines(probeUri, [deviceLine, usingLine].sort((left, right) => left - right), 30000);
        report(replaced.matched && fs.statSync(generated).ino !== firstFile && languageServer.refreshesSince(beforeReplaced).length === 0 && prepared.length === preparedBeforeReplaced,
            'replaced by another file under its name, it is read anew at the next diagnostics request, with nothing sent and nothing asked', replaced.summary);
        // Back as it was, for what follows.
        languageServer.notify('textDocument/didChange', { textDocument: { uri: probeUri, version: 3 }, contentChanges: [{ text: probeText }] });
        server.update(deviceModel);
        const afterwards = await languageServer.diagnosticsOnLines(probeUri, [deviceLine], 60000);
        report(afterwards.matched, 'without it the probe file shows the device branch\'s error alone again', afterwards.summary);

        const indexed = await until(() => fs.existsSync(indexStore) && fs.readdirSync(indexStore).length > 0, 30000, 250);
        report(indexed, 'the index is written where the server said');
        const workspaceAfter = filesUnder(workspace);
        report(JSON.stringify(workspaceAfter) === JSON.stringify(workspaceBefore), 'the workspace folder holds what it held',
            workspaceAfter.filter((file) => !workspaceBefore.includes(file)).join(', '));

        console.log('the end of the session');
        const exited = await languageServer.stop();
        languageServer = undefined;
        report(exited !== undefined && exited.code === 0, 'SourceKit-LSP shuts down cleanly', exited ? `exit ${exited.code}` : 'had to be killed');
        report(await until(() => log.some((line) => line.includes('SourceKit-LSP disconnected')), 5000), 'the server sees the connection close');
        const dataHome = server.dataHome;
        await server.dispose();
        await server.dispose();
        server = undefined;
        report(!fs.existsSync(socket) && !fs.existsSync(dataHome), 'disposing removes the socket and the folder');
    } finally {
        if (languageServer) { languageServer.child.kill('SIGKILL'); }
        if (server) { await server.dispose(); }
        for (const folder of Object.values(leftovers)) { fs.rmSync(folder, { recursive: true, force: true }); }
        bystander.kill();
    }

    await checkSharedFile(environment);
    checkManifestRules(environment);
    await checkManifestsServed(environment);

    if (failures > 0) {
        console.log(`        work folder kept in ${root}`);
        console.log(`        the server's log: ${log.join(' | ') || 'empty'}`);
        console.log(`\n${failures} build server failure(s).`);
        process.exit(1);
    }
    fs.rmSync(root, { recursive: true, force: true });
    console.log('\nBuild server OK.');
}

main().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
