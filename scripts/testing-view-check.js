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
 * Swift Testing and runs' results (src/utils/testResultStream.ts):
 * (a') No Xcode. With Swift Testing on, the trees of both recorded answers: workspace-tests.json's suite and free
 *      function, and workspace-tests-results.json's suite with a nested one. With it off, the XCTest tree alone. The gate
 *      on the Xcode version.
 * (d)  No Xcode. The reader fed results.stream one byte at a time gives what it gives fed at once. `RunResults` over that
 *      stream and results.console.txt gives each test its state, message and line, whichever source comes first, with
 *      the tests the tree lacks created; each failure shows from its own event. The states are those VS Code shows: it
 *      never lowers a test's state in a run (`runStates` keeps its rule). Then the recorded runs of runs/ (Xcode 27.2,
 *      the Mac, from two probe packages, runs/sources-probe.json and runs/sources-repeats.json, hand-made, not rewritten by
 *      `--update`): fixed iterations, a test plan's retry and a retried parameterized test, thrown errors and a failure
 *      at line 0, skipped arguments, a crash with and without the stream, raw identifiers and issues that come before
 *      their test's finish, each in both orders, every failure's messages counted.
 * (e)  With the simulator: part (b) adds Results.swift (and records workspace-tests-results.json), and the target is run
 *      with the flags the controller passes. `RunResults` over that live stream and console gives the same states;
 *      `--update` records results.stream and results.console.txt from that run.
 * (f)  No Xcode. The controller's command lines (`testingViewCommandLine` in src/generators/buildTasks.ts) for Run,
 *      Coverage and Debug's two steps, on a simulator (with a Device Hub to reveal, and without one), an old selection
 *      without its udid, a device and the Mac. The ids are the tree's for raw-identifier tests (backticks kept, spaces,
 *      `$0`, `$(…)`, quotes), from workspace-tests-raw.json, and the project's and scheme's names hold quotes, `$(…)`, a
 *      backtick and a `/`. Each line runs through a real zsh in an empty folder, with stand-ins for xcodebuild, xcrun,
 *      rm and open on PATH that only record their argv: each tool must get exactly the words it was given, and nothing
 *      else may run. workspace-tests-raw.json is hand-made, not rewritten by `--update`: Xcode 27.2's SourceKit-LSP's
 *      answer for a package of raw-identifier tests, recorded once, its file URLs made `file:///WORKSPACE/…`.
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
const RECORDED_RESULTS_TREE = path.join(FIXTURE, 'workspace-tests-results.json');
/** SourceKit-LSP's answer for a package of Swift Testing raw-identifier tests (hand-made: see part (f)). */
const RECORDED_RAW = path.join(FIXTURE, 'workspace-tests-raw.json');
const RESULTS_STREAM = path.join(FIXTURE, 'results.stream');
const RESULTS_CONSOLE = path.join(FIXTURE, 'results.console.txt');
const UPDATE = process.argv.includes('--update');
/** How the recorded answer names the workspace, which a run replaces with its own folder. */
const WORKSPACE_URL = 'file:///WORKSPACE';
const TEST_TARGET = 'VSXcodeCheckTests';
const PROJECT_FILE = 'VSXcodeCheck.xcodeproj/project.xcproj';

const { testTreeFromSourceKit, scanTestFiles, consoleTestId, DiscoveryQueue, countTree } = require(path.join(OUT, 'utils', 'testTree.js'));
const { ResultStreamReader, RunResults, normalizeIssueName } = require(path.join(OUT, 'utils', 'testResultStream.js'));
const { resultStreamMeasured } = require(path.join(OUT, 'utils', 'xcodeToolchain.js'));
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

/** A recorded answer with its workspace URL replaced by a folder's. */
function answerFor(root, file = RECORDED) {
    const text = fs.readFileSync(file, 'utf8').split(WORKSPACE_URL).join(pathToFileURL(root).href);
    return JSON.parse(text);
}

