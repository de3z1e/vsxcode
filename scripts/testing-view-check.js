'use strict';
/**
 * npm run test:testing-view — the Testing view's tree (src/utils/testTree.ts) and how its ids reach xcodebuild.
 *
 * (a) Needs no Xcode. The tree from SourceKit-LSP's recorded answer (scripts/fixtures/testing-view/workspace-tests.json,
 *     which part (b) records with `--update` on the background-build fixture plus Discovery.swift):
 *     - ids, labels, ranges and the target level, with Swift Testing left out and a class without tests kept;
 *     - a module named otherwise than its target, and an item of no known module left out;
 *     - a test file two test targets hold, listed under both whatever module the answer names;
 *     - two targets of one module, placed by file, and the target a console line names among them.
 *     It also covers the scan (the discovery of package mode) on the fixture's files, and `DiscoveryQueue`'s rules.
 * (b) Needs Xcode with Swift 6.4 or later. Xcode's SourceKit-LSP against VSXcode's build server, on a temp copy of the
 *     background-build fixture with Discovery.swift:
 *     - only the test target is tagged `test`;
 *     - the answer equals the recorded one (`--update` rewrites it: review that diff), and its tree is the expected one;
 *     - a model update that adds a file under the synchronized Tests folder brings `workspace/tests/refresh`, and the
 *       file's tests are then listed.
 * (c) Also needs an iOS 27+ simulator, and is reported as skipped without one. The copy is built for testing, then run
 *     with `test-without-building` and a class id and a method id of the tree. The console's lines map back onto
 *     exactly those tests.
 *
 * Re-run after every Xcode upgrade: SourceKit-LSP's answer and xcodebuild's identifiers are Xcode's.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURE = path.join(__dirname, 'fixtures', 'testing-view');
const BACKGROUND = path.join(__dirname, 'fixtures', 'background-build');
const RECORDED = path.join(FIXTURE, 'workspace-tests.json');
const UPDATE = process.argv.includes('--update');
/** How the recorded answer names the workspace, which a run replaces with its own folder. */
const WORKSPACE_URL = 'file:///WORKSPACE';
const TEST_TARGET = 'VSXcodeCheckTests';
const PROJECT_FILE = 'VSXcodeCheck.xcodeproj/project.xcproj';

const { testTreeFromSourceKit, scanTestFiles, consoleTestId, DiscoveryQueue } = require(path.join(OUT, 'utils', 'testTree.js'));
const { buildGraph } = require(path.join(OUT, 'buildServer', 'buildGraph.js'));
const { startBuildServer } = require(path.join(OUT, 'buildServer', 'server.js'));
const { compareVersions, pickSimulator } = require('./lib/xcodebuild.js');
const { LanguageServer, until, sleep } = require('./lib/language-server.js');

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
/** The value with every object's keys in order: SourceKit-LSP's encoder gives them in no fixed one. */
const canonical = (value) => (Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value);

/** The ids of a tree, depth first, with each node's label: what the view shows. */
function outline(nodes, into = []) {
    for (const node of nodes) {
        into.push(`${node.id} | ${node.label}`);
        outline(node.children, into);
    }
    return into;
}

/** The recorded answer with its workspace URL replaced by a folder's. */
function answerFor(root) {
    const text = fs.readFileSync(RECORDED, 'utf8').split(WORKSPACE_URL).join(pathToFileURL(root).href);
    return JSON.parse(text);
}

/** The tree Discovery.swift and the fixture's KitTests.swift give under one test target, as the view should list it. */
function expectedOutline(target) {
    return [
        `${target} | ${target}`,
        `${target}/SandboxBase | SandboxBase`,
        `${target}/BaseWithTest | BaseWithTest`,
        `${target}/BaseWithTest/testInheritedFromBase | testInheritedFromBase()`,
        `${target}/DerivedCase | DerivedCase`,
        `${target}/DerivedCase/testOwn | testOwn()`,
        `${target}/DerivedCase/testInExtension | testInExtension()`,
        `${target}/OnSandbox | OnSandbox`,
        `${target}/OnSandbox/testOnSandbox | testOnSandbox()`,
        `${target}/KitTests | KitTests`,
        `${target}/KitTests/testShout | testShout()`
    ];
}

// ── (a) no Xcode ─────────────────────────────────────────────────

