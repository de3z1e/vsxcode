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
 * Usage: npm run test:build-server          needs a full Xcode with Swift 6.4 or later
 */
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
