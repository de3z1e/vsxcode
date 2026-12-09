#!/usr/bin/env node
/**
 * Direct stubbed-vscode integration check for live window backends:
 *   1. Real compiled out/providers/taskProvider.js (runAgentBuild)
 *   2. Real compiled out/providers/testController.js (listTests & runTestsForAgent)
 *   3. Real compiled out/providers/swiftFormatProvider.js (all 7 materialization hooks + getAgentFormatInfo)
 *   4. Real compiled out/extension.js (socket start, select + reseedBundleIdBaseline, isTrusted, mid-startup deactivate)
 *
 * Isolates HOME, VSXCODE_SOCKETS_DIR, and VSXCODE_FORMAT_DIR into a temp dir so
 * ~/Library/Developer/VSCode/ is never touched.
 *
 * Usage: npm run test:agent-window-bridge
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures');

function writeFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
}

function makeMacFixture(ws, { includeTests = true } = {}) {
    fs.mkdirSync(ws, { recursive: true });
    const srcXcproj = path.join(FIXTURES, 'background-build', 'VSXcodeCheck.xcproj.txt');
    let xcproj = fs.readFileSync(srcXcproj, 'utf8')
        .replace('__WAIT_MARKER__', path.join(ws, '.wait-marker'))
        .replace('__WAIT_AFTER_MARKER__', path.join(ws, '.wait-after-marker'));
    if (!includeTests) {
        // Turn the unit-test target into a plain framework so parseNativeTargets finds zero test targets.
        xcproj = xcproj.replace(/bundle\.unit-test/g, 'framework');
    }
    writeFile(path.join(ws, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), xcproj);
    const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'background-build', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(sources)) {
        writeFile(path.join(ws, rel), text);
    }
    if (includeTests) {
        writeFile(
            path.join(ws, 'VSXcodeCheckTests', 'KitTests.swift'),
            [
                'import XCTest',
                'final class KitTests: XCTestCase {',
                '    func testAlpha() { XCTAssertTrue(true) }',
                '    func testBeta() { XCTAssertTrue(true) }',
                '}',
                ''
            ].join('\n')
        );
    }
    // Minimal shared scheme
    writeFile(
        path.join(ws, 'VSXcodeCheck.xcodeproj', 'xcshareddata', 'xcschemes', 'VSXcodeCheckMain.xcscheme'),
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<Scheme LastUpgradeVersion="1600" version="1.7">',
            '  <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES">',
            '    <BuildActionEntries>',
            '      <BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">',
            '        <BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="T1" BuildableName="VSXcodeCheckMain.framework" BlueprintName="VSXcodeCheckMain" ReferencedContainer="container:VSXcodeCheck.xcodeproj"></BuildableReference>',
            '      </BuildActionEntry>',
            '    </BuildActionEntries>',
            '  </BuildAction>',
            '  <TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES">',
            '    <Testables></Testables>',
            '  </TestAction>',
            '</Scheme>',
            ''
        ].join('\n')
    );
}

// ── Shared stubbed-vscode builder for child suites ───────────────────────────

function createEventEmitterClass() {
    return class EventEmitter {
        constructor() {
            this._listeners = [];
            this.event = (listener) => {
                this._listeners.push(listener);
                return {
                    dispose: () => {
                        const idx = this._listeners.indexOf(listener);
                        if (idx >= 0) { this._listeners.splice(idx, 1); }
                    }
                };
            };
        }
        fire(value) {
            for (const listener of this._listeners.slice()) {
                listener(value);
            }
        }
        dispose() {
            this._listeners = [];
        }
    };
}

function installVscodeStub(stub) {
    const origResolve = Module._resolveFilename;
    const origLoad = Module._load;
    Module._resolveFilename = function (request, ...rest) {
        if (request === 'vscode') { return 'vscode'; }
        return origResolve.call(this, request, ...rest);
    };
    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') { return stub; }
        return origLoad.call(this, request, parent, isMain);
    };
    return () => {
        Module._resolveFilename = origResolve;
        Module._load = origLoad;
    };
}

function makeMemento(initial = {}) {
    const store = { ...initial };
    return {
        get: (key, fallback) => (key in store ? store[key] : fallback),
        update: async (key, value) => {
            if (value === undefined) { delete store[key]; } else { store[key] = value; }
        },
        keys: () => Object.keys(store),
        _store: store
    };
}

// ── Child Suite 1: taskProvider.runAgentBuild ────────────────────────────────

async function runTaskProviderSuite(params) {
    const { ws } = params;
    const results = [];
    const check = (ok, label, detail = '') => results.push({ ok: Boolean(ok), label, detail });

    const EventEmitter = createEventEmitterClass();
    const endTaskEmitter = new EventEmitter();
    const taskExecutions = [];
    const executedTasks = [];
    let taskMode = 'pass'; // 'pass' | 'reject' | 'no-open' | 'delay-before-custom' | 'hold-open'
    let holdOpenRelease = null;

    class Task {
        constructor(definition, scope, name, source, execution, problemMatchers) {
            this.definition = definition;
            this.scope = scope;
            this.name = name;
            this.source = source;
            this.execution = execution;
            this.problemMatchers = problemMatchers;
            this.presentationOptions = {};
        }
    }
    class CustomExecution {
        constructor(callback) { this.callback = callback; }
    }

    const vscodeStub = {
        EventEmitter,
        Task,
        CustomExecution,
        TaskGroup: { Build: 'build', Test: 'test' },
        TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
        TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
        workspace: {
            workspaceFolders: [{ uri: { fsPath: ws, path: ws, scheme: 'file' }, name: path.basename(ws), index: 0 }]
        },
        tasks: {
            get taskExecutions() { return taskExecutions; },
            onDidEndTask: endTaskEmitter.event,
            executeTask: async (task) => {
                executedTasks.push(task);
                if (taskMode === 'reject') {
                    throw new Error('simulated executeTask failure');
                }
                const exec = {
                    task,
                    terminated: false,
                    terminate() {
                        this.terminated = true;
                        if (this._terminal && typeof this._terminal.close === 'function') {
                            this._terminal.close();
                        }
                    }
                };
                taskExecutions.push(exec);

                const runBody = async () => {
                    if (taskMode === 'delay-before-custom') {
                        await new Promise((r) => setTimeout(r, 80));
                    }
                    const term = await task.execution.callback();
                    exec._terminal = term;
                    if (taskMode === 'no-open') {
                        const idx = taskExecutions.indexOf(exec);
                        if (idx >= 0) { taskExecutions.splice(idx, 1); }
                        endTaskEmitter.fire({ execution: exec });
                        return;
                    }
                    if (taskMode === 'hold-open') {
                        await new Promise((r) => { holdOpenRelease = r; });
                        if (exec.terminated) {
                            const idx = taskExecutions.indexOf(exec);
                            if (idx >= 0) { taskExecutions.splice(idx, 1); }
                            endTaskEmitter.fire({ execution: exec });
                            return;
                        }
                    }
                    term.onDidClose(() => {
                        const idx = taskExecutions.indexOf(exec);
                        if (idx >= 0) { taskExecutions.splice(idx, 1); }
                        endTaskEmitter.fire({ execution: exec });
                    });
                    term.open();
                };
                void runBody();
                return exec;
            }
        }
    };

    installVscodeStub(vscodeStub);

    // Intercept child_process.spawn so TaskTerminal runs fast deterministic fake builds while capturing commandLines!
    const capturedCommands = [];
    let spawnBehavior = 'pass'; // 'pass' | 'hang'
    const origSpawn = cp.spawn;
    cp.spawn = function (file, args, options) {
        if (file === '/bin/zsh' && args[0] === '-c') {
            capturedCommands.push(args[1]);
            const fakeScript = spawnBehavior === 'hang'
                ? 'sleep 10'
                : 'echo "** BUILD SUCCEEDED **" && exit 0';
            return origSpawn.call(this, '/bin/zsh', ['-c', fakeScript], options);
        }
        return origSpawn.call(this, file, args, options);
    };

    const { XcodeBuildTaskProvider, TASK_TYPE } = require(path.join(OUT, 'providers', 'taskProvider.js'));
    const { runsPathForWorkspace } = require(path.join(OUT, 'utils', 'runRecords.js'));

    const SHORT_TASKS = new Set(['build', 'build-install', 'test']);
    let externalBusy = false;
    const isShortBusy = () =>
        externalBusy
        || taskExecutions.some((e) => e.task.definition.type === TASK_TYPE && SHORT_TASKS.has(e.task.definition.task));

    const memento = makeMemento();
    const provider = new XcodeBuildTaskProvider(memento, undefined, () => {}, isShortBusy);

    const appConfig = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'My Mac',
        simulatorUdid: '',
        destinationType: 'mac',
        buildConfiguration: 'Release'
    };

    // 1. waitIfBusy: false returns BUSY when short build/test is active
    externalBusy = true;
    const busyRes = await provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: false });
    check(!busyRes.ok && busyRes.code === 'BUSY', 'runAgentBuild waitIfBusy:false fails immediately with BUSY while short build/test active');

    // 2. waitIfBusy: true waits behind short build/test and succeeds once cleared; does NOT hang behind run-and-debug!
    const longConsoleExec = { task: { definition: { type: TASK_TYPE, task: 'run-and-debug' } }, terminate() {} };
    taskExecutions.push(longConsoleExec);
    const waitPromise = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    await new Promise((r) => setTimeout(r, 60));
    externalBusy = false;
    const waitedRes = await waitPromise;
    taskExecutions.splice(taskExecutions.indexOf(longConsoleExec), 1);
    check(
        waitedRes.ok && waitedRes.status === 'passed' && waitedRes.configuration === 'Release'
            && executedTasks[executedTasks.length - 1]?.name === 'Build [Agent]'
            && executedTasks[executedTasks.length - 1]?.presentationOptions?.focus === false,
        'runAgentBuild waitIfBusy:true waits for short build/test, ignores long-lived run-and-debug console, and returns passed BuildToolResult',
        `status=${waitedRes.status} config=${waitedRes.configuration}`
    );

    // 3. forTesting: true on an app target uses testingViewCommandLine (build-for-testing, Debug, NO -only-testing:AppTarget)
    const beforeCmds = capturedCommands.length;
    const forTestRes = await provider.runAgentBuild({ config: appConfig, forTesting: true, isTestTarget: false, waitIfBusy: true });
    const forTestCmd = capturedCommands[beforeCmds] || '';
    check(
        forTestRes.ok && forTestRes.status === 'passed' && forTestRes.action === 'build-for-testing'
            && forTestRes.configuration === 'Debug'
            && forTestCmd.includes('build-for-testing')
            && !forTestCmd.includes('-only-testing:'),
        'runAgentBuild forTesting:true on app target uses testingViewCommandLine in Debug without -only-testing:<appTarget>',
        forTestCmd.slice(0, 120)
    );

    // 4. Abort BEFORE CustomExecution runs -> CANCELLED, zero phantom Runs/ record
    const runsDir = runsPathForWorkspace(ws);
    const runFilesBeforeAbort = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length : 0;
    taskMode = 'delay-before-custom';
    const abortBeforeCustom = new AbortController();
    const pAbortBefore = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true }, abortBeforeCustom.signal);
    await new Promise((r) => setTimeout(r, 15));
    abortBeforeCustom.abort();
    const abortBeforeRes = await pAbortBefore;
    await new Promise((r) => setTimeout(r, 100)); // let delayed CustomExecution fire and confirm it writes no run record
    const runFilesAfterAbort = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length : 0;
    taskMode = 'pass';
    check(
        !abortBeforeRes.ok && abortBeforeRes.code === 'CANCELLED' && runFilesAfterAbort === runFilesBeforeAbort,
        'runAgentBuild abort before CustomExecution returns CANCELLED with zero phantom Runs/ record',
        `before=${runFilesBeforeAbort} after=${runFilesAfterAbort}`
    );

    // 5. Abort AFTER terminal created BEFORE terminal.open() -> finishes cleanly & unblocks agentBuildChain
    taskMode = 'hold-open';
    const abortPreOpen = new AbortController();
    const pPreOpen = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true }, abortPreOpen.signal);
    await new Promise((r) => setTimeout(r, 40));
    abortPreOpen.abort();
    const preOpenRes = await pPreOpen;
    if (holdOpenRelease) { holdOpenRelease(); holdOpenRelease = null; }
    taskMode = 'pass';
    check(
        preOpenRes.ok && preOpenRes.status === 'cancelled',
        'runAgentBuild abort after terminal creation before terminal.open() settles with cancelled RunRecord',
        `status=${preOpenRes.status}`
    );

    // 6. executeTask rejection settles cleanly and leaves agentBuildChain unblocked
    taskMode = 'reject';
    const rejectRes = await provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    taskMode = 'pass';
    const afterRejectRes = await provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    check(
        !rejectRes.ok && rejectRes.code === 'INTERNAL_ERROR' && afterRejectRes.ok && afterRejectRes.status === 'passed',
        'runAgentBuild handles executeTask rejection cleanly without deadlocking subsequent builds'
    );

    // 7. onDidEndTask firing before terminal.open() settles cleanly
    taskMode = 'no-open';
    const noOpenRes = await provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    taskMode = 'pass';
    check(
        noOpenRes.ok && noOpenRes.status === 'cancelled',
        'runAgentBuild handles onDidEndTask firing before terminal.open() without hanging',
        `status=${noOpenRes.status}`
    );

    // 8. deactivate() -> cancelActiveRuns() releases queued waitIfBusy:true build AND kills active hanging build
    externalBusy = true;
    const queuedWait = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    await new Promise((r) => setTimeout(r, 30));
    await provider.cancelActiveRuns();
    const queuedRes = await queuedWait;
    externalBusy = false;

    spawnBehavior = 'hang';
    const hangingBuild = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    await new Promise((r) => setTimeout(r, 80));
    await provider.cancelActiveRuns();
    const killedRes = await hangingBuild;
    spawnBehavior = 'pass';
    check(
        !queuedRes.ok && queuedRes.code === 'CANCELLED' && killedRes.ok && killedRes.status === 'cancelled',
        'cancelActiveRuns() cancels both queued waitIfBusy builds and running agent builds cleanly',
        `queued=${queuedRes.code} killed=${killedRes.status}`
    );

    // 9. cancelActiveRuns() during pre-CustomExecution gap increments cancelEpoch, cancels cleanly, and terminates late executeTask handle
    const runFilesBeforeGap = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length : 0;
    taskMode = 'delay-before-custom';
    const gapBuild = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true });
    await new Promise((r) => setTimeout(r, 15));
    await provider.cancelActiveRuns();
    const gapRes = await gapBuild;
    await new Promise((r) => setTimeout(r, 100));
    const runFilesAfterGap = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length : 0;
    taskMode = 'pass';
    check(
        !gapRes.ok && gapRes.code === 'CANCELLED' && runFilesAfterGap === runFilesBeforeGap,
        'taskProvider.cancelActiveRuns() during pre-CustomExecution gap cancels via cancelEpoch with zero phantom Runs/ record',
        `code=${gapRes.code} before=${runFilesBeforeGap} after=${runFilesAfterGap}`
    );

    // 10. onRunAbort followed immediately by cancelActiveRuns() awaits the same killAndWait + session.finish cleanup cleanly
    spawnBehavior = 'hang';
    const abortRaceCtrl = new AbortController();
    const abortRaceBuild = provider.runAgentBuild({ config: appConfig, forTesting: false, isTestTarget: false, waitIfBusy: true }, abortRaceCtrl.signal);
    await new Promise((r) => setTimeout(r, 80));
    abortRaceCtrl.abort();
    await provider.cancelActiveRuns();
    const abortRaceRes = await abortRaceBuild;
    spawnBehavior = 'pass';
    check(
        abortRaceRes.ok && abortRaceRes.status === 'cancelled',
        'taskProvider.cancelActiveRuns() immediately after signal abort awaits the same cleanup promise cleanly',
        `status=${abortRaceRes.status}`
    );

    cp.spawn = origSpawn;
    return results;
}

// ── Child Suite 2: testController.listTests & runTestsForAgent ───────────────

async function runTestControllerSuite(params) {
    const { ws, noTestsWs } = params;
    const results = [];
    const check = (ok, label, detail = '') => results.push({ ok: Boolean(ok), label, detail });

    const EventEmitter = createEventEmitterClass();
    class CancellationTokenSource {
        constructor() {
            this._emitter = new EventEmitter();
            this.token = {
                isCancellationRequested: false,
                onCancellationRequested: this._emitter.event
            };
        }
        cancel() {
            if (!this.token.isCancellationRequested) {
                this.token.isCancellationRequested = true;
                this._emitter.fire();
            }
        }
        dispose() { this._emitter.dispose(); }
    }
    class TestRunRequest {
        constructor(include, exclude) { this.include = include; this.exclude = exclude; }
    }
    class Position { constructor(line, character) { this.line = line; this.character = character; } }
    class Range { constructor(sl, sc, el, ec) { this.start = new Position(sl, sc); this.end = new Position(el, ec); } }
    class Location { constructor(uri, pos) { this.uri = uri; this.range = pos; } }
    class TestMessage { constructor(message) { this.message = message; } }

    function makeCollection() {
        const map = new Map();
        return {
            get size() { return map.size; },
            add(item) { map.set(item.id, item); },
            delete(id) { map.delete(id); },
            get(id) { return map.get(id); },
            replace(items) {
                map.clear();
                for (const item of items) { map.set(item.id, item); }
            },
            [Symbol.iterator]() { return map[Symbol.iterator](); }
        };
    }

    const runEvents = [];
    const createdRunNames = [];

    const vscodeStub = {
        EventEmitter,
        CancellationTokenSource,
        TestRunRequest,
        Position,
        Range,
        Location,
        TestMessage,
        TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
        Uri: { file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }) },
        window: { showErrorMessage: () => {} },
        tests: {
            createTestController: (id, label) => {
                const items = makeCollection();
                return {
                    id,
                    label,
                    items,
                    createRunProfile: () => ({ dispose() {} }),
                    createTestItem: (itemId, itemLabel, uri) => ({
                        id: itemId,
                        label: itemLabel,
                        uri,
                        children: makeCollection()
                    }),
                    createTestRun: (_request, name) => {
                        createdRunNames.push(name);
                        return {
                            enqueued: (item) => runEvents.push(`enqueued:${item.id}`),
                            started: (item) => runEvents.push(`started:${item.id}`),
                            passed: (item) => runEvents.push(`passed:${item.id}`),
                            failed: (item) => runEvents.push(`failed:${item.id}`),
                            skipped: (item) => runEvents.push(`skipped:${item.id}`),
                            appendOutput: () => {},
                            end: () => runEvents.push('end')
                        };
                    },
                    dispose: () => {}
                };
            }
        }
    };

    installVscodeStub(vscodeStub);

    let spawnMode = 'pass-alpha'; // 'pass-alpha' | 'pass-unindexed' | 'hang'
    const spawnedCommands = [];
    const origSpawn = cp.spawn;
    cp.spawn = function (file, args, options) {
        if (file === '/bin/zsh' && args[0] === '-c') {
            spawnedCommands.push(args[1]);
            if (spawnMode === 'hang') {
                return origSpawn.call(this, '/bin/zsh', ['-c', 'sleep 10'], options);
            }
            const lines = spawnMode === 'pass-unindexed'
                ? [
                    "Test Case '-[VSXcodeCheckTests.KitTests testInheritedOrNew]' started.",
                    "Test Case '-[VSXcodeCheckTests.KitTests testInheritedOrNew]' passed (0.008 seconds).",
                    '** TEST SUCCEEDED **'
                ]
                : [
                    "Test Case '-[VSXcodeCheckTests.KitTests testAlpha]' started.",
                    "Test Case '-[VSXcodeCheckTests.KitTests testAlpha]' passed (0.012 seconds).",
                    '** TEST SUCCEEDED **'
                ];
            const script = lines.map((l) => `printf '%s\\n' ${JSON.stringify(l)}`).join('; ') + '; exit 0';
            return origSpawn.call(this, '/bin/zsh', ['-c', script], options);
        }
        return origSpawn.call(this, file, args, options);
    };

    const { XCTestController } = require(path.join(OUT, 'providers', 'testController.js'));
    const { runsPathForWorkspace } = require(path.join(OUT, 'utils', 'runRecords.js'));

    const config = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'My Mac',
        simulatorUdid: '',
        destinationType: 'mac',
        buildConfiguration: 'Debug'
    };

    // 1. Fresh controller (unopened Testing view) -> runTestsForAgent triggers lazy discovery & scopes leafItems strictly
    const controllerState = makeMemento({ buildTaskConfig: config });
    const controller = new XCTestController(controllerState, ws, undefined, () => {});
    const targetedRes = await controller.runTestsForAgent({
        config,
        targets: [],
        tests: ['VSXcodeCheckTests/KitTests/testAlpha'],
        exclude: []
    });
    const betaSkipped = runEvents.includes('skipped:VSXcodeCheckTests/KitTests/testBeta');
    const betaEnqueued = runEvents.includes('enqueued:VSXcodeCheckTests/KitTests/testBeta');
    check(
        targetedRes.ok && targetedRes.status === 'passed'
            && targetedRes.passed === 1 && targetedRes.failed === 0 && targetedRes.skipped === 0
            && createdRunNames.includes('Xcode Tests [Agent]')
            && !betaSkipped && !betaEnqueued,
        'XCTestController.runTestsForAgent populates lazy discovery on unopened view and scopes leafItems so unselected tests are never marked skipped',
        `passed=${targetedRes.passed} skipped=${targetedRes.skipped} events=${runEvents.join(',')}`
    );

    // 2. Unindexed / inherited XCTest console method still records pass/fail verdict (never silently dropped)
    spawnMode = 'pass-unindexed';
    const unindexedRes = await controller.runTestsForAgent({
        config,
        targets: [],
        tests: ['VSXcodeCheckTests/KitTests/testInheritedOrNew'],
        exclude: []
    });
    spawnMode = 'pass-alpha';
    check(
        unindexedRes.ok && unindexedRes.status === 'passed'
            && unindexedRes.passed === 1
            && unindexedRes.tests.some((t) => t.id === 'VSXcodeCheckTests/KitTests/testInheritedOrNew' && t.status === 'passed'),
        'XCTestController.runTestsForAgent records console pass/fail verdicts for unindexed/inherited test methods',
        JSON.stringify(unindexedRes.tests)
    );

    // 3. listTests() returns discovered targets/classes/methods
    const listed = await controller.listTests();
    check(
        listed.ok && listed.source === 'scan' && listed.counts.targets === 1 && listed.counts.tests === 2,
        'XCTestController.listTests returns discovered test tree',
        JSON.stringify(listed.counts)
    );

    // 3. Invalid target name returns TARGET_NOT_FOUND without spawning
    const cmdsBeforeBadTarget = spawnedCommands.length;
    const badTarget = await controller.runTestsForAgent({ config, targets: ['NoSuchTests'], tests: [], exclude: [] });
    check(
        !badTarget.ok && badTarget.code === 'TARGET_NOT_FOUND' && spawnedCommands.length === cmdsBeforeBadTarget,
        'XCTestController.runTestsForAgent rejects unknown target with TARGET_NOT_FOUND without spawning'
    );

    // 4. deactivate() -> cancelActiveRuns() cancels an in-flight test run cleanly
    spawnMode = 'hang';
    const hangRun = controller.runTestsForAgent({
        config,
        targets: [],
        tests: ['VSXcodeCheckTests/KitTests/testAlpha'],
        exclude: []
    });
    await new Promise((r) => setTimeout(r, 80));
    await controller.cancelActiveRuns();
    const cancelledTestRes = await hangRun;
    spawnMode = 'pass-alpha';
    check(
        cancelledTestRes.ok && cancelledTestRes.status === 'cancelled',
        'XCTestController.cancelActiveRuns() cancels in-flight agent test run and resolves with cancelled TestRunRecord',
        `status=${cancelledTestRes.status}`
    );
    // 5. Project switch on SAME controller (without awaiting refresh) invalidates stale discovery cache immediately
    const noTestsBundle = path.join(ws, 'NoTests.xcodeproj');
    fs.mkdirSync(noTestsBundle, { recursive: true });
    const strippedXcproj = fs.readFileSync(path.join(ws, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), 'utf8')
        .replace(/bundle\.unit-test/g, 'framework');
    writeFile(path.join(noTestsBundle, 'project.xcproj'), strippedXcproj);
    const configNoTests = { ...config, projectFile: 'NoTests.xcodeproj' };
    await controllerState.update('buildTaskConfig', configNoTests);
    const listAfterSwitch = await controller.listTests();
    const runAfterSwitch = await controller.runTestsForAgent({ config: configNoTests, targets: [], tests: [], exclude: [] });
    check(
        listAfterSwitch.ok && listAfterSwitch.counts.targets === 0
            && !runAfterSwitch.ok && runAfterSwitch.code === 'NO_TEST_TARGETS',
        'XCTestController invalidates stale discovery across projectFile switches in listTests() and runTestsForAgent()'
    );
    controller.dispose();

    // 6. Project with ZERO test targets returns NO_TEST_TARGETS without spawning xcodebuild or writing a bogus Runs/ record
    const noTestsController = new XCTestController(makeMemento({ buildTaskConfig: config }), noTestsWs, undefined, () => {});
    const cmdsBeforeNoTests = spawnedCommands.length;
    const noTestsRes = await noTestsController.runTestsForAgent({ config, targets: [], tests: [], exclude: [] });
    const noTestsRunsExists = fs.existsSync(runsPathForWorkspace(noTestsWs));
    check(
        !noTestsRes.ok && noTestsRes.code === 'NO_TEST_TARGETS'
            && spawnedCommands.length === cmdsBeforeNoTests
            && !noTestsRunsExists,
        'XCTestController.runTestsForAgent returns NO_TEST_TARGETS without spawning or creating a bogus Runs/ record'
    );
    noTestsController.dispose();

    // 7. cancelActiveRuns() and AbortSignal during lazy discovery unblock BOTH listTests(signal) and runTestsForAgent(request, signal)
    let releaseSlowDiscovery;
    const slowController = new XCTestController(makeMemento({ buildTaskConfig: config }), ws, undefined, () => {});
    slowController.setLanguageTests({
        settled: Promise.resolve(),
        active: () => true,
        tests: () => new Promise((resolve) => { releaseSlowDiscovery = () => resolve(undefined); })
    });
    const cmdsBeforeSlow = spawnedCommands.length;
    const listAbortCtrl = new AbortController();
    const slowListAbortPromise = slowController.listTests(listAbortCtrl.signal);
    await new Promise((r) => setTimeout(r, 25));
    listAbortCtrl.abort();
    const slowListAborted = await slowListAbortPromise;

    const slowListCancelPromise = slowController.listTests();
    const slowRunCancelPromise = slowController.runTestsForAgent({ config, targets: [], tests: [], exclude: [] });
    await new Promise((r) => setTimeout(r, 25));
    await slowController.cancelActiveRuns();
    const slowListCancelled = await slowListCancelPromise;
    const slowRunCancelled = await slowRunCancelPromise;
    if (releaseSlowDiscovery) { releaseSlowDiscovery(); }
    await new Promise((r) => setTimeout(r, 25));
    check(
        !slowListAborted.ok && slowListAborted.code === 'CANCELLED'
            && !slowListCancelled.ok && slowListCancelled.code === 'CANCELLED'
            && !slowRunCancelled.ok && slowRunCancelled.code === 'CANCELLED'
            && spawnedCommands.length === cmdsBeforeSlow,
        'XCTestController unblocks lazy discovery on signal abort and cancelActiveRuns() for both listTests() and runTestsForAgent() without starting a run',
        `listAbort=${slowListAborted.code} listCancel=${slowListCancelled.code} runCancel=${slowRunCancelled.code}`
    );
    slowController.dispose();

    cp.spawn = origSpawn;
    return results;
}

// ── Child Suite 3: SwiftFormatProvider all 7 materialization hooks ───────────

async function runSwiftFormatSuite(params) {
    const { ws, formatDir } = params;
    const results = [];
    const check = (ok, label, detail = '') => results.push({ ok: Boolean(ok), label, detail });

    const EventEmitter = createEventEmitterClass();
    const watcherCallbacks = { change: [], create: [], delete: [] };
    const disposable = { dispose() {} };

    const vscodeStub = {
        EventEmitter,
        RelativePattern: class RelativePattern { constructor(b, p) { this.base = b; this.pattern = p; } },
        languages: { createDiagnosticCollection: () => ({ set() {}, clear() {}, delete() {}, dispose() {} }) },
        workspace: {
            workspaceFolders: [{ uri: { fsPath: ws, path: ws, scheme: 'file' }, name: path.basename(ws), index: 0 }],
            textDocuments: [],
            createFileSystemWatcher: () => ({
                onDidChange: (cb) => { watcherCallbacks.change.push(cb); return disposable; },
                onDidCreate: (cb) => { watcherCallbacks.create.push(cb); return disposable; },
                onDidDelete: (cb) => { watcherCallbacks.delete.push(cb); return disposable; },
                dispose() {}
            }),
            onWillSaveTextDocument: () => disposable,
            onDidSaveTextDocument: () => disposable,
            onDidOpenTextDocument: () => disposable,
            onDidCloseTextDocument: () => disposable,
            onDidChangeTextDocument: () => disposable
        }
    };

    installVscodeStub(vscodeStub);

    // Create a fake swift-format executable returning predictable --version and dump-configuration output
    const fakeBin = path.join(ws, 'fake-swift-format');
    writeFile(
        fakeBin,
        [
            '#!/bin/sh',
            'if [ "$1" = "--version" ]; then echo "600.0.0"; exit 0; fi',
            'if [ "$1" = "dump-configuration" ]; then echo \'{"version":1,"rules":{"AllPublicDeclarationsHaveDocumentation":false,"AlwaysUseLowerCamelCase":true}}\'; exit 0; fi',
            'exit 0',
            ''
        ].join('\n')
    );
    fs.chmodSync(fakeBin, 0o755);

    const { SwiftFormatProvider } = require(path.join(OUT, 'providers', 'swiftFormatProvider.js'));
    const { materializedFormatConfigPath } = require(path.join(OUT, 'agent', 'formatConfig.js'));

    const wsState = makeMemento({ swiftFormatConfig: { path: fakeBin, lineLength: 100 } });
    const globalState = makeMemento();
    const provider = new SwiftFormatProvider(wsState, globalState, () => {});
    const expectedMatPath = materializedFormatConfigPath(ws, formatDir);
    const readMat = () => JSON.parse(fs.readFileSync(expectedMatPath, 'utf8'));

    // Hook 1: resolvePathAndVersion (loads defaultDumpConfig -> rules populated!)
    await provider.resolvePathAndVersion();
    const afterResolve = readMat();
    const info1 = provider.getAgentFormatInfo(ws);
    check(
        fs.existsSync(expectedMatPath) && afterResolve.rules?.AlwaysUseLowerCamelCase === true
            && info1.configPath === expectedMatPath && info1.binaryPath === fakeBin && info1.profileMode === 'global',
        'SwiftFormatProvider hook 1 (resolvePathAndVersion) materializes effective config with rules & populates getAgentFormatInfo',
        `rules=${Object.keys(afterResolve.rules || {}).length}`
    );

    // Hook 2: updateConfig (global mode updates global profile)
    await provider.updateConfig({ lineLength: 112 });
    check(readMat().lineLength === 112, 'SwiftFormatProvider hook 2 (updateConfig) updates materialized config');

    // Hook 3: setProfileMode ('local')
    await provider.setProfileMode('local');
    await provider.updateConfig({ lineLength: 88 });
    check(
        readMat().lineLength === 88 && provider.getAgentFormatInfo(ws).profileMode === 'local',
        'SwiftFormatProvider hook 3 (setProfileMode -> local) materializes local config'
    );

    // Hook 4: saveLocalToGlobal (then switch back to global and confirm 88 persisted)
    await provider.saveLocalToGlobal();
    await provider.setProfileMode('global');
    check(readMat().lineLength === 88, 'SwiftFormatProvider hook 4 (saveLocalToGlobal) keeps materialized config synced');

    // Hook 5: saveGlobalToLocal (modify global to 96, save to local, switch to local)
    await provider.updateConfig({ lineLength: 96 });
    await provider.saveGlobalToLocal();
    await provider.setProfileMode('local');
    check(readMat().lineLength === 96, 'SwiftFormatProvider hook 5 (saveGlobalToLocal) updates local config & materialized JSON');

    // Hook 6: syncFromConfigFile (external edit to .vscode/.swift-format)
    // Wait past the 500ms _writingConfigFile guard set by setProfileMode/writeConfigFile
    await new Promise((r) => setTimeout(r, 550));
    writeFile(path.join(ws, '.vscode', '.swift-format'), JSON.stringify({ version: 1, lineLength: 132 }, null, 2) + '\n');
    await provider.syncFromConfigFile();
    check(readMat().lineLength === 132, 'SwiftFormatProvider hook 6 (syncFromConfigFile) re-materializes synced config');

    // Hook 7: onConfigFileDeleted (triggered via file watcher onDidDelete in local mode -> resets to default 100)
    fs.rmSync(path.join(ws, '.vscode', '.swift-format'), { force: true });
    for (const cb of watcherCallbacks.delete) {
        await cb();
    }
    await new Promise((r) => setTimeout(r, 50));
    check(readMat().lineLength === 100, 'SwiftFormatProvider hook 7 (onConfigFileDeleted) resets local profile & re-materializes default lineLength=100');

    // Overlapping rapid updates serialize so the newest effective config always wins on disk
    await Promise.all([
        provider.updateConfig({ lineLength: 82 }),
        provider.updateConfig({ lineLength: 140 })
    ]);
    check(readMat().lineLength === 140, 'SwiftFormatProvider serializes overlapping materializeEffectiveConfig calls so latest config wins');

    provider.dispose();
    return results;
}

// ── Child Suite 4: extension.ts live socket, select, isTrusted, deactivate ───

async function runExtensionSuite(params) {
    const { ws, socketsDir, formatDir, isTrusted, immediateDeactivate } = params;
    const results = [];
    const check = (ok, label, detail = '') => results.push({ ok: Boolean(ok), label, detail });

    const EventEmitter = createEventEmitterClass();
    const disposable = { dispose() {} };
    const setContextCalls = [];
    const logs = [];
    let pendingWarningCount = 0;
    let resolvePendingWarning;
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

    const vscodeStub = {
        EventEmitter,
        Disposable: { from: (...items) => ({ dispose() { for (const i of items) { i?.dispose?.(); } } }) },
        TreeItem: class TreeItem { constructor(label) { this.label = label; } },
        ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
        RelativePattern: class RelativePattern { constructor(b, p) { this.base = b; this.pattern = p; } },
        Uri: { file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }) },
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
        TaskGroup: { Build: 'build', Test: 'test' },
        TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
        TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
        TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
        workspace: {
            isTrusted,
            workspaceFolders: [{ uri: { fsPath: ws, path: ws, scheme: 'file' }, name: path.basename(ws), index: 0 }],
            workspaceFile: undefined,
            textDocuments: [],
            getConfiguration: () => ({
                get: (_k, fallback) => fallback,
                has: () => false,
                inspect: () => ({}),
                update: async () => {}
            }),
            createFileSystemWatcher: () => ({
                onDidCreate: () => disposable,
                onDidChange: () => disposable,
                onDidDelete: () => disposable,
                dispose() {}
            }),
            onWillSaveTextDocument: () => disposable,
            onDidSaveTextDocument: () => disposable,
            onDidOpenTextDocument: () => disposable,
            onDidCloseTextDocument: () => disposable,
            onDidChangeTextDocument: () => disposable,
            onDidChangeConfiguration: () => disposable,
            onDidRenameFiles: () => disposable,
            onDidCreateFiles: () => disposable,
            onDidDeleteFiles: () => disposable
        },
        window: {
            createOutputChannel: () => ({
                appendLine: (line) => logs.push(String(line)),
                append() {},
                show() {},
                clear() {},
                dispose() {}
            }),
            createTreeView: () => ({ dispose() {}, reveal: async () => {} }),
            registerTreeDataProvider: () => disposable,
            registerWebviewViewProvider: () => disposable,
            showWarningMessage: async (msg) => {
                if (typeof msg === 'string' && msg.includes('sensitive build setting')) {
                    pendingWarningCount += 1;
                    return new Promise((resolve) => { resolvePendingWarning = resolve; });
                }
                return undefined;
            },
            showInformationMessage: async () => undefined,
            showErrorMessage: async () => undefined
        },
        commands: {
            registerCommand: () => disposable,
            executeCommand: async (id, ...args) => {
                if (id === 'setContext') { setContextCalls.push(args); }
                return undefined;
            }
        },
        languages: {
            createDiagnosticCollection: () => ({ set() {}, clear() {}, delete() {}, dispose() {} }),
            registerDocumentFormattingEditProvider: () => disposable
        },
        tasks: {
            taskExecutions: [],
            registerTaskProvider: () => disposable,
            onDidEndTask: () => disposable,
            onDidEndTaskProcess: () => disposable,
            onDidStartTask: () => disposable
        },
        debug: {
            activeDebugSession: undefined,
            registerDebugConfigurationProvider: () => disposable,
            registerDebugAdapterTrackerFactory: () => disposable,
            onDidStartDebugSession: () => disposable,
            onDidTerminateDebugSession: () => disposable
        },
        tests: {
            createTestController: () => ({
                items: { replace() {}, add() {}, delete() {}, [Symbol.iterator]: function* () {} },
                createRunProfile: () => disposable,
                createTestItem: (id, label) => ({ id, label, children: { replace() {}, add() {}, [Symbol.iterator]: function* () {} } }),
                dispose() {}
            })
        },
        extensions: {
            getExtension: () => undefined,
            onDidChange: () => disposable
        }
    };

    installVscodeStub(vscodeStub);

    // Stub vscode-languageclient/node to prevent starting a real SourceKit-LSP during extension activation check
    const origResolve = Module._resolveFilename;
    const origLoad = Module._load;
    Module._resolveFilename = function (request, ...rest) {
        if (request === 'vscode-languageclient/node') { return request; }
        return origResolve.call(this, request, ...rest);
    };
    Module._load = function (request, parent, isMain) {
        if (request === 'vscode-languageclient/node') { return universal('vscode-languageclient'); }
        return origLoad.call(this, request, parent, isMain);
    };

    // Place a VSXcode-managed Package.swift so extension activates cleanly in package mode (no real SourceKit-LSP)
    writeFile(
        path.join(ws, 'Package.swift'),
        '// swift-tools-version: 5.9\n// Generated by VSXcode — do not edit\nimport PackageDescription\nlet package = Package(name: "VSXcodeCheck")\n'
    );

    const extension = require(path.join(OUT, 'extension.js'));
    const { findLiveSocketForWorkspace, createSocketToolClient } = require(path.join(OUT, 'agent', 'socketBridge.js'));
    const { materializedFormatConfigPath } = require(path.join(OUT, 'agent', 'formatConfig.js'));

    const wsState = makeMemento();
    const globalState = makeMemento();
    const context = {
        subscriptions: [],
        workspaceState: wsState,
        globalState,
        extensionUri: { fsPath: REPO },
        extension: { packageJSON: { version: '4.2.0-check' } }
    };

    extension.activate(context);

    if (immediateDeactivate) {
        // Call deactivate() immediately before server.listen() settles!
        await extension.deactivate();
        await new Promise((r) => setTimeout(r, 150));
        const liveAfter = findLiveSocketForWorkspace(ws, { socketsDir });
        const discoveryFiles = fs.existsSync(socketsDir) ? fs.readdirSync(socketsDir).filter((f) => f.endsWith('.json')) : [];
        check(
            liveAfter === undefined && discoveryFiles.length === 0,
            'extension.ts mid-startup deactivate() disposes late-settling socket server with zero lingering discovery JSON',
            `files=[${discoveryFiles.join(',')}]`
        );
        return results;
    }

    // Wait for socket server discovery JSON to appear
    const deadline = Date.now() + 5000;
    let live;
    while (Date.now() < deadline) {
        live = findLiveSocketForWorkspace(ws, { socketsDir });
        if (live) { break; }
        await new Promise((r) => setTimeout(r, 30));
    }
    check(
        live !== undefined && live.extensionVersion === '4.2.0-check',
        `extension.ts (isTrusted=${isTrusted}) starts workspace MCP socket server on activation`,
        live?.socketPath || 'missing'
    );

    const client = createSocketToolClient(live.socketPath);
    const statusRes = await client.callTool('status', {});
    const expectedFmt = materializedFormatConfigPath(ws, formatDir);
    const { indexPathForWorkspace } = require(path.join(OUT, 'utils', 'destination.js'));
    const expectedIndexPath = indexPathForWorkspace(ws);
    check(
        statusRes.ok && statusRes.mode === 'window'
            && statusRes.projectFile === 'VSXcodeCheck.xcodeproj'
            && statusRes.format === 'xcproj'
            && statusRes.indexPath === expectedIndexPath
            && statusRes.swiftFormatConfigPath === expectedFmt,
        `extension.ts status over real Unix socket returns mode:"window", projectFile/format, workspace-keyed indexPath, and materialized swiftFormatConfigPath (isTrusted=${isTrusted})`,
        `proj=${statusRes.projectFile} fmt=${statusRes.format} idxMatch=${statusRes.indexPath === expectedIndexPath}`
    );

    if (!isTrusted) {
        const selectRes = await client.callTool('select', { scheme: 'VSXcodeCheckMain', destination: 'mac' });
        const buildRes = await client.callTool('build', { destination: 'mac' });
        const setRes = await client.callTool('set_build_setting', { key: 'SWIFT_VERSION', value: '6.0' });
        const projRes = await client.callTool('project', {});
        check(
            selectRes.code === 'WORKSPACE_UNTRUSTED'
                && buildRes.code === 'WORKSPACE_UNTRUSTED'
                && setRes.code === 'WORKSPACE_UNTRUSTED'
                && projRes.ok === true,
            'extension.ts enforces vscode.workspace.isTrusted === true on mutating/executing tools while allowing read-only project'
        );
    } else {
        const selectRes = await client.callTool('select', {
            scheme: 'VSXcodeCheckMain',
            configuration: 'Debug',
            destination: 'mac'
        });
        const selectReleaseRes = await client.callTool('select', {
            configuration: 'Release'
        });
        const storedCfg = wsState.get('buildTaskConfig');
        const configuredContextSet = setContextCalls.some(([k, v]) => k === 'vsxcode.buildTasksConfigured' && v === true);
        check(
            selectRes.ok && selectRes.scheme === 'VSXcodeCheckMain' && selectRes.configuration === 'Debug'
                && selectReleaseRes.ok && selectReleaseRes.configuration === 'Release'
                && storedCfg?.schemeName === 'VSXcodeCheckMain'
                && storedCfg?.buildConfiguration === 'Release'
                && storedCfg?.destinationType === 'mac'
                && typeof storedCfg?.productName === 'string' && storedCfg.productName.length > 0
                && configuredContextSet,
            'extension.ts select over real Unix socket seeds buildTaskConfig, sets vsxcode.buildTasksConfigured, transitions Debug -> Release, and updates productName/baseline',
            JSON.stringify(storedCfg)
        );
    }

    if (isTrusted) {
        // Leave a sensitive-setting confirmation modal in flight across deactivate() to prove deactivate() aborts & drains promptly
        const inflightSensitive = client.callTool('set_build_setting', {
            key: 'DEVELOPMENT_TEAM',
            value: 'ZZZZZ99999'
        });
        const warnDeadline = Date.now() + 2000;
        while (pendingWarningCount === 0 && Date.now() < warnDeadline) {
            await new Promise((r) => setTimeout(r, 15));
        }
        const tDeact0 = Date.now();
        await extension.deactivate();
        const deactMs = Date.now() - tDeact0;
        const inflightRes = await inflightSensitive;
        if (resolvePendingWarning) { resolvePendingWarning('Allow'); }
        const afterDeactivate = findLiveSocketForWorkspace(ws, { socketsDir });
        check(
            pendingWarningCount === 1 && deactMs < 2000
                && !inflightRes.ok && inflightRes.code === 'SOCKET_DISCONNECTED'
                && afterDeactivate === undefined,
            'extension.ts deactivate() aborts in-flight socket modal request synchronously, drains cleanly, and removes discovery file',
            `deact=${deactMs}ms code=${inflightRes.code}`
        );
        return results;
    }

    await extension.deactivate();
    const afterDeactivate = findLiveSocketForWorkspace(ws, { socketsDir });
    check(
        afterDeactivate === undefined,
        `extension.ts deactivate() disposes socket server and removes discovery file (isTrusted=${isTrusted})`
    );
    return results;
}

// ── Pure-Node WindowBridge Suite (symlink keying, target-scheme, status, modal cancel) ──

async function runWindowBridgeDirectChecks(tempRoot, report) {
    const { createWindowToolBackend } = require(path.join(OUT, 'agent', 'windowBridge.js'));
    const { startWorkspaceSocketServer, createSocketToolClient } = require(path.join(OUT, 'agent', 'socketBridge.js'));
    const { indexPathForWorkspace, derivedDataPathForScheme } = require(path.join(OUT, 'utils', 'destination.js'));
    const { startRun } = require(path.join(OUT, 'utils', 'runRecords.js'));

    const isoRuns = path.join(tempRoot, 'wb-runs');
    const isoIndex = path.join(tempRoot, 'wb-index');
    const isoDerived = path.join(tempRoot, 'wb-derived');
    const isoFormat = path.join(tempRoot, 'wb-format');
    const isoSockets = path.join(tempRoot, 'wb-sockets');

    // 1. Symlinked workspace: Index/, DerivedData/, Runs/, and headless fallback key on host.workspacePath (linkWs), not realWs
    const realWs = path.join(tempRoot, 'wb-real-ws');
    makeMacFixture(realWs, { includeTests: true });
    // Add explicit KitScheme.xcscheme beside VSXcodeCheckMain.xcscheme (which lists VSXcodeCheckMain + VSXcodeCheckTests)
    writeFile(
        path.join(realWs, 'VSXcodeCheck.xcodeproj', 'xcshareddata', 'xcschemes', 'VSXcodeCheckMain.xcscheme'),
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<Scheme LastUpgradeVersion="1600" version="1.7">',
            '  <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES">',
            '    <BuildActionEntries>',
            '      <BuildActionEntry buildForRunning="YES" buildForTesting="YES">',
            '        <BuildableReference BlueprintName="VSXcodeCheckMain" ReferencedContainer="container:VSXcodeCheck.xcodeproj"/>',
            '      </BuildActionEntry>',
            '      <BuildActionEntry buildForTesting="YES">',
            '        <BuildableReference BlueprintName="VSXcodeCheckTests" ReferencedContainer="container:VSXcodeCheck.xcodeproj"/>',
            '      </BuildActionEntry>',
            '    </BuildActionEntries>',
            '  </BuildAction>',
            '</Scheme>',
            ''
        ].join('\n')
    );
    writeFile(
        path.join(realWs, 'VSXcodeCheck.xcodeproj', 'xcshareddata', 'xcschemes', 'KitScheme.xcscheme'),
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<Scheme LastUpgradeVersion="1600" version="1.7">',
            '  <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES">',
            '    <BuildActionEntries>',
            '      <BuildActionEntry buildForRunning="YES">',
            '        <BuildableReference BlueprintName="VSXcodeCheckKit" ReferencedContainer="container:VSXcodeCheck.xcodeproj"/>',
            '      </BuildActionEntry>',
            '    </BuildActionEntries>',
            '  </BuildAction>',
            '</Scheme>',
            ''
        ].join('\n')
    );

    const linkWs = path.join(tempRoot, 'wb-link-ws');
    fs.symlinkSync(realWs, linkWs);

    // Seed a Runs/ record and a warm ModuleCache under linkWs's workspaceKey
    const runSession = startRun({
        kind: 'build',
        buildAction: 'build',
        workspacePath: linkWs,
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        devBundleId: false,
        runsBase: isoRuns
    });
    const seededRec = await runSession.finish({ status: 'passed', exitCode: 0 });
    const linkIndexPath = indexPathForWorkspace(linkWs, isoIndex);
    const linkDerivedPath = derivedDataPathForScheme(linkWs, 'VSXcodeCheckMain', isoDerived);
    writeFile(path.join(linkIndexPath, 'ModuleCache', 'abc', 'Dummy.pcm'), 'pcm');

    let activeCfg = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'My Mac',
        simulatorUdid: '',
        destinationType: 'mac',
        buildConfiguration: 'Debug'
    };
    const capturedBuildReqs = [];
    let modalResolve = null;
    let modalCalled = false;

    const backend = createWindowToolBackend({
        workspacePath: linkWs,
        isTrusted: () => true,
        getBuildConfig: () => activeCfg,
        getLanguageStatus: () => ({
            serving: false,
            targetCount: 3,
            swiftVersion: '6.4',
            moduleCachePath: path.join(linkIndexPath, 'ModuleCache'),
            productsRoot: path.join(linkIndexPath, 'DerivedData', 'Build', 'Products')
        }),
        runLspDiagnostics: async () => undefined,
        getFormatInfo: () => ({ enabled: true, binaryPath: null, configPath: null, profileMode: 'global' }),
        runBuild: async (req) => {
            capturedBuildReqs.push(req);
            return {
                ok: true,
                status: 'passed',
                action: req.forTesting ? 'build-for-testing' : 'build',
                scheme: req.config.schemeName,
                target: req.config.targetName,
                configuration: req.config.buildConfiguration || 'Debug',
                destination: { type: 'mac', name: 'My Mac' },
                durationMs: 1,
                exitCode: 0,
                errorCount: 0,
                warningCount: 0,
                errors: [],
                warnings: [],
                recordPath: seededRec.recordPath,
                logPath: seededRec.logPath
            };
        },
        listTests: async () => ({ ok: true, source: 'scan', targets: [], counts: { targets: 0, classes: 0, tests: 0 }, warnings: [] }),
        runTests: async () => ({ ok: false, code: 'INTERNAL_ERROR', error: 'unused' }),
        confirmSensitiveSetting: () => new Promise((resolve) => {
            modalCalled = true;
            modalResolve = resolve;
        }),
        applySelection: async (next) => { activeCfg = next; },
        onProjectMutated: () => {},
        storageOverrides: {
            runsBaseDir: isoRuns,
            indexBaseDir: isoIndex,
            derivedDataBaseDir: isoDerived,
            formatBaseDir: isoFormat
        }
    });

    const symStatus = await backend.callTool('status', {});
    report(
        symStatus.ok
            && symStatus.indexPath === linkIndexPath
            && symStatus.derivedDataPath === linkDerivedPath
            && symStatus.moduleCacheWarm === true
            && symStatus.latestRuns?.byKind.build?.id === seededRec.id
            && symStatus.languageServer?.moduleCachePath === path.join(symStatus.indexPath, 'ModuleCache'),
        'symlinked workspace status aligns indexPath, derivedDataPath, moduleCacheWarm, and latestRuns with host.workspacePath',
        `latest=${symStatus.latestRuns?.byKind.build?.id}`
    );

    // Headless fallback diagnostics sees linkWs's warm ModuleCache without touching realWs's Index key
    const realIndexPath = indexPathForWorkspace(realWs, isoIndex);
    const symFallbackDiag = await backend.callTool('diagnostics', { files: ['Kit/Kit.swift'], destination: 'mac' });
    report(
        symFallbackDiag.ok && symFallbackDiag.cacheState !== 'cold' && !fs.existsSync(realIndexPath),
        'symlinked workspace headless diagnostics fallback reads/writes linkWs Index/<key> instead of diverging on realWs key',
        `cacheState=${symFallbackDiag.ok ? symFallbackDiag.cacheState : symFallbackDiag.code}`
    );

    // 2. Window-mode build({ target }) selects the target's scheme rather than silently building baseConfig.schemeName
    const kitBuild = await backend.callTool('build', { target: 'VSXcodeCheckKit' });
    const testTargetBuild = await backend.callTool('build', { target: 'VSXcodeCheckTests', forTesting: true });
    const missingTargetBuild = await backend.callTool('build', { target: 'NoSuchTarget' });
    report(
        kitBuild.ok && capturedBuildReqs[0]?.config.schemeName === 'KitScheme' && capturedBuildReqs[0]?.config.targetName === 'VSXcodeCheckKit'
            && testTargetBuild.ok && capturedBuildReqs[1]?.config.schemeName === 'VSXcodeCheckMain' && capturedBuildReqs[1]?.config.targetName === 'VSXcodeCheckTests'
            && !missingTargetBuild.ok && missingTargetBuild.code === 'TARGET_NOT_FOUND',
        'window-mode build({ target }) resolves the target scheme (KitScheme), preserves active scheme when it contains target (VSXcodeCheckTests), and rejects unknown targets',
        `kitScheme=${capturedBuildReqs[0]?.config.schemeName} testScheme=${capturedBuildReqs[1]?.config.schemeName}`
    );

    // 3. Multi-project & unconfigured status parity
    const pbxSrc = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'explicit-app.txt'), 'utf8');
    writeFile(path.join(realWs, 'Second.xcodeproj', 'project.pbxproj'), pbxSrc);
    const secondaryStatus = await backend.callTool('status', { projectFile: 'Second.xcodeproj' });
    const missingProjStatus = await backend.callTool('status', { projectFile: 'Missing.xcodeproj' });
    const sameProjStatus = await backend.callTool('status', { projectFile: 'VSXcodeCheck.xcodeproj' });
    report(
        secondaryStatus.ok && secondaryStatus.projectFile === 'Second.xcodeproj' && secondaryStatus.format === 'pbxproj'
            && secondaryStatus.scheme === undefined && secondaryStatus.derivedDataPath === undefined
            && missingProjStatus.ok && missingProjStatus.projectFile === undefined && missingProjStatus.code === 'PROJECT_NOT_FOUND'
            && sameProjStatus.ok && sameProjStatus.projectFile === 'VSXcodeCheck.xcodeproj' && sameProjStatus.scheme === 'VSXcodeCheckMain',
        'handleStatus keeps projectFile, format, and active-config fields consistent across multi-project and missing projectFile queries',
        `sec=${secondaryStatus.projectFile}/${secondaryStatus.format} missing=${missingProjStatus.code}`
    );

    // 4. socketServer.dispose() during a pending confirmSensitiveSetting modal returns promptly with zero disk mutation
    const origXcprojText = fs.readFileSync(path.join(realWs, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), 'utf8');
    const modalSrv = await startWorkspaceSocketServer(linkWs, backend, { socketsDir: isoSockets });
    const modalClient = createSocketToolClient(modalSrv.socketPath);
    const sensitiveReq = modalClient.callTool('set_build_setting', {
        projectFile: 'VSXcodeCheck.xcodeproj',
        key: 'DEVELOPMENT_TEAM',
        value: 'ABCDE12345'
    });
    const modalDeadline = Date.now() + 2000;
    while (!modalCalled && Date.now() < modalDeadline) {
        await new Promise((r) => setTimeout(r, 15));
    }
    const tDispose0 = Date.now();
    await modalSrv.dispose();
    const disposeMs = Date.now() - tDispose0;
    const modalClientRes = await sensitiveReq;
    // Simulate the user clicking Allow AFTER dispose() already cancelled the RPC
    if (modalResolve) { modalResolve(true); }
    await new Promise((r) => setTimeout(r, 40));
    const afterXcprojText = fs.readFileSync(path.join(realWs, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), 'utf8');
    report(
        modalCalled && disposeMs < 1500
            && !modalClientRes.ok && modalClientRes.code === 'SOCKET_DISCONNECTED'
            && afterXcprojText === origXcprojText,
        'socketBridge.dispose() during pending confirmSensitiveSetting modal settles immediately without hanging and ignores late approval',
        `dispose=${disposeMs}ms code=${modalClientRes.code}`
    );
}

// ── Parent orchestrator ──────────────────────────────────────────────────────

function runChildSuite(suiteName, params, env) {
    const child = cp.spawnSync(
        process.execPath,
        [__filename, '--suite', suiteName, JSON.stringify(params)],
        {
            encoding: 'utf8',
            env: { ...process.env, ...env },
            timeout: 60_000
        }
    );
    if (child.status !== 0) {
        return [{ ok: false, label: `suite ${suiteName} exited cleanly`, detail: `status=${child.status} signal=${child.signal} err=${child.error?.message || ''} stderr=${(child.stderr || '').slice(0, 600)}` }];
    }
    const lines = (child.stdout || '').trim().split('\n');
    try {
        return JSON.parse(lines[lines.length - 1]);
    } catch {
        return [{ ok: false, label: `suite ${suiteName} JSON output`, detail: `stdout=${(child.stdout || '').slice(0, 300)} stderr=${(child.stderr || '').slice(0, 300)}` }];
    }
}

async function main() {
    if (process.argv[2] === '--suite') {
        const suiteName = process.argv[3];
        const params = JSON.parse(process.argv[4]);
        let res;
        if (suiteName === 'taskProvider') { res = await runTaskProviderSuite(params); }
        else if (suiteName === 'testController') { res = await runTestControllerSuite(params); }
        else if (suiteName === 'swiftFormat') { res = await runSwiftFormatSuite(params); }
        else if (suiteName === 'extension') { res = await runExtensionSuite(params); }
        else { throw new Error(`Unknown suite: ${suiteName}`); }
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(0);
    }

    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-window-bridge-')));
    let failures = 0;
    const report = (ok, label, detail) => {
        console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
        if (!ok) { failures += 1; }
    };

    try {
        const fakeHome = path.join(tempRoot, 'home');
        const socketsDir = path.join(tempRoot, 'sockets');
        const formatDir = path.join(tempRoot, 'format');
        fs.mkdirSync(fakeHome, { recursive: true });
        const env = {
            HOME: fakeHome,
            VSXCODE_SOCKETS_DIR: socketsDir,
            VSXCODE_FORMAT_DIR: formatDir
        };

        const wsTask = path.join(tempRoot, 'ws-task');
        makeMacFixture(wsTask);
        console.log('\n── XcodeBuildTaskProvider.runAgentBuild ──');
        for (const r of runChildSuite('taskProvider', { ws: wsTask }, env)) {
            report(r.ok, r.label, r.detail);
        }

        const wsTests = path.join(tempRoot, 'ws-tests');
        const wsNoTests = path.join(tempRoot, 'ws-no-tests');
        makeMacFixture(wsTests, { includeTests: true });
        makeMacFixture(wsNoTests, { includeTests: false });
        console.log('\n── XCTestController.listTests & runTestsForAgent ──');
        for (const r of runChildSuite('testController', { ws: wsTests, noTestsWs: wsNoTests }, env)) {
            report(r.ok, r.label, r.detail);
        }

        const wsFmt = path.join(tempRoot, 'ws-format');
        fs.mkdirSync(wsFmt, { recursive: true });
        console.log('\n── SwiftFormatProvider Materialization Hooks ──');
        for (const r of runChildSuite('swiftFormat', { ws: wsFmt, formatDir }, env)) {
            report(r.ok, r.label, r.detail);
        }

        const wsExtTrusted = path.join(tempRoot, 'ws-ext-trusted');
        const wsExtUntrusted = path.join(tempRoot, 'ws-ext-untrusted');
        const wsExtMidDeactivate = path.join(tempRoot, 'ws-ext-mid-deactivate');
        makeMacFixture(wsExtTrusted);
        makeMacFixture(wsExtUntrusted);
        makeMacFixture(wsExtMidDeactivate);
        console.log('\n── extension.ts Live Socket, Select, Trust Gate & Deactivate ──');
        for (const r of runChildSuite('extension', { ws: wsExtTrusted, socketsDir, formatDir, isTrusted: true, immediateDeactivate: false }, env)) {
            report(r.ok, r.label, r.detail);
        }
        for (const r of runChildSuite('extension', { ws: wsExtUntrusted, socketsDir, formatDir, isTrusted: false, immediateDeactivate: false }, env)) {
            report(r.ok, r.label, r.detail);
        }
        for (const r of runChildSuite('extension', { ws: wsExtMidDeactivate, socketsDir, formatDir, isTrusted: true, immediateDeactivate: true }, env)) {
            report(r.ok, r.label, r.detail);
        }

        // Also run extension suite against a symlinked workspace folder path
        const wsExtReal = path.join(tempRoot, 'ws-ext-real');
        const wsExtLink = path.join(tempRoot, 'ws-ext-link');
        makeMacFixture(wsExtReal);
        fs.symlinkSync(wsExtReal, wsExtLink);
        for (const r of runChildSuite('extension', { ws: wsExtLink, socketsDir, formatDir, isTrusted: true, immediateDeactivate: false }, env)) {
            report(r.ok, `[symlink] ${r.label}`, r.detail);
        }

        console.log('\n── WindowBridge Direct Checks (Symlink Keying, Target-Scheme, Multi-Project Status & Modal Cancel) ──');
        await runWindowBridgeDirectChecks(tempRoot, report);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    if (failures > 0) {
        console.error(`\n${failures} window bridge check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll window bridge checks passed.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