function checkTree() {
    console.log('the tree from SourceKit-LSP\'s recorded answer');
    if (!fs.existsSync(RECORDED)) {
        report(false, 'the recorded answer is there', `${path.relative(REPO, RECORDED)} is missing: run with --update`);
        return;
    }
    const root = '/check/One';
    const items = answerFor(root);
    const discovery = path.join(root, 'Tests', 'Discovery.swift');
    const kitTests = path.join(root, 'Tests', 'KitTests.swift');
    const target = (name, moduleName, sources) => ({ name, moduleName, sources });

    const single = testTreeFromSourceKit(items, [target(TEST_TARGET, TEST_TARGET, [discovery, kitTests])]);
    report(same(outline(single.nodes), expectedOutline(TEST_TARGET)) && single.leftOut === 0,
        'every XCTest class and method under its target, a base without tests kept, Swift Testing left out',
        outline(single.nodes).join(' ; '));
    const own = single.nodes[0]?.children.find((node) => node.id === `${TEST_TARGET}/DerivedCase`)?.children.find((node) => node.id.endsWith('/testOwn'));
    const recordedOwn = items.flatMap((item) => item.children || []).find((child) => child.id.endsWith('DerivedCase/testOwn()'));
    report(Boolean(own && recordedOwn && own.file === discovery && own.range.startLine === recordedOwn.location.range.start.line
        && own.range.endCharacter === recordedOwn.location.range.end.character),
    'a method keeps its file and SourceKit-LSP\'s range', own ? `${own.file} ${JSON.stringify(own.range)}` : 'no testOwn');
    const extension = single.nodes[0]?.children.find((node) => node.id === `${TEST_TARGET}/DerivedCase`)?.children.find((node) => node.id.endsWith('/testInExtension'));
    report(Boolean(extension && extension.range.startLine > own.range.startLine), 'a method of an extension keeps the extension\'s line',
        extension ? `line ${extension.range.startLine + 1}` : 'missing');

    const renamed = testTreeFromSourceKit(items, [target('Kit Tests', TEST_TARGET, [discovery, kitTests])]);
    report(same(outline(renamed.nodes), expectedOutline('Kit Tests')), 'a target whose module is named otherwise: ids by the target\'s name',
        outline(renamed.nodes).slice(0, 3).join(' ; '));

    const stranger = testTreeFromSourceKit([...items, { id: 'Elsewhere.Foreign', label: 'Foreign', style: 'XCTest', children: [] }],
        [target(TEST_TARGET, TEST_TARGET, [discovery, kitTests])]);
    report(stranger.leftOut === 1 && !outline(stranger.nodes).some((line) => line.includes('Foreign')), 'an item of no test target\'s module is left out and counted',
        `left out ${stranger.leftOut}`);

    // A test file two targets hold: SourceKit-LSP lists it once, under the keeper's module.
    const both = [target('AppTests', 'AppTests', [discovery, kitTests]), target('AppTestsMac', 'AppTestsMac', [discovery, kitTests])];
    const asKeeper = (module) => JSON.parse(JSON.stringify(items).split(`"${TEST_TARGET}.`).join(`"${module}.`));
    const keptByFirst = testTreeFromSourceKit(asKeeper('AppTests'), both);
    const keptBySecond = testTreeFromSourceKit(asKeeper('AppTestsMac'), both);
    report(same(outline(keptByFirst.nodes), [...expectedOutline('AppTests'), ...expectedOutline('AppTestsMac')]),
        'a test file two test targets hold is listed under both', outline(keptByFirst.nodes).filter((line) => !line.includes('/')).join(' ; '));
    report(same(outline(keptBySecond.nodes), outline(keptByFirst.nodes)), 'and the tree stays when the other target keeps the file');

    // Two targets of one module, each with a file of its own.
    const split = testTreeFromSourceKit(items, [target('TestsA', TEST_TARGET, [discovery]), target('TestsB', TEST_TARGET, [kitTests])]);
    const lines = outline(split.nodes);
    report(lines.includes('TestsA/DerivedCase/testOwn | testOwn()') && lines.includes('TestsB/KitTests/testShout | testShout()')
        && !lines.some((line) => line.startsWith('TestsA/KitTests')) && !lines.some((line) => line.startsWith('TestsB/DerivedCase')),
    'two targets of one module: each item under the target that holds its file', lines.filter((line) => line.split('/').length === 2).join(' ; '));
    const ids = new Set(lines.map((line) => line.split(' | ')[0]));
    const ofModule = (module) => (module === TEST_TARGET ? ['TestsB', 'TestsA'] : []);
    report(consoleTestId(`${TEST_TARGET}.KitTests`, 'testShout', ofModule, ['TestsA', 'TestsB'], (id) => ids.has(id)) === 'TestsB/KitTests/testShout'
        && consoleTestId(`${TEST_TARGET}.DerivedCase`, 'testOwn', ofModule, ['TestsA', 'TestsB'], (id) => ids.has(id)) === 'TestsA/DerivedCase/testOwn',
    'a console line names the item of the module\'s target that holds it');
    const shared = new Set(outline(keptByFirst.nodes).map((line) => line.split(' | ')[0]));
    report(consoleTestId('AppTests.KitTests', 'testShout', (module) => [module], ['AppTests', 'AppTestsMac'], (id) => shared.has(id)) === 'AppTests/KitTests/testShout'
        && consoleTestId('KitTests', 'testShout', () => [], ['AppTestsMac', 'AppTests'], (id) => shared.has(id)) === 'AppTests/KitTests/testShout'
        && consoleTestId('Other.KitTests', 'testShout', () => [], ['AppTests'], (id) => shared.has(id)) === undefined,
    'its module\'s target first, the first by name among several, none for an unknown module');
}