/** Workspace-relative strings: every spelling of the folder (`/private/var/…`, `/var/…`, as a URL too) becomes `/WORKSPACE`. */
function relativized(text, workspace) {
    const spellings = [...new Set([workspace, workspace.replace(/^\/private\//, '/')])].sort((a, b) => b.length - a.length);
    let out = text;
    for (const spelling of spellings) {
        out = out.split(pathToFileURL(spelling).href).join(WORKSPACE_URL).split(spelling).join('/WORKSPACE');
    }
    return out;
}

/** A run's stream with its test events alone, one per line, workspace-relative: what results.stream holds. */
function recordedStream(raw, workspace) {
    const kept = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let index = 0; index < raw.length; index++) {
        const character = raw[index];
        if (inString) {
            if (escaped) { escaped = false; } else if (character === '\\') { escaped = true; } else if (character === '"') { inString = false; }
            continue;
        }
        if (character === '"') { inString = true; } else if (character === '{') { if (depth === 0) { start = index; } depth += 1; } else if (character === '}') {
            depth -= 1;
            if (depth === 0) {
                const object = JSON.parse(raw.slice(start, index + 1));
                const name = object.name && object.name._value;
                const severity = JSON.stringify(object).includes('"testFailure"');
                if (name === 'testStarted' || name === 'testFinished' || (name === 'issueEmitted' && severity)) {
                    kept.push(relativized(JSON.stringify(object), workspace));
                }
            }
        }
    }
    return `${kept.join('\n')}\n`;
}

/** A run's XCTest console lines, workspace-relative: what results.console.txt holds. */
function recordedConsole(output, workspace) {
    const lines = output.split('\n').filter((line) => /Test Case '-\[/.test(line) || /^.+:\d+: error: -\[[\w.]+\s+\w+\]\s*:/.test(line));
    return `${lines.map((line) => relativized(line, workspace)).join('\n')}\n`;
}

/** VS Code's ranking of a test's states in one run (`TestResult.updateState`, 1.145.2): it never lowers one. */
const SHOWN_RANK = { passed: 0, skipped: 1, failed: 2 };

/**
 * A run's states as VS Code shows them, from the decisions `RunResults` takes over its console lines and its stream, one
 * source read whole before the other: a terminal state is never lowered, a start after one is ignored, and a failure's
 * messages are appended, as VS Code does. Each entry also says whether its last state came only at the run's end, and
 * the map carries the run's output lines and final counts.
 */
function runStates(ids, consoleText, streamBytes, order = 'console first', options = {}) {
    const target = options.target || TEST_TARGET;
    const results = new RunResults(ids);
    const states = new Map();
    const known = new Set(ids);
    const outputs = [];
    let ending = false;
    const apply = (decisions) => {
        for (const decision of decisions) {
            if (decision.kind === 'create') { known.add(decision.id); states.set(decision.id, { ...(states.get(decision.id) || {}), created: true, parent: decision.parent, label: decision.label }); continue; }
            if (decision.kind === 'output') { outputs.push(decision.text); continue; }
            const entry = states.get(decision.id) || {};
            if (decision.kind === 'started') {
                if (!entry.state) { entry.started = true; }
            } else {
                if (decision.kind === 'failed') { entry.messages = [...(entry.messages || []), ...decision.messages]; }
                if (!entry.state || SHOWN_RANK[decision.kind] >= SHOWN_RANK[entry.state]) {
                    if (entry.state !== decision.kind) { entry.atEnd = ending; }
                    entry.state = decision.kind;
                }
            }
            states.set(decision.id, entry);
        }
    };
    const idOf = (className, method) => consoleTestId(className, method, (module) => (module === target ? [target] : []), [target], (candidate) => known.has(candidate));
    const consoleSide = () => { for (const line of consoleText.split('\n')) { apply(results.console(line, idOf).decisions); } };
    const streamSide = () => { for (const event of new ResultStreamReader().push(streamBytes)) { apply(results.stream(event)); } };
    if (order === 'console first') { consoleSide(); streamSide(); } else { streamSide(); consoleSide(); }
    ending = true;
    apply(results.end(options.leaves || [], Boolean(options.cancelled)));
    states.outputs = outputs;
    states.counts = results.counts();
    return states;
}

/** What a run of Results.swift, Discovery.swift and KitTests.swift gives each test, and the 0-based line of each failure's message. */
function expectedStates(resultsText) {
    const lineOf = (needle) => resultsText.split('\n').findIndex((line) => line.includes(needle));
    const T = TEST_TARGET;
    return {
        [`${T}/FailingCase/testFails`]: { state: 'failed', line: lineOf('func testFails()') },
        [`${T}/FailingCase/testPasses`]: { state: 'passed' },
        [`${T}/FailingCase/testSkipped`]: { state: 'skipped' },
        [`${T}/FailingSuite/failing()`]: { state: 'failed', line: lineOf('func failing()') },
        [`${T}/FailingSuite/passing()`]: { state: 'passed' },
        [`${T}/FailingSuite/cases(value:)`]: { state: 'failed', line: lineOf('func cases(value: Int)') },
        [`${T}/FailingSuite/disabledOne()`]: { state: 'skipped' },
        [`${T}/FailingSuite/knownIssue()`]: { state: 'passed' },
        [`${T}/FailingSuite/Nested/deep()`]: { state: 'passed' },
        [`${T}/FailingSuite/Nested/innerFails()`]: { state: 'failed', line: lineOf('func innerFails()') },
        [`${T}/freeFails()`]: { state: 'failed', line: lineOf('func freeFails()') },
        [`${T}/BaseWithTest/testInheritedFromBase`]: { state: 'passed' },
        [`${T}/DerivedCase/testOwn`]: { state: 'passed' },
        [`${T}/DerivedCase/testInExtension`]: { state: 'passed' },
        [`${T}/DerivedCase/testInheritedFromBase`]: { state: 'passed', created: true },
        [`${T}/OnSandbox/testOnSandbox`]: { state: 'passed' },
        [`${T}/DiscoverySuite/plain()`]: { state: 'passed' },
        [`${T}/DiscoverySuite/parameterized(value:)`]: { state: 'passed' },
        [`${T}/freeFunction()`]: { state: 'passed' },
        [`${T}/KitTests/testShout`]: { state: 'passed' }
    };
}

/** Where a run's states differ from those expected: a state, a failure's one message at its line in its file, a created item. */
function statesDiffer(states, expected, fileName) {
    const problems = [];
    for (const [id, want] of Object.entries(expected)) {
        const got = states.get(id) || {};
        if (got.state !== want.state) { problems.push(`${id}: ${got.state || 'none'}, not ${want.state}`); continue; }
        if (want.created && !got.created) { problems.push(`${id}: not created`); }
        if (want.state === 'failed') {
            const located = (got.messages || []).filter((message) => message.file !== undefined);
            if (located.length !== 1 || path.basename(located[0].file) !== fileName || located[0].line !== want.line) {
                problems.push(`${id}: messages ${JSON.stringify((got.messages || []).map((message) => `${message.file ? path.basename(message.file) : '-'}:${message.line}`))}, not one at ${fileName}:${want.line}`);
            }
        }
    }
    return problems;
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

    // Swift Testing, behind the gate.
    const withSuites = testTreeFromSourceKit(items, [target(TEST_TARGET, TEST_TARGET, [discovery, kitTests])], { swiftTesting: true });
    const suiteLines = outline(withSuites.nodes);
    const expectedSuites = [
        ...expectedOutline(TEST_TARGET).slice(0, 9),
        `${TEST_TARGET}/DiscoverySuite | DiscoverySuite`,
        `${TEST_TARGET}/DiscoverySuite/plain() | plain()`,
        `${TEST_TARGET}/DiscoverySuite/parameterized(value:) | Named display`,
        `${TEST_TARGET}/freeFunction() | freeFunction()`,
        ...expectedOutline(TEST_TARGET).slice(9)
    ];
    const kindOf = (id) => {
        const find = (nodes) => { for (const node of nodes) { if (node.id === id) { return node.kind; } const inner = find(node.children); if (inner) { return inner; } } return undefined; };
        return find(withSuites.nodes);
    };
    report(same(suiteLines, expectedSuites) && kindOf(`${TEST_TARGET}/DiscoverySuite`) === 'suite' && kindOf(`${TEST_TARGET}/freeFunction()`) === 'test'
        && kindOf(`${TEST_TARGET}/DerivedCase`) === 'class' && same(countTree(withSuites.nodes), { tests: 8, classes: 6, targets: 1 }),
    'with Swift Testing: its suite with its tests (a display name as the label), a free test function under the target, each node with its kind',
    `${suiteLines.join(' ; ')} | ${JSON.stringify(countTree(withSuites.nodes))}`);
    report(same(outline(testTreeFromSourceKit(items, [target(TEST_TARGET, TEST_TARGET, [discovery, kitTests])], { swiftTesting: false }).nodes), expectedOutline(TEST_TARGET)),
        'with it off, the XCTest tree alone');
    if (fs.existsSync(RECORDED_RESULTS_TREE)) {
        const results = path.join(root, 'Tests', 'Results.swift');
        const nested = testTreeFromSourceKit(answerFor(root, RECORDED_RESULTS_TREE), [target(TEST_TARGET, TEST_TARGET, [discovery, kitTests, results])], { swiftTesting: true });
        const lines = outline(nested.nodes);
        const at = (id) => lines.findIndex((line) => line.startsWith(`${id} | `));
        const T = TEST_TARGET;
        report(lines.includes(`${T}/FailingSuite | Display Suite`) && lines.includes(`${T}/FailingSuite/Nested | Nested`)
            && at(`${T}/FailingSuite/Nested/deep()`) > at(`${T}/FailingSuite/Nested`) && at(`${T}/FailingSuite/Nested/innerFails()`) > at(`${T}/FailingSuite/Nested`)
            && ['testFails', 'testPasses', 'testSkipped'].every((method) => lines.includes(`${T}/FailingCase/${method} | ${method}()`))
            && lines.includes(`${T}/freeFails() | freeFails()`),
        "a nested suite three levels under the target, from Results.swift's recorded answer, and FailingCase's methods",
        lines.filter((line) => line.includes('Failing') || line.includes('free')).join(' ; '));
    } else {
        report(false, 'the recording with Results.swift is there', `${path.relative(REPO, RECORDED_RESULTS_TREE)} is missing: run with --update`);
    }
    const version = (major, minor) => ({ version: { major, minor } });
    report(resultStreamMeasured(version(27, 2)) && resultStreamMeasured(version(28, 0)) && !resultStreamMeasured(version(27, 1))
        && !resultStreamMeasured(version(26, 6)) && !resultStreamMeasured({ version: null }),
    'the result stream and Swift Testing are on for Xcode 27.2 and later, off for 27.1, 26 and an unknown version');
}

function checkResults() {
    console.log('a run\'s results, from the console and the stream');
    if (!fs.existsSync(RESULTS_STREAM) || !fs.existsSync(RESULTS_CONSOLE)) {
        report(false, 'the recorded run is there', 'results.stream or results.console.txt is missing: run with --update');
        return;
    }
    const root = '/check/One';
    const bytes = Buffer.from(fs.readFileSync(RESULTS_STREAM, 'utf8').split(WORKSPACE_URL).join(pathToFileURL(root).href), 'utf8');
    const consoleText = fs.readFileSync(RESULTS_CONSOLE, 'utf8').split('/WORKSPACE').join(root);
    const whole = new ResultStreamReader().push(bytes);
    const bytewise = new ResultStreamReader();
    const fed = [];
    for (let index = 0; index < bytes.length; index++) { fed.push(...bytewise.push(bytes.subarray(index, index + 1))); }
    report(whole.length > 0 && same(fed, whole), 'the reader fed one byte at a time gives what it gives fed at once', `${whole.length} event(s)`);
    report(whole.some((event) => event.kind === 'issue' && event.name === 'FailingSuite/cases(value:)')
        && whole.some((event) => event.kind === 'issue' && event.name === 'Nested/innerFails()')
        && whole.some((event) => event.kind === 'issue' && event.name === 'freeFails()')
        && whole.some((event) => event.kind === 'finished' && event.path === 'FailingCase/testFails' && event.status === 'Failure'),
    'issues are named by their normalized names, XCTest paths without their parentheses');

    const listedTree = testTreeFromSourceKit(answerFor(root, RECORDED_RESULTS_TREE), [{ name: TEST_TARGET, moduleName: TEST_TARGET, sources: [] }], { swiftTesting: true });
    const listed = outline(listedTree.nodes).map((line) => line.split(' | ')[0]);
    const resultsText = fs.readFileSync(path.join(FIXTURE, 'Results.swift'), 'utf8');
    const expected = expectedStates(resultsText);
    const consoleFirst = runStates(listed, consoleText, bytes, 'console first');
    const problems = statesDiffer(consoleFirst, expected, 'Results.swift');
    report(problems.length === 0, 'each test gets its state, and each failure one message at its line, the console\'s lines first', problems.join(' | '));
    const streamFirst = runStates(listed, consoleText, bytes, 'stream first');
    const fromStream = statesDiffer(streamFirst, expected, 'Results.swift');
    report(fromStream.length === 0, 'and the same with the stream read first', fromStream.join(' | '));
    const late = [...consoleFirst.entries(), ...streamFirst.entries()].filter(([, entry]) => entry.state === 'failed' && entry.atEnd).map(([id]) => id);
    report(late.length === 0, 'in a run without repetition each failure shows from its own event, not at the run\'s end', late.join(', '));
    const unfinished = [...consoleFirst.entries(), ...streamFirst.entries()].filter(([, entry]) => (entry.messages || []).some((message) => /did not finish/.test(message.text))).map(([id]) => id);
    report(unfinished.length === 0, "an XCTest test whose start names it with () and whose finish without is settled, never 'did not finish'", unfinished.join(', '));
    const created = [...consoleFirst.entries()].filter(([, entry]) => entry.created).map(([id, entry]) => `${id} under ${entry.parent}`);
    report(created.length === 1 && created[0] === `${TEST_TARGET}/DerivedCase/testInheritedFromBase under ${TEST_TARGET}/DerivedCase`,
        'the one test the tree lacks, a method DerivedCase inherits, is created under its class', created.join(', '));
    const bare = runStates([TEST_TARGET], consoleText, bytes, 'console first');
    const madeUnder = [...bare.entries()].filter(([, entry]) => entry.created);
    report(madeUnder.some(([id, entry]) => id === `${TEST_TARGET}/FailingSuite/Nested` && entry.parent === `${TEST_TARGET}/FailingSuite`)
        && madeUnder.some(([id, entry]) => id === `${TEST_TARGET}/FailingSuite/Nested/innerFails()` && entry.parent === `${TEST_TARGET}/FailingSuite/Nested`)
        && madeUnder.some(([id, entry]) => id === `${TEST_TARGET}/FailingCase/testFails` && entry.label === 'testFails()')
        && statesDiffer(bare, Object.fromEntries(Object.entries(expected).filter(([id]) => !id.startsWith(`${TEST_TARGET}/FailingCase/`))), 'Results.swift').length === 0,
    'with nothing listed (package mode\'s scan), every test the stream reports is created with its parents and gets its state',
    `${madeUnder.length} item(s) created`);
    const consoleTwice = [...consoleFirst.get(`${TEST_TARGET}/FailingCase/testFails`).messages || []];
    report(consoleTwice.length === 1, 'a test the console settled takes no second message from the stream', `${consoleTwice.length} message(s)`);
    const suffix = new RunResults([`${TEST_TARGET}/OtherFailingCase/testFails`]);
    report(suffix.stream({ kind: 'started', identifier: 'FailingCase/testFails()' }).length === 0,
        'a match breaks at a slash: FailingCase/testFails is not OtherFailingCase/testFails');
}

/** The recorded runs of scripts/fixtures/testing-view/runs/ (Xcode 27.2, the Mac, 2026-12-01; see `checkRuns`). */
const RUNS = path.join(FIXTURE, 'runs');

/**
 * (d) Runs that repeat tests, crash, throw, skip arguments and name raw identifiers, recorded from two probe packages
 * (runs/sources-probe.json: throws, crash, raw; runs/sources-repeats.json: fixed, retry-plan, param-retry, the last three from a
 * package whose scheme's test plan retries on failure, `-test-iterations 3` alone, and `-retry-tests-on-failure`). Each
 * test's state as VS Code shows it, its messages counted, their lines from the sources, in both orders.
 */
function checkRuns() {
    console.log('recorded runs: repeated, crashed, thrown, skipped and raw-identifier tests');
    const root = '/check/Probe';
    const T = 'ProbeTests';
    const runOf = (name) => ({
        stream: Buffer.from(fs.readFileSync(path.join(RUNS, `${name}.stream`), 'utf8').split(WORKSPACE_URL).join(pathToFileURL(root).href), 'utf8'),
        consoleText: fs.readFileSync(path.join(RUNS, `${name}.console.txt`), 'utf8').split('/WORKSPACE').join(root)
    });
    const sources = { probe: JSON.parse(fs.readFileSync(path.join(RUNS, 'sources-probe.json'), 'utf8')).files, repeats: JSON.parse(fs.readFileSync(path.join(RUNS, 'sources-repeats.json'), 'utf8')).files };
    const lineOf = (set, file, needle) => sources[set][`Tests/ProbeTests/${file}`].split('\n').findIndex((line) => line.includes(needle));
    const leavesOf = (ids) => ids.filter((id) => !ids.some((other) => other.startsWith(`${id}/`)));
    // expected: id → { state, messages (count), line (each located message's 0-based line), file }
    const judge = (states, expected) => {
        const problems = [];
        for (const [id, want] of Object.entries(expected)) {
            const got = states.get(id) || {};
            const messages = got.messages || [];
            if (got.state !== want.state) { problems.push(`${id}: ${got.state || 'none'}, not ${want.state}`); continue; }
            if (want.messages !== undefined && messages.length !== want.messages) { problems.push(`${id}: ${messages.length} message(s), not ${want.messages}`); continue; }
            if (want.line !== undefined && !messages.every((message) => message.line === want.line && message.file !== undefined && path.basename(message.file) === want.file)) {
                problems.push(`${id}: at ${messages.map((message) => `${message.file ? path.basename(message.file) : '-'}:${message.line}`).join(', ')}, not ${want.file}:${want.line}`);
            }
            if (want.line === undefined && want.text !== undefined && !messages.some((message) => message.text.includes(want.text))) {
                problems.push(`${id}: no message saying "${want.text}"`);
            }
            if (want.unlocated && messages.some((message) => message.line !== undefined)) { problems.push(`${id}: a message has a line`); }
        }
        const negative = [...states.entries()].filter(([, entry]) => (entry.messages || []).some((message) => message.line !== undefined && message.line < 0));
        if (negative.length > 0) { problems.push(`a negative line: ${negative.map(([id]) => id).join(', ')}`); }
        return problems;
    };
    const both = (name, ids, expected, label, options = {}) => {
        const run = runOf(name);
        for (const order of ['console first', 'stream first']) {
            const states = runStates(ids, options.noStream ? '' : run.consoleText, options.noStream ? Buffer.alloc(0) : run.stream, order, { target: T, leaves: leavesOf(ids), ...options });
            const consoleOnly = options.consoleOnly ? runStates(ids, run.consoleText, Buffer.alloc(0), order, { target: T, leaves: leavesOf(ids), ...options }) : undefined;
            const problems = judge(consoleOnly || states, expected);
            report(problems.length === 0, `${label} (${order})`, problems.join(' | '));
            if (options.after) { options.after(consoleOnly || states, order); }
            if (options.consoleOnly) { break; }
        }
    };

    both('fixed', [T, `${T}/FlakyCase`, `${T}/FlakyCase/testFlaky`, `${T}/LateFailCase`, `${T}/LateFailCase/testFailsSecond`, `${T}/stFlaky()`, `${T}/stFailsSecond()`], {
        [`${T}/FlakyCase/testFlaky`]: { state: 'failed', messages: 1, file: 'FlakyTests.swift', line: lineOf('repeats', 'FlakyTests.swift', 'XCTFail("first attempt fails")') },
        [`${T}/LateFailCase/testFailsSecond`]: { state: 'failed', messages: 1, file: 'LateFailTests.swift', line: lineOf('repeats', 'LateFailTests.swift', 'XCTAssertNotEqual(run, 2') },
        [`${T}/stFlaky()`]: { state: 'failed', messages: 1, file: 'FlakyTests.swift', line: lineOf('repeats', 'FlakyTests.swift', '#expect(run != 1') },
        [`${T}/stFailsSecond()`]: { state: 'failed', messages: 1, file: 'LateFailTests.swift', line: lineOf('repeats', 'LateFailTests.swift', '#expect(run != 2') }
    }, 'fixed iterations (-test-iterations 3): a test that failed in any iteration fails, though later ones passed, with its one message');

    both('retry-plan', [T, `${T}/FlakyCase`, `${T}/FlakyCase/testFlaky`, `${T}/stFlaky()`], {
        [`${T}/FlakyCase/testFlaky`]: { state: 'passed', messages: 0 },
        [`${T}/stFlaky()`]: { state: 'passed', messages: 0 }
    }, "a test plan's retry: a test that failed and passed when run again passes, its first failure in the output", {
        after: (states, order) => {
            const said = states.outputs.filter((text) => /failed on an earlier iteration and passed when run again/.test(text));
            const counts = states.counts;
            report(said.length === 2 && counts.passed === 2 && counts.failed === 0, `the retried tests' failures go to the output, and the run counts them passed (${order})`,
                `${said.length} output note(s); ${JSON.stringify(counts)}`);
        }
    });

    both('param-retry', [T, `${T}/RetrySuite`, `${T}/RetrySuite/paramRetry(value:)`], {
        [`${T}/RetrySuite/paramRetry(value:)`]: { state: 'passed', messages: 0 }
    }, 'a retried parameterized test whose failed argument passes when run again passes, as xcodebuild says');

    const throwIds = [T, `${T}/ThrowCase`, ...['testThrows', 'testPasses', 'testExceptionRaised', 'testLineZero', 'testRecordNoLocation'].map((name) => `${T}/ThrowCase/${name}`),
        `${T}/ParamSuite`, `${T}/ParamSuite/skipFirst(value:)`, `${T}/ParamSuite/skipLast(value:)`, `${T}/stThrows()`];
    both('throws', throwIds, {
        [`${T}/ThrowCase/testThrows`]: { state: 'failed', messages: 1, file: 'XCThrowTests.swift', line: lineOf('probe', 'XCThrowTests.swift', 'func testThrows()') },
        [`${T}/ThrowCase/testExceptionRaised`]: { state: 'failed', messages: 1, file: 'XCThrowTests.swift', line: lineOf('probe', 'XCThrowTests.swift', 'NSException(name:') },
        [`${T}/ThrowCase/testLineZero`]: { state: 'failed', messages: 1, unlocated: true },
        [`${T}/ThrowCase/testRecordNoLocation`]: { state: 'failed', messages: 1, unlocated: true },
        [`${T}/ThrowCase/testPasses`]: { state: 'passed' },
        [`${T}/ParamSuite/skipFirst(value:)`]: { state: 'passed' },
        [`${T}/ParamSuite/skipLast(value:)`]: { state: 'passed' },
        [`${T}/stThrows()`]: { state: 'failed', messages: 1, file: 'STTests.swift', line: lineOf('probe', 'STTests.swift', '@Test func stThrows()') }
    }, 'thrown errors, an XCTest failure at line 0 (no line, no negative one) and parameterized tests whose skipped argument is followed by passing ones');

    const crashIds = [T, `${T}/CrashCase`, `${T}/CrashCase/testCrashes`, `${T}/CrashCase/testZAfterCrash`];
    both('crash', crashIds, {
        [`${T}/CrashCase/testCrashes`]: { state: 'failed', messages: 1, text: 'did not finish' },
        [`${T}/CrashCase/testZAfterCrash`]: { state: 'passed' }
    }, 'a crash with no stream (Xcode before 27.2, a device): the test that never ended fails, saying it did not finish', { consoleOnly: true });
    both('crash', crashIds, {
        [`${T}/CrashCase/testCrashes`]: { state: 'skipped', messages: 0 },
        [`${T}/CrashCase/testZAfterCrash`]: { state: 'passed' }
    }, 'the same when the run was cancelled: the test that never ended is skipped', { consoleOnly: true, cancelled: true });
    both('crash', crashIds, {
        [`${T}/CrashCase/testCrashes`]: { state: 'failed', messages: 1, text: 'Crash:' },
        [`${T}/CrashCase/testZAfterCrash`]: { state: 'passed' }
    }, "a crash with the stream: the stream's failure and its crash message");

    const rawIds = [T, `${T}/RawSuite`, `${T}/RawSuite/\`adds two numbers\`()`, `${T}/RawSuite/\`param with space\`(value:)`, `${T}/RawSuite/\`version 1.2 works\`()`,
        `${T}/failsThenWaits()`, `${T}/XCFailsThenWaits`, `${T}/XCFailsThenWaits/testFailsThenWaits`];
    both('raw', rawIds, {
        [`${T}/XCFailsThenWaits/testFailsThenWaits`]: { state: 'failed', messages: 1, file: 'RawTests.swift', line: lineOf('probe', 'RawTests.swift', 'XCTFail("early")') },
        [`${T}/failsThenWaits()`]: { state: 'failed', messages: 1, file: 'RawTests.swift', line: lineOf('probe', 'RawTests.swift', '    #expect(Bool(false))') },
        [`${T}/RawSuite/\`adds two numbers\`()`]: { state: 'failed', messages: 1, file: 'RawTests.swift', line: lineOf('probe', 'RawTests.swift', 'adds two numbers') },
        [`${T}/RawSuite/\`param with space\`(value:)`]: { state: 'failed', messages: 2, file: 'RawTests.swift', line: lineOf('probe', 'RawTests.swift', 'param with space') },
        [`${T}/RawSuite/\`version 1.2 works\`()`]: { state: 'failed', messages: 1, file: 'RawTests.swift', line: lineOf('probe', 'RawTests.swift', 'version 1.2 works') }
    }, "raw identifiers, and an issue that comes before its test's finish: each failure's messages once, at their lines");

    report(normalizeIssueName('-[RawSuite `param with space`(value:)]') === 'RawSuite/`param with space`(value:)'
        && normalizeIssueName('RawSuite.`version 1.2 works`()') === 'RawSuite/`version 1.2 works`()'
        && normalizeIssueName('-[S t(l:)]') === 'S/t(l:)' && normalizeIssueName('Inner.t()') === 'Inner/t()',
    "issue names keep a raw identifier's spaces and dots", normalizeIssueName('-[RawSuite `param with space`(value:)]'));

    const alone = new RunResults([`${T}/A/x()`]);
    const lost = alone.stream({ kind: 'issue', name: 'Nowhere/y()', message: 'lost', file: undefined, line: undefined });
    report(lost.length === 1 && lost[0].kind === 'output', 'an issue with no test of its own is written to the output when it arrives', JSON.stringify(lost));

    // An issue emitted before testFinished after an earlier passing argument or iteration stays with its test's failure.
    const earlyParam = new RunResults([`${T}/S/param(value:)`]);
    earlyParam.stream({ kind: 'started', identifier: 'S/param(value:)' });
    earlyParam.stream({ kind: 'finished', target: T, path: 'S/param(value:)', status: 'Success', durationMs: 1, args: 'arg1', iteration: 1, repeating: false });
    const paramIssue = earlyParam.stream({ kind: 'issue', name: 'S/param(value:)', message: 'arg 2 failed', file: '/check/Probe/Tests.swift', line: 10 });
    const paramFailed = earlyParam.stream({ kind: 'finished', target: T, path: 'S/param(value:)', status: 'Failure', durationMs: 2, args: 'arg2', iteration: 1, repeating: false });
    const paramEnd = earlyParam.end([`${T}/S/param(value:)`], false);
    const paramMessages = [...paramFailed, ...paramEnd].filter((decision) => decision.kind === 'failed').flatMap((decision) => decision.messages);
    report(paramIssue.length === 0 && paramMessages.length === 1 && paramMessages[0].text === 'arg 2 failed' && paramMessages[0].line === 10,
        'an issue before finish on a parameterized test after a passing argument keeps its message and line', JSON.stringify({ paramIssue, paramMessages }));

    const earlyRepeat = new RunResults([`${T}/S/flaky()`]);
    earlyRepeat.stream({ kind: 'started', identifier: 'S/flaky()' });
    earlyRepeat.stream({ kind: 'finished', target: T, path: 'S/flaky()', status: 'Success', durationMs: 1, args: undefined, iteration: 1, repeating: true });
    const repeatIssue = earlyRepeat.stream({ kind: 'issue', name: 'S/flaky()', message: 'iter 2 failed', file: '/check/Probe/Tests.swift', line: 20 });
    const repeatFailed = earlyRepeat.stream({ kind: 'finished', target: T, path: 'S/flaky()', status: 'Failure', durationMs: 2, args: undefined, iteration: 2, repeating: true });
    const repeatEnd = earlyRepeat.end([`${T}/S/flaky()`], false);
    const repeatMessages = [...repeatFailed, ...repeatEnd].filter((decision) => decision.kind === 'failed').flatMap((decision) => decision.messages);
    report(repeatIssue.length === 0 && repeatMessages.length === 1 && repeatMessages[0].text === 'iter 2 failed' && repeatMessages[0].line === 20,
        'an issue before finish on a repeating test after a passing iteration keeps its message and line', JSON.stringify({ repeatIssue, repeatMessages }));

    // RunResults.summary(): final verdicts, 0-based -> 1-based line conversion, NSNotFound guard, and crash DID_NOT_FINISH fallback.
    const sumResults = new RunResults([`${T}/S/pass()`, `${T}/S/fail()`, `${T}/S/crash()`, `${T}/S/unrun()`, `${T}/S/badLine()`]);
    sumResults.stream({ kind: 'finished', target: T, path: 'S/pass()', status: 'Success', durationMs: 12, args: undefined, iteration: 1, repeating: false });
    sumResults.stream({ kind: 'started', identifier: 'S/fail()' });
    sumResults.stream({ kind: 'issue', name: 'S/fail()', message: 'expected 2', file: '/check/T.swift', line: 9 });
    sumResults.stream({ kind: 'finished', target: T, path: 'S/fail()', status: 'Failure', durationMs: 25, args: undefined, iteration: 1, repeating: false });
    sumResults.stream({ kind: 'started', identifier: 'S/badLine()' });
    sumResults.stream({ kind: 'issue', name: 'S/badLine()', message: 'nsNotFound line', file: '/check/T.swift', line: 9223372036854775807 });
    sumResults.stream({ kind: 'finished', target: T, path: 'S/badLine()', status: 'Failure', durationMs: 5, args: undefined, iteration: 1, repeating: false });
    sumResults.stream({ kind: 'started', identifier: 'S/crash()' });
    sumResults.end([`${T}/S/pass()`, `${T}/S/fail()`, `${T}/S/crash()`, `${T}/S/unrun()`, `${T}/S/badLine()`], false);
    const summary = sumResults.summary();
    const failEntry = summary.failures.find((f) => f.id === `${T}/S/fail()`);
    const badLineEntry = summary.failures.find((f) => f.id === `${T}/S/badLine()`);
    const crashEntry = summary.failures.find((f) => f.id === `${T}/S/crash()`);
    report(
        summary.passed === 1 && summary.failed === 3 && summary.skipped === 1 && summary.tests.length === 5
            && failEntry?.messages.length === 1 && failEntry.messages[0].line === 10 && failEntry.messages[0].file === '/check/T.swift'
            && badLineEntry?.messages.length === 1 && badLineEntry.messages[0].line === undefined
            && crashEntry?.messages.length === 1 && /did not finish/.test(crashEntry.messages[0].text),
        'RunResults.summary() returns counts, 1-based failure lines, NSNotFound guard, and crash fallback',
        JSON.stringify({ passed: summary.passed, failed: summary.failed, skipped: summary.skipped, failLine: failEntry?.messages[0]?.line, badLine: badLineEntry?.messages[0]?.line })
    );

    // Real raw.stream fed into RunResults([]) preserves issue-before-finished messages & 1-based lines (not 'Test failed').
    const rawStreamBytes = fs.readFileSync(path.join(RUNS, 'raw.stream'));
    const unlistedReader = new ResultStreamReader();
    const unlistedRaw = new RunResults([], { defaultTarget: T });
    for (const event of unlistedReader.push(rawStreamBytes)) {
        unlistedRaw.stream(event);
    }
    unlistedRaw.end([], false);
    const rawFailLine = lineOf('probe', 'RawTests.swift', '    #expect(Bool(false))');
    const unlistedRawSummary = unlistedRaw.summary();
    const unlistedFailsThenWaits = unlistedRawSummary.failures.find((f) => f.id === `${T}/failsThenWaits()`);
    report(
        unlistedFailsThenWaits !== undefined
            && unlistedFailsThenWaits.messages.length === 1
            && unlistedFailsThenWaits.messages[0].text !== 'Test failed'
            && unlistedFailsThenWaits.messages[0].file?.endsWith('RawTests.swift')
            && unlistedFailsThenWaits.messages[0].line === rawFailLine + 1,
        'RunResults([]) buffers real raw.stream issue-before-finished for failsThenWaits() with file and 1-based line',
        JSON.stringify(unlistedFailsThenWaits)
    );

    // Nested suite issue-before-finished in RunResults([]).
    const nestedUnlisted = new RunResults([], { defaultTarget: T });
    nestedUnlisted.stream({ kind: 'started', identifier: 'Outer/Inner/nestedFails()' });
    const nestedIssueOut = nestedUnlisted.stream({ kind: 'issue', name: 'Inner/nestedFails()', message: 'nested expectation failed', file: '/check/N.swift', line: 14 });
    nestedUnlisted.stream({ kind: 'finished', target: T, path: 'Outer/Inner/nestedFails()', status: 'Failure', durationMs: 4, args: undefined, iteration: 1, repeating: false });
    nestedUnlisted.end([], false);
    const nestedEntry = nestedUnlisted.summary().failures.find((f) => f.id === `${T}/Outer/Inner/nestedFails()`);
    report(
        nestedIssueOut.length === 0 && nestedEntry?.messages.length === 1
            && nestedEntry.messages[0].text === 'nested expectation failed' && nestedEntry.messages[0].line === 15,
        'RunResults([]) routes nested suite issue-before-finished to Outer/Inner/nestedFails()',
        JSON.stringify({ nestedIssueOut, nestedEntry })
    );

    // Free function ping() vs suite method Net/ping(): exact path-after-target precedes suffix across all stores.
    const freeVsSuitePending = new RunResults([], { defaultTarget: T });
    freeVsSuitePending.stream({ kind: 'started', identifier: 'Net/ping()' });
    freeVsSuitePending.stream({ kind: 'issue', name: 'Net/ping()', message: 'suite failed', file: '/check/P.swift', line: 4 });
    freeVsSuitePending.stream({ kind: 'finished', target: T, path: 'Net/ping()', status: 'Failure', durationMs: 2, args: undefined, iteration: 1, repeating: false });
    freeVsSuitePending.stream({ kind: 'started', identifier: 'ping()' });
    freeVsSuitePending.stream({ kind: 'issue', name: 'ping()', message: 'free failed', file: '/check/P.swift', line: 19 });
    freeVsSuitePending.stream({ kind: 'finished', target: T, path: 'ping()', status: 'Failure', durationMs: 3, args: undefined, iteration: 1, repeating: false });
    freeVsSuitePending.end([], false);
    const pendingSum = freeVsSuitePending.summary();
    const pendingSuiteMsgs = pendingSum.failures.find((f) => f.id === `${T}/Net/ping()`)?.messages.map((m) => m.text);
    const pendingFreeMsgs = pendingSum.failures.find((f) => f.id === `${T}/ping()`)?.messages.map((m) => m.text);
    report(
        JSON.stringify(pendingSuiteMsgs) === JSON.stringify(['suite failed'])
            && JSON.stringify(pendingFreeMsgs) === JSON.stringify(['free failed']),
        'already-failed T/Net/ping() in failedOrder does not steal concurrent pending free ping() issue',
        JSON.stringify({ pendingSuiteMsgs, pendingFreeMsgs })
    );

    const freeVsSuiteListed = new RunResults([`${T}/Net/ping()`, `${T}/ping()`]);
    freeVsSuiteListed.stream({ kind: 'started', identifier: 'Net/ping()' });
    freeVsSuiteListed.stream({ kind: 'started', identifier: 'ping()' });
    freeVsSuiteListed.stream({ kind: 'issue', name: 'Net/ping()', message: 'suite failed', file: '/check/P.swift', line: 4 });
    freeVsSuiteListed.stream({ kind: 'finished', target: T, path: 'Net/ping()', status: 'Failure', durationMs: 2, args: undefined, iteration: 1, repeating: false });
    freeVsSuiteListed.stream({ kind: 'issue', name: 'ping()', message: 'free failed', file: '/check/P.swift', line: 19 });
    freeVsSuiteListed.stream({ kind: 'finished', target: T, path: 'ping()', status: 'Failure', durationMs: 3, args: undefined, iteration: 1, repeating: false });
    freeVsSuiteListed.end([`${T}/Net/ping()`, `${T}/ping()`], false);
    const listedSum = freeVsSuiteListed.summary();
    const listedSuiteMsgs = listedSum.failures.find((f) => f.id === `${T}/Net/ping()`)?.messages.map((m) => m.text);
    const listedFreeMsgs = listedSum.failures.find((f) => f.id === `${T}/ping()`)?.messages.map((m) => m.text);
    report(
        JSON.stringify(listedSuiteMsgs) === JSON.stringify(['suite failed'])
            && JSON.stringify(listedFreeMsgs) === JSON.stringify(['free failed']),
        'already-failed T/Net/ping() in failedOrder does not steal listed free T/ping() issue',
        JSON.stringify({ listedSuiteMsgs, listedFreeMsgs })
    );

    // Concurrent pending Net/ping() and ping(): finishing Net/ping() must not drain ping()'s queued issue.
    const bothPending = new RunResults([], { defaultTarget: T });
    bothPending.stream({ kind: 'started', identifier: 'Net/ping()' });
    bothPending.stream({ kind: 'started', identifier: 'ping()' });
    bothPending.stream({ kind: 'issue', name: 'ping()', message: 'free only', file: '/check/P.swift', line: 22 });
    bothPending.stream({ kind: 'finished', target: T, path: 'Net/ping()', status: 'Success', durationMs: 1, args: undefined, iteration: 1, repeating: false });
    bothPending.stream({ kind: 'finished', target: T, path: 'ping()', status: 'Failure', durationMs: 2, args: undefined, iteration: 1, repeating: false });
    bothPending.end([], false);
    const bothSum = bothPending.summary();
    report(
        bothSum.passed === 1 && bothSum.failed === 1
            && bothSum.failures[0]?.id === `${T}/ping()`
            && bothSum.failures[0]?.messages[0]?.text === 'free only',
        'concurrent pending Net/ping() finishing does not drain or steal free ping() issue',
        JSON.stringify(bothSum)
    );

    // Mid-test Swift Testing crash in RunResults([]): records failure without root-level create decisions; cancelled skips.
    const crashDefault = new RunResults([], { defaultTarget: T });
    crashDefault.stream({ kind: 'started', identifier: 'Suite/crashed()' });
    const crashDefaultDecisions = crashDefault.end([], false);
    const crashDefaultSum = crashDefault.summary();
    report(
        crashDefaultDecisions.every((d) => d.kind !== 'create')
            && crashDefaultSum.failed === 1
            && crashDefaultSum.failures[0]?.id === `${T}/Suite/crashed()`
            && /did not finish/.test(crashDefaultSum.failures[0]?.messages[0]?.text || ''),
        'RunResults([], { defaultTarget }) records unfinished started test as failed without create decisions',
        JSON.stringify({ kinds: crashDefaultDecisions.map((d) => d.kind), summary: crashDefaultSum })
    );

    const crashTargetless = new RunResults([]);
    crashTargetless.stream({ kind: 'started', identifier: 'freeCrash()' });
    const crashTargetlessDecisions = crashTargetless.end([], false);
    report(
        crashTargetlessDecisions.every((d) => d.kind !== 'create') && crashTargetless.counts().failed === 1,
        'targetless RunResults([]) records mid-test crash in counts() without emitting create decisions',
        JSON.stringify({ kinds: crashTargetlessDecisions.map((d) => d.kind), counts: crashTargetless.counts() })
    );

    const crashCancelled = new RunResults([], { defaultTarget: T });
    crashCancelled.stream({ kind: 'started', identifier: 'Suite/interrupted()' });
    crashCancelled.end([], true);
    report(crashCancelled.counts().failed === 0, 'RunResults([]) cancelled run does not fail pending started tests', JSON.stringify(crashCancelled.counts()));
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

        // Results.swift joins the target: the answer that lists its classes and suites, a nested one among them.
        const beforeResults = refreshes();
        write('Tests/Results.swift', fs.readFileSync(path.join(FIXTURE, 'Results.swift'), 'utf8'));
        server.update({ projectDir: workspace, targets: graph() });
        const resultsRefreshed = await until(() => refreshes() > beforeResults, 60000, 250);
        const withResults = await languageServer.request('workspace/tests', {}, 120000);
        const resultsRelative = canonical(JSON.parse(JSON.stringify(withResults).split(pathToFileURL(workspace).href).join(WORKSPACE_URL)));
        if (UPDATE) {
            fs.writeFileSync(RECORDED_RESULTS_TREE, `${JSON.stringify(resultsRelative, null, 2)}\n`);
            console.log(`        rewrote ${path.relative(REPO, RECORDED_RESULTS_TREE)}: review that diff`);
        }
        report(resultsRefreshed && fs.existsSync(RECORDED_RESULTS_TREE) && same(resultsRelative, canonical(JSON.parse(fs.readFileSync(RECORDED_RESULTS_TREE, 'utf8')))),
            'with Results.swift in the target, the answer is the second recording', `${withResults.length} top-level item(s)`);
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

    // (e) The whole target, with the flags the controller passes: the result bundle and the stream.
    const streamFile = path.join(copy.root, 'results.stream');
    fs.writeFileSync(streamFile, '');
    const whole = spawnSync('xcodebuild', ['test-without-building', '-xctestrun', path.join(products, xctestrun), '-destination', `id=${simulator.udid}`,
        '-derivedDataPath', derivedData, '-resultBundlePath', path.join(copy.root, 'Logs', 'Test', 'Test-check.xcresult'), '-resultStreamPath', streamFile,
        `-only-testing:${TEST_TARGET}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const streamText = recordedStream(fs.readFileSync(streamFile, 'utf8'), copy.workspace);
    const consoleText = recordedConsole(whole.stdout, copy.workspace);
    if (UPDATE) {
        fs.writeFileSync(RESULTS_STREAM, streamText);
        fs.writeFileSync(RESULTS_CONSOLE, consoleText);
        console.log(`        rewrote ${path.relative(REPO, RESULTS_STREAM)} and ${path.relative(REPO, RESULTS_CONSOLE)}: review that diff`);
    }
    const listedTree = testTreeFromSourceKit(answerFor(copy.workspace, RECORDED_RESULTS_TREE), [{ name: TEST_TARGET, moduleName: TEST_TARGET, sources: [] }], { swiftTesting: true });
    const listed = outline(listedTree.nodes).map((line) => line.split(' | ')[0]);
    const live = runStates(listed, whole.stdout, Buffer.from(fs.readFileSync(streamFile, 'utf8'), 'utf8'), 'console first');
    const problems = statesDiffer(live, expectedStates(fs.readFileSync(path.join(FIXTURE, 'Results.swift'), 'utf8')), 'Results.swift');
    report(whole.status === 65 && problems.length === 0,
        "the target run with the result stream: each test's state, and each failure's message at its line in Results.swift",
        `exit ${whole.status}${problems.length ? `; ${problems.join(' | ')}` : ''}`);
}

/**
 * (f) The controller's command lines through a real zsh, with stand-ins on PATH that record each tool's argv: a raw
 * identifier's backticks, `$(…)` and quotes, and the names' quotes and `/`, reach each tool as the words they were.
 */
function checkCommandLines() {
    console.log('the Testing view\'s command lines through zsh');
    const { testingViewCommandLine } = require(path.join(OUT, 'generators', 'buildTasks.js'));
    const { derivedDataPathForScheme, testResultBundlePath } = require(path.join(OUT, 'utils', 'destination.js'));
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-testing-view-lines-')));
    try {
        const bin = path.join(root, 'bin');
        const cwd = path.join(root, 'cwd');
        const zdotdir = path.join(root, 'zdotdir');
        for (const folder of [bin, cwd, zdotdir]) { fs.mkdirSync(folder); }
        const record = path.join(root, 'calls.jsonl');
        const recorder = path.join(root, 'record.js');
        fs.writeFileSync(recorder, `require('fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
        const quoted = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
        for (const tool of ['xcodebuild', 'xcrun', 'rm', 'open']) {
            fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(recorder)} ${tool} "$@"\n`, { mode: 0o755 });
        }
        const zsh = (line) => {
            fs.writeFileSync(record, '');
            const ran = spawnSync('/bin/zsh', ['-c', line], { cwd, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ZDOTDIR: zdotdir } });
            const calls = fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text));
            return { status: ran.status, calls, stderr: (ran.stderr || '').trim() };
        };

        const ids = [];
        const walk = (nodes) => { for (const node of nodes) { ids.push(node.id); walk(node.children); } };
        walk(testTreeFromSourceKit(answerFor('/WORKSPACE', RECORDED_RAW), [{ name: 'RawPkgTests', moduleName: 'RawPkgTests', sources: [] }], { swiftTesting: true }).nodes);
        const pick = (part) => ids.find((id) => id.includes(part));
        const include = ['`touch the button`', '`returns $0`', '`handles "quotes"`', '`runs $(touch MARKER)`', '`Suite with spaces`', '`free $HOME`'].map(pick);
        const skipped = pick('`costs $5`');
        report(include.every(Boolean) && Boolean(skipped), 'the recorded answer gives the raw-identifier ids, backticks kept', include.filter(Boolean).join(', '));
        if (!include.every(Boolean) || !skipped) { return; }
        include.push(include[0].replace('`touch the button`', "`it's fine`"));
        const filters = [...include.map((id) => `-only-testing:${id}`), `-skip-testing:${skipped}`];

        const SCHEME = 'My/App $(touch MARKER) "q" `x`';
        const UDID = '00000000-0000-0000-0000-00000000000A';
        const base = { projectFile: "My App's.xcodeproj", schemeName: SCHEME, targetName: 'RawPkgTests', productName: 'App', devBundleId: true };
        const DEVICE_HUB = { developerDir: '/Fixture/Xcode.app/Contents/Developer', appPath: '/Fixture/Xcode.app', version: null, simulatorUI: { kind: 'deviceHub', appPath: '/Fixture/Xcode.app' } };
        const NO_UI = { ...DEVICE_HUB, simulatorUI: null };
        const derivedData = derivedDataPathForScheme(root, SCHEME);
        const streamFile = path.join(root, 'stream folder', 'results.stream');
        const bundle = testResultBundlePath(root, SCHEME, '2026.12.01_00-00-00-000-1');
        const coverage = path.join(derivedData, 'coverage.xcresult');
        report(path.dirname(bundle) === path.join(derivedData, 'Logs', 'Test') && path.basename(bundle) === 'Test-My%2FApp $(touch MARKER) "q" `x`-2026.12.01_00-00-00-000-1.xcresult'
            && path.basename(derivedData) === 'My%2FApp $(touch MARKER) "q" `x`',
            'the result bundle lies directly in the workspace scheme\'s Logs/Test, a `/` of the scheme as %2F in both folder and bundle names', path.basename(bundle));

        const selections = [
            ['a simulator, Device Hub revealing it', { ...base, simulatorDevice: 'iPhone', simulatorUdid: UDID, destinationType: 'simulator' }, ['-destination', `id=${UDID}`], DEVICE_HUB,
                [['xcrun', 'simctl', 'boot', UDID], ['open', '-a', '/Fixture/Xcode.app', `devices://device/open?id=${UDID}`]]],
            ['a simulator, nothing to reveal it with', { ...base, simulatorDevice: 'iPhone', simulatorUdid: UDID, destinationType: 'simulator' }, ['-destination', `id=${UDID}`], NO_UI,
                [['xcrun', 'simctl', 'boot', UDID]]],
            ['an old simulator selection without its udid', { ...base, simulatorDevice: 'iPhone $(touch MARKER) "q"', simulatorUdid: '' }, ['-destination', 'id=iPhone $(touch MARKER) "q"'], DEVICE_HUB,
                [['xcrun', 'simctl', 'boot', 'iPhone $(touch MARKER) "q"']]],
            ['a device', { ...base, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000000', deviceIdentifier: '11111111-2222-3333-4444-555555555555', isPhysicalDevice: true, destinationType: 'device' },
                ['-destination', 'id=00000000-0000000000000000', '-allowProvisioningUpdates'], DEVICE_HUB, []],
            ['the Mac', { ...base, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' }, ['-destination', 'platform=macOS', '-allowProvisioningUpdates'], DEVICE_HUB, []],
        ];
        for (const [name, config, destination, toolchain, before] of selections) {
            const xcodebuild = ['xcodebuild', '-project', "My App's.xcodeproj", '-scheme', SCHEME, '-configuration', 'Debug', ...destination, '-derivedDataPath', derivedData, 'PRODUCT_BUNDLE_IDENTIFIER=$(inherited)-dev'];
            const lines = [
                ['Run', { action: 'test', include, exclude: [skipped], resultStream: { file: streamFile, bundle } },
                    [...before, [...xcodebuild, '-resultBundlePath', bundle, '-resultStreamPath', streamFile, 'test', ...filters]]],
                ['Coverage', { action: 'test', include, exclude: [skipped], coverageBundle: coverage, resultStream: { file: streamFile } },
                    [['rm', '-rf', coverage], ...before, [...xcodebuild, '-enableCodeCoverage', 'YES', '-resultBundlePath', coverage, '-resultStreamPath', streamFile, 'test', ...filters]]],
                ['Debug\'s build-for-testing', { action: 'build-for-testing', include, exclude: [skipped] },
                    [[...xcodebuild, 'build-for-testing', ...filters]]],
                ['Debug\'s test-without-building', { action: 'test-without-building', include, exclude: [skipped], resultStream: { file: streamFile, bundle } },
                    [[...xcodebuild, '-resultBundlePath', bundle, '-resultStreamPath', streamFile, 'test-without-building', ...filters]]],
            ];
            const wrong = [];
            for (const [lineName, run, expected] of lines) {
                const ran = zsh(testingViewCommandLine(config, root, run, toolchain));
                if (ran.status !== 0 || !same(ran.calls, expected)) {
                    const at = ran.calls.findIndex((call, index) => !same(call, expected[index]));
                    wrong.push(`${lineName}: exit ${ran.status}${ran.stderr ? `, ${ran.stderr.split('\n')[0]}` : ''}; call ${at < 0 ? ran.calls.length : at + 1} was ${JSON.stringify(ran.calls[at < 0 ? ran.calls.length : at] || 'none')}`);
                }
            }
            report(wrong.length === 0, `${name}: Run, Coverage and Debug's two lines reach each tool word for word`, wrong.join(' | '));
        }
        const left = fs.readdirSync(cwd);
        report(left.length === 0, 'nothing else ran: the folder the lines ran in stays empty', left.join(', '));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function main() {
    checkTree();
    checkScan();
    await checkQueue();
    checkResults();
    checkRuns();
    checkCommandLines();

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

// Its recorders turn a run's raw output into the fixtures' form (scripts/fixtures/testing-view/runs/ was made with them).
module.exports = { recordedStream, recordedConsole };

if (require.main === module) {
    main().catch((error) => {
        console.error(error.stack || error);
        process.exit(1);
    });
}