function checkScan() {
    console.log('the scan (package mode\'s discovery)');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-testing-view-scan-')));
    try {
        const tests = path.join(root, 'Tests');
        fs.mkdirSync(path.join(tests, 'More'), { recursive: true });
        fs.copyFileSync(path.join(FIXTURE, 'Discovery.swift'), path.join(tests, 'Discovery.swift'));
        const kitTests = JSON.parse(fs.readFileSync(path.join(BACKGROUND, 'sources.json'), 'utf8')).files['Tests/KitTests.swift'];
        fs.writeFileSync(path.join(tests, 'More', 'KitTests.swift'), kitTests);
        const node = scanTestFiles(TEST_TARGET, tests);
        const lines = outline([node]);
        // Classes declared directly on XCTestCase, each with the test methods written between it and the next such class:
        // neither DerivedCase nor OnSandbox, and their methods counted to BaseWithTest, the class written before them.
        report(same(lines, [
            `${TEST_TARGET} | ${TEST_TARGET}`,
            `${TEST_TARGET}/SandboxBase | SandboxBase`,
            `${TEST_TARGET}/BaseWithTest | BaseWithTest`,
            `${TEST_TARGET}/BaseWithTest/testInheritedFromBase | testInheritedFromBase()`,
            `${TEST_TARGET}/BaseWithTest/testOwn | testOwn()`,
            `${TEST_TARGET}/BaseWithTest/testInExtension | testInExtension()`,
            `${TEST_TARGET}/BaseWithTest/testOnSandbox | testOnSandbox()`,
            `${TEST_TARGET}/KitTests | KitTests`,
            `${TEST_TARGET}/KitTests/testShout | testShout()`
        ]), 'the scan finds what it found before, its misplaced methods included, now under its target', lines.join(' ; '));
        const base = node.children.find((child) => child.id.endsWith('/BaseWithTest'));
        const expectedLine = fs.readFileSync(path.join(tests, 'Discovery.swift'), 'utf8').split('\n').findIndex((line) => line.includes('func testInheritedFromBase'));
        report(base && base.children[0].range.startLine === expectedLine && base.file === path.join(tests, 'Discovery.swift'),
            'with its file and the method\'s line', base ? `line ${base.children[0].range.startLine + 1}` : 'missing');
        report(scanTestFiles(TEST_TARGET, path.join(root, 'Missing')).children.length === 0, 'a folder that isn\'t there gives an empty target');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function checkQueue() {
    console.log('when a discovery runs');
    /** A queue over a discoverer whose discoveries end when told, recording each start and what `mayApply` said at its end. */
    const harness = (lazy) => {
        const state = { lazy, started: 0, applied: [], pending: [] };
        const queue = new DiscoveryQueue(() => new Promise((resolve) => {
            state.started += 1;
            state.pending.push(() => { state.applied.push(queue.mayApply()); resolve(); });
        }), () => state.lazy);
        state.queue = queue;
        state.finish = async () => {
            const next = state.pending.shift();
            if (next) { next(); }
            await sleep(0);
            await sleep(0);
        };
        return state;
    };

    let h = harness(true);
    void h.queue.ask(false);
    await sleep(0);
    report(h.started === 0, 'while lazy, an automatic ask before any explicit one starts nothing');
    void h.queue.ask(true);
    await h.finish();
    void h.queue.ask(false);
    await h.finish();
    report(h.started === 2, 'an explicit ask starts one, and automatic asks start one each from then on', `${h.started} started`);

    h = harness(false);
    void h.queue.ask(false);
    await h.finish();
    report(h.started === 1, 'when not lazy (package mode), an automatic ask discovers at once', `${h.started} started`);

    h = harness(false);
    h.queue.runStarted();
    h.queue.runStarted();
    const waited = h.queue.ask(true);
    void h.queue.ask(false);
    await sleep(0);
    const duringRuns = h.started;
    h.queue.runEnded();
    await sleep(0);
    const afterOne = h.started;
    h.queue.runEnded();
    await sleep(0);
    const afterBoth = h.started;
    let settled = false;
    void waited.then(() => { settled = true; });
    await h.finish();
    report(duringRuns === 0 && afterOne === 0 && afterBoth === 1 && settled,
        'asks during runs start nothing; one discovery after the last run ends, which settles the ask',
        `${duringRuns} during, ${afterOne} after one run, ${afterBoth} after both`);

    h = harness(false);
    void h.queue.ask(true);
    await sleep(0);
    h.queue.runStarted();
    await h.finish();
    const refused = h.applied[0];
    const beforeEnd = h.started;
    h.queue.runEnded();
    await sleep(0);
    await h.finish();
    report(refused === false && beforeEnd === 1 && h.started === 2 && h.applied[1] === true,
        'a run that starts while a discovery is in flight refuses its answer, and one discovery follows the run',
        `answers ${JSON.stringify(h.applied)}, ${h.started} started`);

    h = harness(false);
    void h.queue.ask(true);
    await sleep(0);
    void h.queue.ask(false);
    void h.queue.ask(true);
    void h.queue.ask(false);
    await h.finish();
    await h.finish();
    await h.finish();
    report(h.started === 2, 'asks during a discovery bring exactly one more', `${h.started} started`);
}

// ── (b) and (c): Xcode ───────────────────────────────────────────

function toolchainOrSkip() {
    try {
        const sourcekitLSP = execFileSync('xcrun', ['--find', 'sourcekit-lsp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const swiftVersion = execFileSync('xcrun', ['swiftc', '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            .match(/Apple Swift version (\d+\.\d+)/)?.[1];
        if (!sourcekitLSP || !swiftVersion || compareVersions(swiftVersion, '6.4') < 0) {
            return undefined;
        }
        return { sourcekitLSP, swiftVersion, developerDir: execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim() };
    } catch {
        return undefined;
    }
}

/** A temp copy of the background-build fixture (its build's waits pointed at paths that are never there) with Discovery.swift. */
function fixtureCopy() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-testing-view-')));
    const workspace = path.join(root, 'work');
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(workspace, relative), contents);
    };
    write(PROJECT_FILE, fs.readFileSync(path.join(BACKGROUND, 'VSXcodeCheck.xcproj.txt'), 'utf8')
        .split('__WAIT_MARKER__').join(path.join(root, 'no-wait')).split('__WAIT_AFTER_MARKER__').join(path.join(root, 'no-wait-after')));
    const sources = {
        ...JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'build-server', 'sources.json'), 'utf8')).files,
        ...JSON.parse(fs.readFileSync(path.join(BACKGROUND, 'sources.json'), 'utf8')).files
    };
    for (const [relative, contents] of Object.entries(sources)) { write(relative, contents); }
    write('Tests/Discovery.swift', fs.readFileSync(path.join(FIXTURE, 'Discovery.swift'), 'utf8'));
    return { root, workspace, write };
}

/** The build server's own answer to `workspace/buildTargets`, asked over its socket as SourceKit-LSP asks. */
async function buildTargetsOf(server, workspace) {
    const rpc = require(require.resolve('vscode-jsonrpc/node', { paths: [REPO] }));
    const socket = net.connect(path.join(server.dataHome, 'bsp.sock'));
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(socket), new rpc.StreamMessageWriter(socket));
    connection.listen();
    try {
        await connection.sendRequest('build/initialize', {
            displayName: 'testing-view check', version: '0', bspVersion: '2.2.0', rootUri: pathToFileURL(workspace).href, capabilities: { languageIds: ['swift'] }
        });
        connection.sendNotification('build/initialized');
        return (await connection.sendRequest('workspace/buildTargets', {})).targets;
    } finally {
        connection.dispose();
        socket.destroy();
    }
}

async function checkSourceKit(environment, copy) {
    console.log('Xcode\'s SourceKit-LSP against VSXcode\'s build server');
    const { root, workspace, write } = copy;
    const storage = path.join(root, 'storage');
    const graph = () => buildGraph({
        contents: fs.readFileSync(path.join(workspace, PROJECT_FILE), 'utf8'), projectDir: workspace, configurationName: 'Debug', destination: 'simulator',
        developerDir: environment.developerDir, productsRoot: path.join(storage, 'Products'), moduleCachePath: path.join(storage, 'ModuleCache'),
        toolchainSwiftVersion: environment.swiftVersion, hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64'
    });
    const targets = graph();
    const server = await startBuildServer({ projectDir: workspace, targets }, {
        version: '0.0.0-check', indexStorePath: path.join(storage, 'index-store'), indexDatabasePath: path.join(storage, 'index-db'),
        prepare: async () => undefined, logger: () => undefined
    });
    const languageServer = new LanguageServer(environment.sourcekitLSP, { cwd: workspace, env: { ...process.env, XDG_DATA_HOME: server.dataHome } });
    let tree;
    try {
        const listed = await buildTargetsOf(server, workspace);
        const tagged = listed.filter((target) => (target.tags || []).includes('test')).map((target) => target.displayName);
        report(same(tagged, [TEST_TARGET]) && listed.length === targets.length, 'the build server tags the test target `test`, and no other',
            `${tagged.join(', ') || 'none'} of ${listed.map((target) => target.displayName).join(', ')}`);

        const rootUri = pathToFileURL(workspace).href;
        const initialized = await languageServer.request('initialize', {
            processId: process.pid, rootUri, rootPath: workspace, workspaceFolders: [{ uri: rootUri, name: 'VSXcodeCheck' }],
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            capabilities: {
                general: { positionEncodings: ['utf-16'] },
                textDocument: { diagnostic: { dynamicRegistration: true, relatedDocumentSupport: true } },
                workspace: { workspaceFolders: true, configuration: true, diagnostics: { refreshSupport: true }, didChangeWatchedFiles: { dynamicRegistration: true } },
                window: { workDoneProgress: true },
                experimental: { 'workspace/tests/refresh': { supported: true } }
            }
        });
        languageServer.notify('initialized', {});
        report(Boolean(initialized.capabilities.experimental && initialized.capabilities.experimental['workspace/tests']),
            'SourceKit-LSP offers workspace/tests', JSON.stringify((initialized.capabilities.experimental || {})['workspace/tests']));

        // A client that takes refreshes is answered with nothing until the server's first refresh, which the extension waits for.
        const refreshes = () => languageServer.requests.filter((request) => request.method === 'workspace/tests/refresh').length;
        const early = await languageServer.request('workspace/tests', {}, 120000);
        const ready = await until(() => refreshes() > 0, 60000, 100);
        const answer = await languageServer.request('workspace/tests', {}, 120000);
        report(early.length === 0 && ready && answer.length > 0,
            'before its first workspace/tests/refresh the server lists no tests, and after it all of them',
            `${early.length} item(s) before, refresh ${ready ? 'came' : 'did not come'}, ${answer.length} after`);
        const relative = canonical(JSON.parse(JSON.stringify(answer).split(pathToFileURL(workspace).href).join(WORKSPACE_URL)));
        if (UPDATE) {
            fs.writeFileSync(RECORDED, `${JSON.stringify(relative, null, 2)}\n`);
            console.log(`        rewrote ${path.relative(REPO, RECORDED)}: review that diff`);
        }
        const matches = fs.existsSync(RECORDED) && same(relative, canonical(JSON.parse(fs.readFileSync(RECORDED, 'utf8'))));
        if (!matches) {
            fs.writeFileSync(path.join(root, 'workspace-tests.live.json'), `${JSON.stringify(relative, null, 2)}\n`);
        }
        report(matches, 'its answer is the recorded one', `${answer.length} top-level item(s)${matches ? '' : '; the live one is kept beside the work folder'}`);
        const held = targets.filter((target) => target.isTest).map((target) => ({ name: target.name, moduleName: target.moduleName, sources: target.sources }));
        tree = testTreeFromSourceKit(answer, held);
        report(same(outline(tree.nodes), expectedOutline(TEST_TARGET)), 'and its tree is the expected one', outline(tree.nodes).join(' ; '));

        // A test file added under the synchronized folder joins the target with the next model, as the extension's refresh gives it.
        const before = refreshes();
        write('Tests/AddedLater.swift', 'import XCTest\n\nfinal class AddedLater: XCTestCase {\n    func testAdded() {}\n}\n');
        server.update({ projectDir: workspace, targets: graph() });
        const refreshed = await until(() => refreshes() > before, 60000, 250);
        const later = await languageServer.request('workspace/tests', {}, 120000);
        report(refreshed && later.some((item) => item.id === `${TEST_TARGET}.AddedLater`),
            'a model update that adds a test file brings workspace/tests/refresh, and the file\'s tests are listed',
            `refresh ${refreshed ? 'came' : 'did not come'}; ${later.length} top-level item(s)`);
        fs.rmSync(path.join(workspace, 'Tests', 'AddedLater.swift'));
    } finally {
        await languageServer.stop().catch(() => undefined);
        await server.dispose();
    }
    return tree;
}

function checkIdentifiers(copy, tree) {
    console.log('the tree\'s ids with xcodebuild');
    const simulator = pickSimulator('27');
    if (!simulator) {
        console.log('  SKIP  no available iOS 27+ simulator');
        return;
    }
    const derivedData = path.join(copy.root, 'DerivedData');
    const built = spawnSync('xcodebuild', ['-project', path.join(copy.workspace, 'VSXcodeCheck.xcodeproj'), '-scheme', 'VSXcodeCheckMain', '-configuration', 'Debug',
        '-destination', `id=${simulator.udid}`, '-derivedDataPath', derivedData, 'CODE_SIGNING_ALLOWED=NO', 'ENABLE_TESTABILITY=YES', 'build-for-testing'],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (built.status !== 0) {
        report(false, 'the copy builds for testing', (built.stdout.split('\n').filter((line) => line.includes('error:')).slice(0, 3).join(' | ') || `exit ${built.status}`));
        return;
    }
    const products = path.join(derivedData, 'Build', 'Products');
    const xctestrun = fs.readdirSync(products).find((name) => name.endsWith('.xctestrun'));
    const classId = `${TEST_TARGET}/OnSandbox`;
    const methodId = `${TEST_TARGET}/DerivedCase/testOwn`;
    const ran = spawnSync('xcodebuild', ['test-without-building', '-xctestrun', path.join(products, xctestrun), '-destination', `id=${simulator.udid}`,
        '-derivedDataPath', derivedData, `-only-testing:${classId}`, `-only-testing:${methodId}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const ids = new Set(outline(tree.nodes).map((line) => line.split(' | ')[0]));
    const mapped = [];
    const unmapped = [];
    for (const match of ran.stdout.matchAll(/Test Case '-\[([\w.]+)\s+(\w+)\]' (?:passed|failed)/g)) {
        const id = consoleTestId(match[1], match[2], (module) => (module === TEST_TARGET ? [TEST_TARGET] : []), [TEST_TARGET], (candidate) => ids.has(candidate));
        if (id) { mapped.push(id); } else { unmapped.push(`${match[1]} ${match[2]}`); }
    }
    report(ran.status === 0 && same(mapped.sort(), [methodId, `${classId}/testOnSandbox`].sort()) && unmapped.length === 0,
        'a class id and a method id run exactly those tests, and their console lines map back onto them',
        `exit ${ran.status}; mapped ${mapped.join(', ') || 'none'}${unmapped.length ? `; unmapped ${unmapped.join(', ')}` : ''}`);
}

async function main() {
    checkTree();
    checkScan();
    await checkQueue();

    const environment = toolchainOrSkip();
    if (!environment) {
        console.log('  SKIP  the live parts: they need a full Xcode with Swift 6.4 or later selected');
    } else {
        const copy = fixtureCopy();
        let kept = false;
        try {
            const tree = await checkSourceKit(environment, copy);
            if (tree) { checkIdentifiers(copy, tree); }
        } finally {
            kept = failures > 0;
            if (kept) {
                console.log(`        work folder kept in ${copy.root}`);
            } else {
                fs.rmSync(copy.root, { recursive: true, force: true });
            }
        }
    }

    if (failures > 0) {
        console.log(`\n${failures} Testing view failure(s).`);
        process.exit(1);
    }
    console.log('\nTesting view OK.');
}

main().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
