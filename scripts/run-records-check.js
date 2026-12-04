#!/usr/bin/env node
/**
 * Run Records check: hybrid Swift 6.4 / xcresulttool build diagnostic parsing, bounded disk & memory logging,
 * concurrent atomic JSON writes, retention pruning, non-fatal error isolation, and live Xcode 27+ extraction.
 *
 * All store, pruning and live build scenarios run under an isolated temp directory — nothing is ever written
 * under the host's real ~/Library/Developer/VSCode/Runs.
 *
 * Usage: npm run test:run-records
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const Module = require('module');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const { runSteps } = require('./lib/extension-harness.js');

const {
    MAX_LAUNCH_TAIL_LINES,
    MAX_LINE_BYTES,
    MAX_LOG_BYTES,
    MAX_RETAINED_RUNS,
    RUN_RECORD_SCHEMA_VERSION,
    TRANSIENT_RESULT_PREFIX,
    createDapLaunchObserver,
    createTransientResultBundlePath,
    parseBuildDiagnostics,
    readBuildResultBundle,
    readLatestRunsIndex,
    readRunRecord,
    removeTransientResultBundle,
    runsBasePath,
    runsPathForWorkspace,
    startRun,
    stripAnsi,
    stripLaunchTimestamp,
} = require(path.join(OUT, 'utils', 'runRecords.js'));
const { currentXcodeToolchain } = require(path.join(OUT, 'utils', 'xcodeToolchain.js'));

const MIN_XCODE_MAJOR = 27;

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function makeBaseOptions(workspacePath, runsBase, extra = {}) {
    return {
        kind: 'build',
        buildAction: 'build',
        workspacePath,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        devBundleId: false,
        xcodeVersion: '27.2',
        runsBase,
        ...extra,
    };
}

// ── 1. Hybrid diagnostics parser ─────────────────────────────────────────────

function checkDiagnosticsParser() {
    console.log('hybrid build diagnostics parser');

    const rawLog = [
        '\x1b[31mSwiftEmitModule normal arm64 Emitting\\ module\\ for\\ MyApp\x1b[0m',
        '/private/var/folders/xx/My App/Main/UsesKit.swift:8:8: error: type \'UsesKit\' does not conform to protocol \'GreeterProto\'',
        ' 4 | protocol GreeterProto {',
        ' 5 |     func requiredMethod() -> Int',
        '   |          `- note: protocol requires function \'requiredMethod()\' with type \'() -> Int\'',
        ' 6 | }',
        ' 8 | struct UsesKit: GreeterProto {',
        '   |        |- error: type \'UsesKit\' does not conform to protocol \'GreeterProto\'',
        '   |        |         `- note: add stubs for conformance',
        '   |        `- note: second sibling note on same line',
        ' 9 | let sample = "/tmp/Fake.swift:1:1: error: not a real diagnostic"',
        '   |              `- note: note after string-literal snippet line',
        '',
        'MyKit.CrossProto.mustRun:2:6: note: protocol requires function \'mustRun()\' with type \'() -> Int\'',
        ' 1 | protocol CrossProto {',
        ' 2 | func mustRun() -> Int}',
        '   |      `- note: protocol requires function \'mustRun()\' with type \'() -> Int\'',
        'Failed frontend command:',
        'SwiftCompile normal arm64 Compiling\\ UsesKit.swift',
        '/private/var/folders/xx/My App/Main/UsesKit.swift:8:8: error: type \'UsesKit\' does not conform to protocol \'GreeterProto\'',
        ' 8 | struct UsesKit: GreeterProto {',
        '   |        |- error: type \'UsesKit\' does not conform to protocol \'GreeterProto\'',
        '   |        `- note: add stubs for conformance',
        '/private/var/folders/xx/My App/Main/UsesKit.swift:10:13: warning: initialization of immutable value \'unusedVar\' was never used [#NoUsage]',
        '/private/var/folders/xx/My App/Main/Bridge.m:4:10: fatal error: \'Missing.h\' file not found',
        '  <unknown>:0: error: unable to load standard library for target \'arm64-apple-macos14.0\'',
    ].join('\n');

    const xcresult = {
        status: 'failed',
        errorCount: 3,
        warningCount: 2,
        errors: [
            {
                className: 'DVTTextDocumentLocation',
                issueType: 'Swift Compiler Error',
                targetName: 'MyApp',
                message: 'Type \'UsesKit\' does not conform to protocol \'GreeterProto\'',
                sourceURL: 'file:///var/folders/xx/My%20App/Main/UsesKit.swift#EndingColumnNumber=7&EndingLineNumber=7&StartingColumnNumber=7&StartingLineNumber=7&Timestamp=1',
            },
            {
                className: 'Xcode3ProjectDocumentLocation',
                issueType: 'Error',
                message: 'Undefined symbol: _missing_c_sym',
                sourceURL: 'file:///var/folders/xx/My%20App/MyApp.xcodeproj#Timestamp=1&XcodeLocation=%7B%22Selection%22:%7B%22Targets%22:%5B%22MyApp%22%5D%7D%7D',
            },
            {
                className: 'DVTTextDocumentLocation',
                issueType: 'Swift Compiler Error',
                message: 'NSNotFound line guard check',
                sourceURL: 'file:///var/folders/xx/My%20App/Main/Other.swift#StartingLineNumber=9223372036854775807&StartingColumnNumber=9223372036854775807',
            },
            {
                className: 'DVTTextDocumentLocation',
                issueType: 'Swift Compiler Error',
                message: 'Empty line/column fragment guard check',
                sourceURL: 'file:///var/folders/xx/My%20App/Main/Other.swift#StartingLineNumber=&StartingColumnNumber=5',
            },
        ],
        warnings: [
            {
                className: 'DVTTextDocumentLocation',
                issueType: 'NoUsage',
                targetName: 'MyApp',
                message: 'Initialization of immutable value \'unusedVar\' was never used',
                sourceURL: 'file:///var/folders/xx/My%20App/Main/UsesKit.swift#StartingColumnNumber=12&StartingLineNumber=9',
            },
            {
                issueType: 'Warning',
                message: 'Run script build phase will be run during every build',
            },
        ],
    };

    const parsed = parseBuildDiagnostics(rawLog, xcresult);
    const conformance = parsed.errors.find((e) => e.message.includes('GreeterProto'));
    report(
        parsed.errors.filter((e) => e.message.toLowerCase().includes('greeterproto')).length === 1
            && conformance !== undefined
            && conformance.line === 8 && conformance.column === 8
            && conformance.targetName === 'MyApp' && conformance.issueType === 'Swift Compiler Error',
        'deduplicates SwiftEmitModule + SwiftCompile + capitalized xcresulttool error across /private/var and %20 URL, preserving 1-based line/col and merging target/issueType',
        conformance ? `${conformance.file}:${conformance.line}:${conformance.column} [${conformance.targetName}/${conformance.issueType}]` : 'missing'
    );
    const noteMsgs = (conformance?.notes || []).map((n) => `${n.line ?? '-'}:${n.message}`);
    report(
        conformance !== undefined
            && (conformance.notes || []).length === 5
            && !parsed.errors.some((e) => e.message.includes('not a real diagnostic'))
            && noteMsgs.some((m) => m === "5:protocol requires function 'requiredMethod()' with type '() -> Int'")
            && noteMsgs.some((m) => m === '8:add stubs for conformance')
            && noteMsgs.some((m) => m === '8:second sibling note on same line')
            && noteMsgs.some((m) => m === '9:note after string-literal snippet line')
            && noteMsgs.some((m) => m === "2:protocol requires function 'mustRun()' with type '() -> Int'"),
        'attaches same-file notes (past |- error:, sibling branches, and diagnostic-like snippet strings) and deduplicates cross-file repeats',
        noteMsgs.join(' | ')
    );

    const fatalErr = parsed.errors.find((e) => e.message.includes('Missing.h'));
    report(fatalErr !== undefined && fatalErr.line === 4 && fatalErr.column === 10 && fatalErr.severity === 'error',
        'parses Clang/ObjC fatal error: as error with 1-based line/column');

    const unknownErr = parsed.errors.find((e) => e.message.includes('unable to load standard library'));
    report(unknownErr !== undefined && unknownErr.file === undefined && unknownErr.line === undefined && unknownErr.column === undefined,
        'parses indented column-less <unknown>:0: error: while omitting file and 0 line');

    const linkerErr = parsed.errors.find((e) => e.message.includes('_missing_c_sym'));
    report(linkerErr !== undefined && linkerErr.targetName === 'MyApp' && linkerErr.file === undefined && linkerErr.line === undefined,
        'extracts targetName from URL-encoded Xcode3ProjectDocumentLocation without setting .xcodeproj as source file');

    const nsNotFoundErr = parsed.errors.find((e) => e.message.includes('NSNotFound'));
    report(nsNotFoundErr !== undefined && nsNotFoundErr.line === undefined && nsNotFoundErr.column === undefined,
        'ignores NSNotFound (2^63-1) line/column values in DVTTextDocumentLocation');

    const emptyFragErr = parsed.errors.find((e) => e.message.includes('Empty line/column fragment'));
    report(emptyFragErr !== undefined && emptyFragErr.line === undefined && emptyFragErr.column === undefined,
        'ignores empty StartingLineNumber= and omits orphan column when line is absent');

    const unusedWarn = parsed.warnings.find((w) => w.message.toLowerCase().includes('unusedvar'));
    report(
        parsed.warnings.filter((w) => w.message.toLowerCase().includes('unusedvar')).length === 1
            && unusedWarn !== undefined && unusedWarn.issueType === 'NoUsage' && unusedWarn.targetName === 'MyApp' && unusedWarn.line === 10,
        'deduplicates [#NoUsage] swiftc warning against capitalized xcresulttool warning and merges issueType',
        `${parsed.warnings.length} total warning(s)`
    );
    report(parsed.warnings.some((w) => w.message.includes('Run script build phase') && w.file === undefined),
        'keeps file-less build-system warnings from xcresulttool');

    const exit74 = parseBuildDiagnostics(
        'xcodebuild: error: Could not resolve package dependencies:\n  <unknown>:0: error: offline\n',
        { errors: [{ issueType: 'Uncategorized', message: 'xcodebuild encountered an error (74)' }] }
    );
    report(
        exit74.errors.some((e) => e.message.includes('Could not resolve package dependencies'))
            && !exit74.errors.some((e) => e.message.includes('xcodebuild encountered an error (74)')),
        'drops generic xcresulttool error (74) when rawLog has specific xcodebuild/compiler errors',
        exit74.errors.map((e) => e.message).join(' | ')
    );
    const genericOnly = parseBuildDiagnostics('', { errors: [{ issueType: 'Uncategorized', message: 'xcodebuild encountered an error (74)' }] });
    report(genericOnly.errors.length === 1 && genericOnly.errors[0].message === 'xcodebuild encountered an error (74)',
        'keeps generic xcresulttool error when rawLog contains no specific errors');

    const xctestAssertions = parseBuildDiagnostics([
        '/tmp/MyTests/FooTests.swift:12: error: -[MyTests.FooTests testAdd] : XCTAssertEqual failed: ("1") is not equal to ("2")',
        '/tmp/MyTests/FooTests.swift:20: error: -[MyTests.FooTests testSub] : failed',
    ].join('\n'));
    report(xctestAssertions.errors.length === 0 && xctestAssertions.warnings.length === 0,
        'ignores XCTest assertion lines so test failures never pollute compiler buildErrors',
        `${xctestAssertions.errors.length} error(s)`);

    const testLinkerCancel = parseBuildDiagnostics('', {
        errors: [
            { issueType: 'Uncategorized', message: 'Testing cancelled because the build failed.' },
            {
                className: 'Xcode3ProjectDocumentLocation',
                issueType: 'Error',
                message: 'Undefined symbol: _missing_test_sym',
                sourceURL: 'file:///tmp/App.xcodeproj#XcodeLocation=%7B%22Selection%22:%7B%22Targets%22:%5B%22AppTests%22%5D%7D%7D',
            },
        ],
    });
    report(
        testLinkerCancel.errors.length === 1
            && testLinkerCancel.errors[0].message.includes('_missing_test_sym')
            && testLinkerCancel.errors[0].targetName === 'AppTests',
        'drops generic "Testing cancelled because the build failed." when xcresult has a specific linker error',
        testLinkerCancel.errors.map((e) => e.message).join(' | ')
    );
}

// ── 2. Locale-independent timestamp stripping ────────────────────────────────

function checkTimestamps() {
    console.log('launch timestamp and ANSI stripping');
    report(stripLaunchTimestamp('[2:26:21 PM] Hello') === 'Hello', 'strips en_US 12-hour AM/PM timestamp');
    report(stripLaunchTimestamp('[10:23:21 ] Bonjour') === 'Bonjour', 'strips 24-hour / non-AM/PM locale timestamp');
    report(stripLaunchTimestamp('[09:05:01 a.m.] Ready') === 'Ready', 'strips dotted locale period marker');
    report(stripLaunchTimestamp('[network] connected') === '[network] connected', 'preserves non-timestamp bracketed prefixes');
    report(
        stripAnsi('\x1b]8;;https://example.com\x1b\\Click\x1b]8;;\x1b\\') === 'Click',
        'strips ST-terminated OSC 8 hyperlinks without erasing text between sequences'
    );
}

// ── 3. Log bounds (10 MB disk + memory cap, advancing launch tailLines, 4 KB line cap) ──

async function checkLogBounds(tmpRoot) {
    console.log('10 MB log cap and launch tailLines bounds');
    const runsBase = path.join(tmpRoot, 'runs-bounds');
    const ws = path.join(tmpRoot, 'ws-bounds');

    const buildRun = startRun(makeBaseOptions(ws, runsBase));
    const oneMb = 'a'.repeat(1024 * 1024 - 1) + '\n';
    for (let i = 0; i < 12; i++) {
        buildRun.appendLog(oneMb);
    }
    buildRun.appendLog('/tmp/Late.swift:1:1: error: past 10MB cap\n');
    const buildRec = await buildRun.finish({ status: 'passed', exitCode: 0 });
    const buildStat = fs.statSync(buildRec.logPath);
    report(
        buildRec.truncated === true
            && buildStat.size <= MAX_LOG_BYTES + 128
            && buildRec.build.errorCount === 0,
        'build log caps both disk and in-memory diagnostic buffer at 10 MB with truncation footer',
        `size=${buildStat.size}, truncated=${buildRec.truncated}`
    );

    const launchRun = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.app', debounceMs: 25 }));
    for (let i = 0; i < 11; i++) {
        launchRun.appendLog(oneMb);
    }
    for (let i = 1; i <= 60; i++) {
        launchRun.appendLog(`[10:23:21 ] post-cap line ${i}\n`);
    }
    launchRun.appendLog('—'.repeat(3500));
    const launchRec = await launchRun.finish({ status: 'passed', exitCode: 0 });
    const launchStat = fs.statSync(launchRec.logPath);
    const lastLine = launchRec.launch.tailLines[launchRec.launch.tailLines.length - 1];
    report(
        launchRec.truncated === true
            && launchStat.size <= MAX_LOG_BYTES + 128
            && launchRec.launch.tailLines.length === MAX_LAUNCH_TAIL_LINES
            && launchRec.launch.tailLines[launchRec.launch.tailLines.length - 2] === 'post-cap line 60'
            && Buffer.byteLength(lastLine, 'utf8') <= MAX_LINE_BYTES
            && !lastLine.includes('\uFFFD'),
        'launch tailLines keeps advancing past 10 MB disk cap and clips newline-less UTF-8 line at 4 KB without replacement chars',
        `disk=${launchStat.size}, tailLen=${launchRec.launch.tailLines.length}, lastBytes=${Buffer.byteLength(lastLine, 'utf8')}`
    );

    const splitCrLfRun = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.crlf' }));
    splitCrLfRun.appendLog('alpha\r');
    splitCrLfRun.appendLog('\nbeta\r');
    splitCrLfRun.appendLog('\n');
    const splitCrLfRec = await splitCrLfRun.finish({ status: 'passed', exitCode: 0 });
    report(
        splitCrLfRec.launch.logLineCount === 2
            && splitCrLfRec.launch.tailLines.length === 2
            && splitCrLfRec.launch.tailLines[0] === 'alpha'
            && splitCrLfRec.launch.tailLines[1] === 'beta',
        'launch recordLaunchLines coalesces CRLF split across chunk boundaries without blank lines',
        JSON.stringify(splitCrLfRec.launch.tailLines)
    );
}

// ── 4. Concurrency, mid-run flush race, lastFailure transitions & idempotent finish ──

async function checkConcurrencyAndLifecycle(tmpRoot) {
    console.log('concurrency, mid-run flush race and lastFailure transitions');
    const runsBase = path.join(tmpRoot, 'runs-concurrency');
    const ws = path.join(tmpRoot, 'ws-concurrency');

    // Race test: hold an in-flight debounced mid-run flush write open while finish() runs on the SAME session.
    const racing = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.race', debounceMs: 15 }));
    await racing.flush();

    let midRunStartedResolve;
    const midRunStarted = new Promise((resolve) => { midRunStartedResolve = resolve; });
    let releaseMidRun;
    const midRunGate = new Promise((resolve) => { releaseMidRun = resolve; });

    const origWriteFile = fsp.writeFile;
    let intercepted = false;
    fsp.writeFile = async function (target, data, ...rest) {
        if (!intercepted && typeof target === 'string' && target.startsWith(`${racing.recordPath}.tmp.`) && typeof data === 'string' && data.includes('"status": "running"')) {
            intercepted = true;
            midRunStartedResolve();
            await midRunGate;
        }
        return origWriteFile.call(this, target, data, ...rest);
    };

    let racedRecord;
    let keepAlive;
    try {
        // Keep the Node event loop ref'd while waiting for the unref'd debounce timer in the test.
        keepAlive = setTimeout(() => { throw new Error('timed out waiting for mid-run flush'); }, 5000);
        racing.appendLog('[2:26:21 PM] mid-run line\n');
        racing.updateMetadata({ pid: 4242 });
        await midRunStarted;
        clearTimeout(keepAlive);
        keepAlive = undefined;
        const finishP1 = racing.finish({ status: 'passed', exitCode: 0 });
        const finishP2 = racing.finish({ status: 'failed', exitCode: 1 });
        racing.appendLog('[2:26:22 PM] late line\n');
        racing.updateMetadata({ pid: 9999 });
        report(finishP1 === finishP2, 'repeat finish() calls return the same promise (idempotent)');
        releaseMidRun();
        racedRecord = await finishP1;
    } finally {
        if (keepAlive) { clearTimeout(keepAlive); }
        fsp.writeFile = origWriteFile;
    }

    const diskRec = await readRunRecord(racing.recordPath);
    const diskIdx = await readLatestRunsIndex(ws, runsBase);
    report(
        intercepted === true
            && racedRecord.status === 'passed'
            && diskRec?.status === 'passed'
            && diskRec?.launch?.pid === 4242
            && !diskRec?.launch?.tailLines.includes('late line')
            && diskIdx?.latest.id === racing.id && diskIdx?.latest.status === 'passed'
            && diskIdx?.byKind.launch?.status === 'passed',
        'finish() drains in-flight debounced mid-run flush and never downgrades terminal status back to running',
        `disk=${diskRec?.status}, latest=${diskIdx?.latest.status}, pid=${diskRec?.launch?.pid}`
    );

    const failBuild = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
    failBuild.appendLog('/tmp/A.swift:1:1: error: broken\n');
    const launchRun = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    const cancelTest = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    const passBuild = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));

    await Promise.all([
        failBuild.finish({ status: 'failed', exitCode: 65 }),
        launchRun.finish({ status: 'passed', exitCode: 0 }),
        cancelTest.finish({ status: 'cancelled', exitCode: 15 }),
        passBuild.finish({ status: 'passed', exitCode: 0 }),
    ]);

    const idx = await readLatestRunsIndex(ws, runsBase);
    report(
        idx !== undefined
            && idx.schemaVersion === RUN_RECORD_SCHEMA_VERSION
            && idx.latest.id === passBuild.id && idx.latest.status === 'passed'
            && idx.byKind.build?.id === passBuild.id && idx.byKind.build?.status === 'passed'
            && idx.byKind.launch?.id === launchRun.id && idx.byKind.launch?.status === 'passed'
            && idx.byKind.test?.id === cancelTest.id && idx.byKind.test?.status === 'cancelled'
            && idx.lastFailure?.id === failBuild.id && idx.lastFailure?.status === 'failed',
        'concurrent overlapping finishes preserve all byKind slots, monotonic latest, and keep lastFailure across running/cancelled/passed runs',
        `latest=${idx?.latest.id}, lastFailure=${idx?.lastFailure?.id}`
    );

    const failedBuildTest = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    failedBuildTest.appendLog('/tmp/Tests.swift:3:5: error: cannot find \'Foo\' in scope\n');
    const testRec = await failedBuildTest.finish({
        status: 'failed',
        exitCode: 65,
        passed: 0,
        failed: 0,
        skipped: 0,
        failures: [],
        tests: [],
        includeBuildDiagnostics: true,
    });
    report(
        testRec.kind === 'test' && (testRec.test.buildErrors?.length ?? 0) === 1 && testRec.test.buildErrors[0].line === 3,
        'TestRunRecord supports optional buildErrors when test compilation fails'
    );
}

// ── 5. Retention pruning (active running launch, live sibling pid, dead pid, lastFailure) ──

async function checkRetentionPruning(tmpRoot) {
    console.log('retention pruning and crashed-process cleanup');
    const runsBase = path.join(tmpRoot, 'runs-prune');
    const ws = path.join(tmpRoot, 'ws-prune');
    const runsDir = runsPathForWorkspace(ws, runsBase);

    const activeLaunch = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    await activeLaunch.flush();

    // Short-lived child yields a guaranteed-dead pid; process.pid stands in for a live sibling window.
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    const crashedId = '20200101-000000-001-0001-launch';
    const siblingId = '20200101-000000-002-0002-launch';
    for (const [id, pid] of [[crashedId, deadPid], [siblingId, process.pid]]) {
        const recPath = path.join(runsDir, `${id}.json`);
        const logPath = path.join(runsDir, `${id}.log`);
        fs.writeFileSync(recPath, JSON.stringify({
            schemaVersion: 1, id, kind: 'launch', status: 'running', writerPid: pid,
            startedAt: '2020-01-01T00:00:00.000Z', workspacePath: ws, projectFile: 'MyApp.xcodeproj',
            schemeName: 'MyApp', targetName: 'MyApp', configuration: 'Debug',
            destination: { type: 'mac', name: 'My Mac' }, devBundleId: false,
            logPath, recordPath: recPath, truncated: false,
            launch: { logLineCount: 0, tailLines: [] },
        }));
        fs.writeFileSync(logPath, 'old log\n');
    }

    const earlyFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
    earlyFail.appendLog('/tmp/Fail.swift:1:1: error: fail\n');
    await earlyFail.finish({ status: 'failed', exitCode: 65 });

    const createdIds = [];
    for (let i = 0; i < MAX_RETAINED_RUNS + 4; i++) {
        const r = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
        r.appendLog(`build ${i}\n`);
        await r.finish({ status: 'passed', exitCode: 0 });
        createdIds.push(r.id);
    }

    const remaining = fs.readdirSync(runsDir).filter((n) => n.endsWith('.json') && n !== 'latest.json' && n !== 'workspace.json');
    report(
        fs.existsSync(activeLaunch.recordPath) && fs.existsSync(activeLaunch.logPath),
        'retention pruning never deletes an active in-memory running launch'
    );
    report(
        fs.existsSync(path.join(runsDir, `${siblingId}.json`)),
        'retention pruning preserves a live sibling-process running record'
    );
    report(
        !fs.existsSync(path.join(runsDir, `${crashedId}.json`)) && !fs.existsSync(path.join(runsDir, `${crashedId}.log`)),
        'retention pruning cleans up an orphaned running record whose writerPid is dead',
        `deadPid=${deadPid}`
    );
    report(
        fs.existsSync(earlyFail.recordPath) && fs.existsSync(earlyFail.logPath),
        'retention pruning preserves the run referenced by latest.json lastFailure'
    );
    report(
        !fs.existsSync(path.join(runsDir, `${createdIds[0]}.json`)) && fs.existsSync(path.join(runsDir, `${createdIds[createdIds.length - 1]}.json`))
            && remaining.length <= MAX_RETAINED_RUNS + 3,
        'retention pruning drops older completed runs while keeping the newest ones intact',
        `${remaining.length} json files retained (including protected active/sibling/lastFailure)`
    );

    await activeLaunch.finish({ status: 'passed', exitCode: 0 });
}

// ── 6. Non-fatal error isolation & transient .xcresult path boundary ─────────

async function checkNonFatalAndTransientBounds(tmpRoot) {
    console.log('non-fatal fallbacks and transient .xcresult boundary guard');

    const logs = [];
    const missing = await readBuildResultBundle(path.join(tmpRoot, 'does-not-exist.xcresult'), (m) => logs.push(m));
    report(missing === undefined, 'missing .xcresult returns undefined without throwing');

    const badBundle = path.join(tmpRoot, 'corrupt.xcresult');
    fs.mkdirSync(badBundle, { recursive: true });
    const corrupt = await readBuildResultBundle(badBundle, (m) => logs.push(m));
    report(corrupt === undefined && logs.some((m) => m.includes('falling back to log parser')),
        'corrupt .xcresult fails non-fatally and logs fallback');

    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'block');
    const unwritableLogs = [];
    const blocked = startRun(makeBaseOptions(path.join(tmpRoot, 'ws-blocked'), blockerFile, {
        kind: 'build',
        log: (m) => unwritableLogs.push(m),
    }));
    blocked.appendLog('/tmp/X.swift:2:1: error: still parsed in memory\n');
    blocked.updateMetadata({ bundleId: 'com.example.x' });
    const blockedRec = await blocked.finish({ status: 'failed', exitCode: 65 });
    report(
        blockedRec.status === 'failed' && blockedRec.build.errorCount === 1 && unwritableLogs.length > 0,
        'unwritable Runs/ storage never throws and still returns parsed record in memory',
        `${unwritableLogs.length} logged warning(s)`
    );

    const transient = createTransientResultBundlePath();
    const transientDir = path.dirname(transient);
    fs.mkdirSync(transient, { recursive: true });
    fs.writeFileSync(path.join(transient, 'Info.plist'), 'dummy');
    const removedOk = await removeTransientResultBundle(transient);
    report(removedOk === true && !fs.existsSync(transientDir),
        'removeTransientResultBundle removes both the .xcresult and its vsxcode-build-result-* parent directory');

    const outsideDir = path.join(tmpRoot, 'vsxcode-build-result-outside');
    const outsideBundle = path.join(outsideDir, 'build.xcresult');
    fs.mkdirSync(outsideBundle, { recursive: true });
    const refusedOutside = await removeTransientResultBundle(outsideBundle);
    report(refusedOutside === false && fs.existsSync(outsideBundle),
        'refuses to delete a .xcresult nested below a subdirectory of tmpdir');

    const nonXcresult = path.join(fs.realpathSync.native(os.tmpdir()), 'vsxcode-build-result-check-notbundle', 'nope.txt');
    fs.mkdirSync(path.dirname(nonXcresult), { recursive: true });
    fs.writeFileSync(nonXcresult, 'keep');
    const refusedExt = await removeTransientResultBundle(nonXcresult);
    report(refusedExt === false && fs.existsSync(nonXcresult),
        'refuses paths not ending in .xcresult');
    fs.rmSync(path.dirname(nonXcresult), { recursive: true, force: true });

    const realTarget = path.join(tmpRoot, 'real-precious');
    fs.mkdirSync(path.join(realTarget, 'build.xcresult'), { recursive: true });
    const symlinkParent = path.join(fs.realpathSync.native(os.tmpdir()), `vsxcode-build-result-symlink-${process.pid}`);
    fs.symlinkSync(realTarget, symlinkParent);
    try {
        const refusedSymlink = await removeTransientResultBundle(path.join(symlinkParent, 'build.xcresult'));
        report(refusedSymlink === false && fs.existsSync(path.join(realTarget, 'build.xcresult')),
            'refuses to delete a symlinked vsxcode-build-result-* parent directory');
    } finally {
        fs.rmSync(symlinkParent, { force: true });
    }

    // Cancelled build skips xcresulttool (no fallback warning on corrupt partial bundle) while still removing the temp dir.
    const cancelBundle = createTransientResultBundlePath();
    const cancelBundleDir = path.dirname(cancelBundle);
    fs.mkdirSync(cancelBundle, { recursive: true });
    const cancelLogs = [];
    const cancelRun = startRun(makeBaseOptions(path.join(tmpRoot, 'ws-cancel-build'), path.join(tmpRoot, 'runs-cancel-build'), {
        kind: 'build',
        log: (m) => cancelLogs.push(m),
    }));
    const cancelRec = await cancelRun.finish({ status: 'cancelled', exitCode: 0, resultBundlePath: cancelBundle });
    report(
        cancelRec.status === 'cancelled'
            && !fs.existsSync(cancelBundleDir)
            && !cancelLogs.some((m) => m.includes('xcresulttool')),
        'cancelled build skips xcresulttool on partial bundle while still deleting transient temp dir',
        `logs=${cancelLogs.length}`
    );
}

// ── 7. XcodeBuildTaskProvider integration (isolated HOME + stand-in tools) ───

async function runTaskProviderChild(spec) {
    class EventEmitter {
        constructor() {
            this.listeners = [];
            this.event = (listener) => { this.listeners.push(listener); return { dispose() {} }; };
        }
        fire(value) { for (const listener of [...this.listeners]) { listener(value); } }
    }
    class Task {
        constructor(definition, scope, name, source, execution, problemMatchers) {
            this.definition = definition;
            this.scope = scope;
            this.name = name;
            this.source = source;
            this.execution = execution;
            this.problemMatchers = problemMatchers;
        }
    }
    class CustomExecution {
        constructor(callback) { this.callback = callback; }
    }
    const folder = { uri: { fsPath: spec.workspace }, name: path.basename(spec.workspace), index: 0 };
    const vscodeStub = {
        EventEmitter,
        Task,
        CustomExecution,
        TaskGroup: { Build: 'build', Test: 'test' },
        TaskRevealKind: { Always: 1 },
        TaskPanelKind: { Dedicated: 1, Shared: 2 },
        workspace: { workspaceFolders: [folder] },
    };
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        return request === 'vscode' ? 'vscode' : origResolve.call(this, request, ...rest);
    };
    require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeStub };

    const { XcodeBuildTaskProvider } = require(path.join(OUT, 'providers', 'taskProvider.js'));
    const { readLatestRunsIndex: readLatest, readRunRecord: readRec } = require(path.join(OUT, 'utils', 'runRecords.js'));

    const stateMap = new Map();
    const workspaceState = { get: (k) => stateMap.get(k) };
    const provider = new XcodeBuildTaskProvider(workspaceState);

    const runTask = async (task, hook) => {
        const terminal = await task.execution.callback();
        return await new Promise((resolve) => {
            let output = '';
            terminal.onDidWrite((chunk) => { output += chunk; });
            terminal.onDidClose((code) => resolve({ code, output }));
            terminal.open();
            if (hook) { hook(terminal); }
        });
    };

    const baseConfig = {
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        productName: 'MyApp',
        simulatorDevice: 'iPhone 17',
        simulatorUdid: 'SIM-UDID-1',
        destinationType: 'simulator',
        devBundleId: false,
    };

    const results = {};

    // 7a. Passing Build
    stateMap.set('buildTaskConfig', baseConfig);
    process.env.MOCK_XB_MODE = 'pass-build';
    const buildTask = provider.provideTasks().find((t) => t.name === 'Build');
    const buildDone = await runTask(buildTask);
    const afterBuild = await readLatest(spec.workspace);
    results.passBuild = { code: buildDone.code, latest: afterBuild?.latest, record: afterBuild?.latest ? await readRec(afterBuild.latest.recordPath) : null };

    // 7b. Failing Build for Testing
    stateMap.set('buildTaskConfig', { ...baseConfig, targetName: 'My App Tests' });
    process.env.MOCK_XB_MODE = 'fail-bft';
    const bftTask = provider.createBuildForTestingTask();
    const bftDone = await runTask(bftTask);
    const afterBft = await readLatest(spec.workspace);
    results.failBft = { code: bftDone.code, latest: afterBft?.latest, record: afterBft?.latest ? await readRec(afterBft.latest.recordPath) : null };

    // 7c. Passing Build and Install (simulator)
    stateMap.set('buildTaskConfig', baseConfig);
    process.env.MOCK_XB_MODE = 'pass-build';
    process.env.MOCK_XCRUN_EXIT = '0';
    const biTask = provider.provideTasks().find((t) => t.name === 'Build and Install');
    const biDone = await runTask(biTask);
    const afterBi = await readLatest(spec.workspace);
    results.buildInstall = { code: biDone.code, latest: afterBi?.latest, record: afterBi?.latest ? await readRec(afterBi.latest.recordPath) : null };

    // 7d. Cancelled Build
    process.env.MOCK_XB_MODE = 'sleep-build';
    const cancelTask = provider.provideTasks().find((t) => t.name === 'Build');
    const cancelDone = await runTask(cancelTask, (terminal) => setTimeout(() => terminal.close(), 120));
    const afterCancel = await readLatest(spec.workspace);
    results.cancelBuild = { code: cancelDone.code, latest: afterCancel?.latest, record: afterCancel?.latest ? await readRec(afterCancel.latest.recordPath) : null };

    // 7e. Test task with space-bearing target name ('My App Tests'): both console XCTest + resultStream must unify without double-counting
    stateMap.set('buildTaskConfig', { ...baseConfig, targetName: 'My App Tests' });
    process.env.MOCK_XB_MODE = 'pass-test-stream';
    const testTask = provider.provideTasks().find((t) => t.name === 'Test');
    const testDone = await runTask(testTask);
    const afterTest = await readLatest(spec.workspace);
    results.testStream = { code: testDone.code, latest: afterTest?.latest, record: afterTest?.latest ? await readRec(afterTest.latest.recordPath) : null };

    // 7f. Simulator Run and Debug + updateActiveLaunch({ pid }) + markActiveLaunchStopping() -> exit 0 to VS Code, 'cancelled' in record
    stateMap.set('buildTaskConfig', baseConfig);
    process.env.MOCK_XCRUN_MODE = 'launch-stop-nonzero';
    const simLaunchTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const simLaunchDone = await runTask(simLaunchTask, () => {
        setTimeout(() => {
            provider.updateActiveLaunch({ pid: 5555 });
            provider.markActiveLaunchStopping();
        }, 120);
    });
    const afterSimStop = await readLatest(spec.workspace);
    results.simStop = { code: simLaunchDone.code, latest: afterSimStop?.latest, record: afterSimStop?.latest ? await readRec(afterSimStop.latest.recordPath) : null };

    // 7g. Simulator Run and Debug with markActiveLaunchFailed() + killProcess() -> status 'failed', non-zero exitCode (never 0)
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const simFailTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const simFailDone = await runTask(simFailTask, () => {
        setTimeout(() => {
            provider.markActiveLaunchFailed();
            provider.killConsoleProcess();
        }, 120);
    });
    const afterSimFail = await readLatest(spec.workspace);
    results.simForcedFail = { code: simFailDone.code, latest: afterSimFail?.latest, record: afterSimFail?.latest ? await readRec(afterSimFail.latest.recordPath) : null };

    // 7h. Device console launch failure via set -eo pipefail -> exit 42 propagated -> status 'failed'
    const devConfig = { ...baseConfig, destinationType: 'device', isPhysicalDevice: true, deviceIdentifier: 'DEV-ID-1', simulatorDevice: 'Test iPhone' };
    process.env.MOCK_XCRUN_MODE = 'launch-fail-42';
    const devTask = provider.createPhysicalDebugTask(devConfig, folder, { bundleId: 'com.example.dev' });
    const devDone = await runTask(devTask);
    const afterDevFail = await readLatest(spec.workspace);
    results.devPipefail = { code: devDone.code, latest: afterDevFail?.latest, record: afterDevFail?.latest ? await readRec(afterDevFail.latest.recordPath) : null };

    // 7i. Deactivation mid-build (`cancelActiveRuns()`) kills actively writing detached child first, then deletes transient bundle cleanly
    stateMap.set('buildTaskConfig', baseConfig);
    process.env.MOCK_XB_MODE = 'sleep-build';
    const midBuildTask = provider.provideTasks().find((t) => t.name === 'Build');
    const midBuildTerm = await midBuildTask.execution.callback();
    midBuildTerm.open();
    await new Promise((r) => setTimeout(r, 120));
    await provider.cancelActiveRuns();
    const afterDeactivate = await readLatest(spec.workspace);
    results.deactivateBuild = {
        latest: afterDeactivate?.latest,
        record: afterDeactivate?.latest ? await readRec(afterDeactivate.latest.recordPath) : null,
    };

    // 7j. Externally killed (SIGKILL) Build records 'failed' (not 'cancelled') with non-zero exitCode
    process.env.MOCK_XB_MODE = 'self-sigkill';
    const oomTask = provider.provideTasks().find((t) => t.name === 'Build');
    const oomDone = await runTask(oomTask);
    const afterOom = await readLatest(spec.workspace);
    results.externalSigkill = {
        code: oomDone.code,
        latest: afterOom?.latest,
        record: afterOom?.latest ? await readRec(afterOom.latest.recordPath) : null,
    };

    // Verify no transient vsxcode-build-result-* dirs were leaked in tmpdir by this child
    const leftover = fs.readdirSync(fs.realpathSync.native(os.tmpdir())).filter((n) => n.startsWith(TRANSIENT_RESULT_PREFIX));
    results.leftover = leftover;

    process.stdout.write(`${JSON.stringify(results)}\n`);
}

function checkTaskProviderIntegration(tmpRoot) {
    console.log('XcodeBuildTaskProvider integration (isolated HOME + stand-in tools)');
    const fakeHome = path.join(tmpRoot, 'tp-home');
    const workspace = path.join(tmpRoot, 'tp-workspace');
    const fakeBin = path.join(tmpRoot, 'tp-bin');
    const fakeTmp = path.join(tmpRoot, 'tp-tmp');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeTmp, { recursive: true });

    // Stand-in xcode-select, xcodebuild, xcrun, plutil
    fs.writeFileSync(path.join(fakeBin, 'xcode-select'), '#!/bin/sh\necho "/Fake/Xcode.app/Contents/Developer"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, 'plutil'), '#!/bin/sh\necho "com.example.mock"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, 'xcodebuild'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '-version') {
    console.log('Xcode 27.2\\nBuild version 27B52');
    process.exit(0);
}
const mode = process.env.MOCK_XB_MODE || 'pass-build';
const streamIdx = args.indexOf('-resultStreamPath');
const streamPath = streamIdx >= 0 ? args[streamIdx + 1] : null;
const bundleIdx = args.indexOf('-resultBundlePath');
const bundlePath = bundleIdx >= 0 ? args[bundleIdx + 1] : null;
if (bundlePath) { fs.mkdirSync(bundlePath, { recursive: true }); }
if (mode === 'pass-build') {
    console.log('** BUILD SUCCEEDED **');
    process.exit(0);
}
if (mode === 'fail-bft') {
    console.error('/tmp/Broken.swift:12:5: error: cannot find \\'missing\\' in scope');
    console.log('** TEST BUILD FAILED **');
    process.exit(65);
}
if (mode === 'sleep-build') {
    console.log('Building...');
    let tick = 0;
    const iv = setInterval(() => {
        if (bundlePath) {
            try { fs.writeFileSync(bundlePath + '/tick-' + (++tick), 'writing'); } catch {}
        }
    }, 25);
    setTimeout(() => { clearInterval(iv); process.exit(0); }, 5000);
    return;
}
if (mode === 'self-sigkill') {
    console.log('Simulated OOM kill');
    process.kill(process.pid, 'SIGKILL');
    return;
}
if (mode === 'pass-test-stream') {
    console.log("Test Case '-[My_App_Tests.SmokeTests testAdd]' started.");
    console.log("Test Case '-[My_App_Tests.SmokeTests testAdd]' passed (0.012 seconds).");
    if (streamPath) {
        const ev1 = JSON.stringify({
            name: { _value: 'testFinished' },
            structuredPayload: {
                test: {
                    identifierURL: { _value: 'test://com.apple.xcode/MyApp/My%20App%20Tests/SmokeTests/testAdd' },
                    testStatus: { _value: 'Success' },
                    duration: { _value: '0.012' }
                }
            }
        });
        const ev2 = JSON.stringify({
            name: { _value: 'testFinished' },
            structuredPayload: {
                test: {
                    identifierURL: { _value: 'test://com.apple.xcode/MyApp/My%20App%20Tests/SwiftSuite/check()' },
                    testStatus: { _value: 'Success' },
                    duration: { _value: '0.005' }
                }
            }
        });
        fs.appendFileSync(streamPath, ev1 + '\\n' + ev2 + '\\n');
    }
    console.log('** TEST SUCCEEDED **');
    process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

    fs.writeFileSync(path.join(fakeBin, 'xcrun'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'xcresulttool') {
    console.log(JSON.stringify({ status: 'succeeded', errorCount: 0, warningCount: 0, errors: [], warnings: [] }));
    process.exit(0);
}
const mode = process.env.MOCK_XCRUN_MODE || '';
if (mode === 'launch-stop-nonzero') {
    console.log('App started on simulator');
    setTimeout(() => process.exit(143), 350);
    return;
}
if (mode === 'launch-sleep') {
    console.log('Waiting for debugger');
    setTimeout(() => process.exit(0), 5000);
    return;
}
if (mode === 'launch-fail-42') {
    console.error('Device is locked');
    process.exit(42);
}
process.exit(Number(process.env.MOCK_XCRUN_EXIT || '0'));
`, { mode: 0o755 });

    const child = spawnSync(process.execPath, [__filename, '--task-provider-child', JSON.stringify({ workspace })], {
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, HOME: fakeHome, TMPDIR: fakeTmp, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    if (child.status !== 0) {
        report(false, 'taskProvider child completed', `exit=${child.status} stderr=${(child.stderr || '').slice(0, 400)}`);
        return;
    }
    const r = JSON.parse(child.stdout.trim());

    report(r.passBuild.code === 0 && r.passBuild.record?.kind === 'build' && r.passBuild.record.build.action === 'build'
        && r.passBuild.record.status === 'passed' && r.passBuild.record.xcodeVersion === '27.2',
        'Build task writes passing BuildRunRecord with xcodeVersion');
    report(r.failBft.code === 65 && r.failBft.record?.build?.action === 'build-for-testing'
        && r.failBft.record.status === 'failed' && r.failBft.record.build.errorCount === 1
        && r.failBft.record.build.errors[0].line === 12,
        'Build for Testing task records failed build diagnostics with 1-based line');
    report(r.buildInstall.code === 0 && r.buildInstall.record?.build?.action === 'build-install'
        && r.buildInstall.record.status === 'passed',
        'Build and Install task records passing build-install run');
    report(r.cancelBuild.record?.status === 'cancelled',
        'cancelled Build task records status cancelled (not passed)', `status=${r.cancelBuild.record?.status}`);
    report(r.testStream.code === 0 && r.testStream.record?.kind === 'test' && r.testStream.record.status === 'passed'
        && r.testStream.record.test.passed === 2 && r.testStream.record.test.failed === 0
        && r.testStream.record.test.tests.some((t) => t.id === 'My App Tests/SmokeTests/testAdd')
        && r.testStream.record.test.tests.some((t) => t.id === 'My App Tests/SwiftSuite/check()'),
        'Test task unifies XCTest console + Swift Testing stream for space-bearing target name without double-counting',
        `passed=${r.testStream.record?.test?.passed}, ids=${(r.testStream.record?.test?.tests || []).map((t) => t.id).join(', ')}`);
    report(r.simStop.code === 0 && r.simStop.record?.kind === 'launch' && r.simStop.record.status === 'cancelled'
        && r.simStop.record.launch.pid === 5555 && r.simStop.record.bundleId === 'com.example.sim'
        && r.simStop.record.launch.tailLines.some((l) => l === 'App started on simulator'),
        'Simulator launch records PID, bundleId, timestamp-stripped tailLines, and closes with 0 / cancelled on markActiveLaunchStopping',
        `vsCodeExit=${r.simStop.code}, status=${r.simStop.record?.status}, pid=${r.simStop.record?.launch?.pid}`);
    report(r.simForcedFail.record?.kind === 'launch' && r.simForcedFail.record.status === 'failed'
        && r.simForcedFail.record.exitCode === 1,
        'Simulator markActiveLaunchFailed + killConsoleProcess records failed with non-zero exitCode (never 0)',
        `status=${r.simForcedFail.record?.status}, exit=${r.simForcedFail.record?.exitCode}`);
    report(r.devPipefail.code === 42 && r.devPipefail.record?.kind === 'launch'
        && r.devPipefail.record.status === 'failed' && r.devPipefail.record.exitCode === 42,
        'Device launch propagates non-zero xcrun exit 42 via set -eo pipefail into failed LaunchRunRecord',
        `code=${r.devPipefail.code}, status=${r.devPipefail.record?.status}`);
    report(r.deactivateBuild.record?.kind === 'build' && r.deactivateBuild.record.status === 'cancelled',
        'cancelActiveRuns() kills actively writing Build child before finalizing as cancelled and deleting transient bundle',
        `status=${r.deactivateBuild.record?.status}`);
    report(r.externalSigkill.code !== 0 && r.externalSigkill.record?.kind === 'build'
        && r.externalSigkill.record.status === 'failed' && r.externalSigkill.record.exitCode !== 0,
        'externally SIGKILL-ed Build records failed (not cancelled) with non-zero exitCode',
        `code=${r.externalSigkill.code}, status=${r.externalSigkill.record?.status}`);
    report(Array.isArray(r.leftover) && r.leftover.length === 0,
        'all task provider transient .xcresult temp directories were cleaned up',
        `${(r.leftover || []).length} leftover`);
}

// ── 8. XCTestController Run & Debug integration via extension-harness.js ─────

async function checkTestControllerIntegration(tmpRoot) {
    console.log('XCTestController Run & Debug integration (isolated HOME via extension-harness)');
    const fakeHome = path.join(tmpRoot, 'tc-home');
    const fakeTmp = path.join(tmpRoot, 'tc-tmp');
    const ws = path.join(tmpRoot, 'tc-workspace');
    const statePath = path.join(tmpRoot, 'tc-state.json');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeTmp, { recursive: true });
    fs.mkdirSync(path.join(ws, 'VSXcodeCheck.xcodeproj'), { recursive: true });

    const bgFixture = path.join(__dirname, 'fixtures', 'background-build');
    const tvFixture = path.join(__dirname, 'fixtures', 'testing-view');
    fs.writeFileSync(
        path.join(ws, 'VSXcodeCheck.xcodeproj', 'project.xcproj'),
        fs.readFileSync(path.join(bgFixture, 'VSXcodeCheck.xcproj.txt'), 'utf8')
    );
    const src = JSON.parse(fs.readFileSync(path.join(bgFixture, 'sources.json'), 'utf8'));
    for (const [rel, text] of Object.entries(src.files)) {
        const full = path.join(ws, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
    }
    // Package mode manifest so activation needs no SourceKit-LSP and uses fast scan + pre-seeded Mac config (skips simctl boot).
    fs.writeFileSync(path.join(ws, 'Package.swift'), '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "VSXcodeCheck")\n');
    fs.writeFileSync(statePath, JSON.stringify({
        buildTaskConfig: {
            projectFile: 'VSXcodeCheck.xcodeproj',
            schemeName: 'VSXcodeCheckMain',
            targetName: 'VSXcodeCheckMain',
            productName: 'VSXcodeCheckMain',
            simulatorDevice: 'My Mac',
            simulatorUdid: '',
            destinationType: 'mac',
            devBundleId: false,
        },
    }));

    const runsBase = path.join(fakeHome, 'Library', 'Developer', 'VSCode', 'Runs');
    const env = { HOME: fakeHome, TMPDIR: fakeTmp };

    // 8a. Run profile with recorded results.stream + failing assertions (exitCode 65) -> NO buildErrors pollution
    const streamLines = fs.readFileSync(path.join(tvFixture, 'results.console.txt'), 'utf8').split('\n').filter(Boolean)
        .map((line) => line.split('/WORKSPACE').join(ws));
    const streamText = fs.readFileSync(path.join(tvFixture, 'results.stream'), 'utf8')
        .split('file:///WORKSPACE').join(pathToFileURL(ws).href);
    runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' },
        { kind: 'tests', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended' },
    ], {
        environment: env,
        languageClient: { testRunOutput: { lines: streamLines, ms: 1200, linesMs: 600, stream: streamText, streamSteps: 4, exitCode: 65 } },
    });
    const idx8a = await readLatestRunsIndex(ws, runsBase);
    const rec8a = idx8a?.latest ? await readRunRecord(idx8a.latest.recordPath) : undefined;
    const any1BasedFailure = (rec8a?.test?.failures || []).some((f) => f.messages.some((m) => Number.isInteger(m.line) && m.line >= 1));
    report(
        rec8a?.kind === 'test' && rec8a.status === 'failed' && rec8a.exitCode === 65
            && rec8a.test.passed > 0 && rec8a.test.failed > 0 && any1BasedFailure
            && rec8a.test.buildErrors === undefined,
        'Testing view Run with failing tests records counts + 1-based failure lines with NO buildErrors pollution',
        rec8a?.test ? `passed=${rec8a.test.passed}, failed=${rec8a.test.failed}, buildErrors=${rec8a.test.buildErrors?.length ?? 0}` : 'missing record'
    );

    // 8b. Run profile with compile failure (exitCode 65, no tests run) -> populates buildErrors
    runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' },
        { kind: 'tests', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended' },
    ], {
        environment: env,
        languageClient: {
            testRunOutput: {
                lines: [`${ws}/Tests/KitTests.swift:7:9: error: cannot convert value of type 'String' to expected argument type 'Int'`],
                ms: 300,
                linesMs: 150,
                exitCode: 65,
            },
        },
    });
    const idx8b = await readLatestRunsIndex(ws, runsBase);
    const rec8b = idx8b?.latest ? await readRunRecord(idx8b.latest.recordPath) : undefined;
    report(
        rec8b?.kind === 'test' && rec8b.status === 'failed' && rec8b.exitCode === 65
            && rec8b.test.passed === 0 && rec8b.test.failed === 0
            && rec8b.test.buildErrors?.length === 1 && rec8b.test.buildErrors[0].line === 7,
        'Testing view Run compile failure records status failed and populates buildErrors with 1-based line',
        rec8b?.test ? `buildErrors=${rec8b.test.buildErrors?.length ?? 0}, line=${rec8b.test.buildErrors?.[0]?.line}` : 'missing record'
    );

    // 8c. Debug profile phase-1 build-for-testing failure -> records failed test run with buildErrors & cleans temp bundle
    runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'] },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: {
                lines: [`${ws}/Tests/KitTests.swift:9:5: error: use of unresolved identifier 'nope'`],
                exitCode: 65,
            },
        },
    });
    const idx8c = await readLatestRunsIndex(ws, runsBase);
    const rec8c = idx8c?.latest ? await readRunRecord(idx8c.latest.recordPath) : undefined;
    const leftover8c = fs.readdirSync(fakeTmp).filter((n) => n.startsWith(TRANSIENT_RESULT_PREFIX));
    report(
        rec8c?.kind === 'test' && rec8c.status === 'failed' && rec8c.exitCode === 65
            && rec8c.test.buildErrors?.length === 1 && rec8c.test.buildErrors[0].line === 9
            && leftover8c.length === 0,
        'Testing view Debug phase-1 build-for-testing failure populates buildErrors and removes transient bundle',
        rec8c?.test ? `buildErrors=${rec8c.test.buildErrors?.length ?? 0}, leftover=${leftover8c.length}` : 'missing record'
    );

    // 8d. Debug profile 2-phase: build-for-testing (0) -> test-without-building (0, passing test) -> single passing TestRunRecord
    const runsDir = runsPathForWorkspace(ws, runsBase);
    const jsonCountBefore = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length;
    const debugPassStream = JSON.stringify({
        name: { _value: 'testFinished' },
        structuredPayload: {
            test: {
                identifierURL: { _value: 'test://com.apple.xcode/VSXcodeCheck/VSXcodeCheckTests/KitTests/testShout' },
                testStatus: { _value: 'Success' },
                duration: { _value: '0.015' },
            },
        },
    }) + '\n';
    runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended' },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: { lines: ['** TEST BUILD SUCCEEDED **'], exitCode: 0 },
            testRunOutput: {
                lines: [
                    "Test Case '-[VSXcodeCheckTests.KitTests testShout]' started.",
                    "Test Case '-[VSXcodeCheckTests.KitTests testShout]' passed (0.015 seconds).",
                    '** TEST EXECUTE SUCCEEDED **',
                ],
                ms: 600,
                linesMs: 300,
                stream: debugPassStream,
                streamSteps: 2,
                exitCode: 0,
            },
        },
    });
    const jsonCountAfter = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length;
    const idx8d = await readLatestRunsIndex(ws, runsBase);
    const rec8d = idx8d?.latest ? await readRunRecord(idx8d.latest.recordPath) : undefined;
    const leftover8d = fs.readdirSync(fakeTmp).filter((n) => n.startsWith(TRANSIENT_RESULT_PREFIX));
    report(
        jsonCountAfter === jsonCountBefore + 1
            && rec8d?.kind === 'test' && rec8d.status === 'passed' && rec8d.exitCode === 0
            && rec8d.test.passed === 1 && rec8d.test.failed === 0 && rec8d.test.buildErrors === undefined
            && leftover8d.length === 0,
        'Testing view Debug 2-phase run writes a single passing TestRunRecord and removes phase-1 transient bundle',
        rec8d?.test ? `newRecords=${jsonCountAfter - jsonCountBefore}, passed=${rec8d.test.passed}, leftover=${leftover8d.length}` : 'missing record'
    );
}

// ── 9. Live lldb-dap macOS launch observer check ─────────────────────────────

async function runLldbDapScenario(lldbDapPath, program, args, session, { disconnectAfterMs } = {}) {
    const observer = createDapLaunchObserver(session);
    const proc = spawn(lldbDapPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let seq = 1;
    const pendingResponses = new Map();
    const send = (command, commandArgs = {}) => new Promise((resolve) => {
        const msg = { seq: seq++, type: 'request', command, arguments: commandArgs };
        observer.onClientMessage(msg);
        pendingResponses.set(msg.seq, resolve);
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        proc.stdin.write(body);
    });

    let buf = Buffer.alloc(0);
    let sawTerminated = false;
    let sawConsoleEvent = false;
    let terminatedResolve;
    const terminatedDone = new Promise((resolve) => { terminatedResolve = resolve; });

    proc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
            const sep = buf.indexOf('\r\n\r\n');
            if (sep < 0) { break; }
            const header = buf.subarray(0, sep).toString('utf8');
            const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
            if (!lenMatch) { break; }
            const len = Number(lenMatch[1]);
            const bodyEnd = sep + 4 + len;
            if (buf.length < bodyEnd) { break; }
            const msg = JSON.parse(buf.subarray(sep + 4, bodyEnd).toString('utf8'));
            buf = buf.subarray(bodyEnd);
            if (msg.type === 'response' && pendingResponses.has(msg.request_seq)) {
                const res = pendingResponses.get(msg.request_seq);
                pendingResponses.delete(msg.request_seq);
                res(msg);
            } else if (msg.type === 'event') {
                if (msg.event === 'output' && msg.body?.category === 'console') {
                    sawConsoleEvent = true;
                }
                observer.onAdapterMessage(msg);
                if (msg.event === 'terminated') {
                    sawTerminated = true;
                    terminatedResolve();
                }
            }
        }
    });

    const exited = new Promise((resolve) => proc.once('close', resolve));
    try {
        await send('initialize', { adapterID: 'lldb-dap', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path' });
        await send('launch', { program, args, cwd: path.dirname(program), stopOnEntry: false });
        await send('configurationDone', {});
        if (disconnectAfterMs !== undefined) {
            await new Promise((r) => setTimeout(r, disconnectAfterMs));
            await send('disconnect', { terminateDebuggee: true });
        }
        await Promise.race([terminatedDone, exited, new Promise((r) => setTimeout(r, 8000))]);
        if (!sawTerminated && disconnectAfterMs === undefined) {
            await Promise.race([send('disconnect', { terminateDebuggee: true }), new Promise((r) => setTimeout(r, 1500))]);
        }
    } finally {
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
    }
    const record = await observer.finalize();
    return { record, sawConsoleEvent };
}

async function checkLiveDapLaunch(tmpRoot) {
    console.log('live lldb-dap macOS launch observer');
    const toolchain = currentXcodeToolchain();
    const lldbDap = toolchain.developerDir ? path.join(toolchain.developerDir, 'usr', 'bin', 'lldb-dap') : '';
    if (!lldbDap || !fs.existsSync(lldbDap)) {
        console.log(`  SKIP  lldb-dap not found at ${lldbDap || '(no developerDir)'}`);
        return;
    }

    const binDir = path.join(tmpRoot, 'dap-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const srcPath = path.join(binDir, 'probe.c');
    const binPath = path.join(binDir, 'probe');
    fs.writeFileSync(srcPath, [
        '#include <stdio.h>',
        '#include <stdlib.h>',
        '#include <string.h>',
        '#include <unistd.h>',
        'int main(int argc, char **argv) {',
        '    fprintf(stdout, "dap-stdout-line\\n");',
        '    fprintf(stderr, "dap-stderr-line\\n");',
        '    fflush(stdout); fflush(stderr);',
        '    if (argc > 1 && strcmp(argv[1], "sleep") == 0) { sleep(15); return 0; }',
        '    return argc > 1 ? atoi(argv[1]) : 0;',
        '}',
        '',
    ].join('\n'));
    const cc = spawnSync('cc', ['-o', binPath, srcPath], { encoding: 'utf8' });
    if (cc.status !== 0) {
        report(false, 'compiled macOS probe binary for lldb-dap check', (cc.stderr || '').slice(0, 200));
        return;
    }

    const runsBase = path.join(tmpRoot, 'runs-dap');
    const ws = path.join(tmpRoot, 'ws-dap');

    // 9a. Exit 0 -> status 'passed', PID captured, stdout + stderr captured, LLDB console filtered out
    const sPass = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resPass = await runLldbDapScenario(lldbDap, binPath, ['0'], sPass);
    const logPass = fs.readFileSync(resPass.record.logPath, 'utf8');
    report(
        resPass.record.status === 'passed' && resPass.record.exitCode === 0
            && typeof resPass.record.launch.pid === 'number' && resPass.record.launch.pid > 0
            && resPass.record.launch.tailLines.includes('dap-stdout-line')
            && resPass.record.launch.tailLines.includes('dap-stderr-line')
            && !logPass.includes('exited with status'),
        'live lldb-dap exit 0 captures real PID + stdout/stderr and filters LLDB console output',
        `pid=${resPass.record.launch.pid}, tail=${JSON.stringify(resPass.record.launch.tailLines)}, consoleSeen=${resPass.sawConsoleEvent}`
    );

    // 9b. Non-zero exit (7) -> status 'failed', exitCode 7, updates latest.json lastFailure
    const sFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resFail = await runLldbDapScenario(lldbDap, binPath, ['7'], sFail);
    const idxFail = await readLatestRunsIndex(ws, runsBase);
    report(
        resFail.record.status === 'failed' && resFail.record.exitCode === 7
            && idxFail?.lastFailure?.id === resFail.record.id,
        'live lldb-dap non-zero exit records failed launch and updates lastFailure',
        `status=${resFail.record.status}, exit=${resFail.record.exitCode}`
    );

    // 9c. Client disconnect while running -> status 'cancelled'
    const sCancel = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resCancel = await runLldbDapScenario(lldbDap, binPath, ['sleep'], sCancel, { disconnectAfterMs: 350 });
    report(
        resCancel.record.status === 'cancelled'
            && typeof resCancel.record.launch.pid === 'number' && resCancel.record.launch.pid > 0,
        'live lldb-dap client disconnect records cancelled launch',
        `status=${resCancel.record.status}, exit=${resCancel.record.exitCode}, pid=${resCancel.record.launch.pid}`
    );

    // 9d. Rejected DAP launch response followed by VS Code teardown disconnect -> status 'failed' (not 'cancelled')
    const sRejected = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const obsRejected = createDapLaunchObserver(sRejected);
    obsRejected.onAdapterMessage({ type: 'response', command: 'launch', success: false, message: 'unable to launch executable' });
    obsRejected.onClientMessage({ type: 'request', command: 'disconnect' });
    obsRejected.onAdapterMessage({ type: 'event', event: 'terminated' });
    const recRejected = await obsRejected.finalize();
    const idxRejected = await readLatestRunsIndex(ws, runsBase);
    report(
        recRejected.status === 'failed' && recRejected.exitCode === 1
            && recRejected.launch.tailLines.some((l) => l.includes('unable to launch executable'))
            && idxRejected?.lastFailure?.id === recRejected.id,
        'rejected DAP launch response followed by teardown disconnect records failed launch and updates lastFailure',
        `status=${recRejected.status}, exit=${recRejected.exitCode}`
    );
}

// ── 10. Live Xcode 27+ failing Swift + linker error probe under temp dir ─────

async function checkLiveXcode27(tmpRoot) {
    console.log('live Xcode 27+ failing-Swift and linker-error extraction');
    const xcode = currentXcodeToolchain();
    if (!xcode.version || xcode.version.major < MIN_XCODE_MAJOR) {
        const found = xcode.version ? `Xcode ${xcode.version.major}.${xcode.version.minor}` : 'no readable Xcode version';
        console.log(`  SKIP  needs Xcode ${MIN_XCODE_MAJOR} or later; selected: ${found}`);
        return;
    }

    const runsBase = path.join(tmpRoot, 'runs-live');
    const work = path.join(tmpRoot, 'live-project');
    const dd = path.join(tmpRoot, 'live-dd');
    const src = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'background-build', 'sources.json'), 'utf8'));
    fs.mkdirSync(path.join(work, 'VSXcodeCheck.xcodeproj'), { recursive: true });
    fs.writeFileSync(
        path.join(work, 'VSXcodeCheck.xcodeproj', 'project.xcproj'),
        fs.readFileSync(path.join(__dirname, 'fixtures', 'background-build', 'VSXcodeCheck.xcproj.txt'), 'utf8')
    );
    for (const [rel, text] of Object.entries(src.files)) {
        const full = path.join(work, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
    }

    // 7a. Swift protocol-conformance error + unused-var warning
    fs.writeFileSync(path.join(work, 'Main', 'UsesKit.swift'), [
        'import VSXcodeCheckKit',
        'import VSXcodeCheckPackage',
        'protocol GreeterProto {',
        '    func requiredMethod() -> Int',
        '}',
        'struct UsesKit: GreeterProto {',
        '    func run() -> String {',
        '        let unusedVar = 42',
        '        return PackageGreeter().greet(KitThing(name: "kit").shout())',
        '    }',
        '}',
        '',
    ].join('\n'));
    const swiftBundle = createTransientResultBundlePath();
    const swiftBundleDir = path.dirname(swiftBundle);
    const swiftBuild = spawnSync('xcodebuild', [
        '-project', 'VSXcodeCheck.xcodeproj', '-scheme', 'VSXcodeCheckMain', '-configuration', 'Debug',
        '-destination', 'platform=macOS', '-derivedDataPath', dd, '-resultBundlePath', swiftBundle,
        'CODE_SIGNING_ALLOWED=NO', 'build',
    ], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

    const swiftSession = startRun(makeBaseOptions(work, runsBase, {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
    }));
    swiftSession.appendLog((swiftBuild.stdout || '') + '\n' + (swiftBuild.stderr || ''));
    const swiftRec = await swiftSession.finish({
        status: swiftBuild.status === 0 ? 'passed' : 'failed',
        exitCode: swiftBuild.status ?? 1,
        resultBundlePath: swiftBundle,
    });
    const swiftErr = swiftRec.build.errors.find((e) => e.message.toLowerCase().includes('greeterproto'));
    const swiftWarn = swiftRec.build.warnings.find((w) => w.message.toLowerCase().includes('unusedvar'));
    report(
        swiftBuild.status !== 0
            && swiftRec.build.errorCount === 1
            && swiftErr !== undefined && swiftErr.line === 6 && swiftErr.issueType === 'Swift Compiler Error'
            && (swiftErr.notes || []).some((n) => n.line === 4 && n.message.includes('requiredMethod'))
            && swiftWarn !== undefined && swiftWarn.line === 8 && swiftWarn.issueType === 'NoUsage'
            && !fs.existsSync(swiftBundleDir),
        'live failing Swift build merges Swift 6.4 notes + xcresulttool issueTypes with 1-based lines and removes transient .xcresult',
        `errors=${swiftRec.build.errorCount}, notes=${(swiftErr?.notes || []).length}, warnings=${swiftRec.build.warningCount}`
    );

    // 7b. Linker undefined-symbol error
    fs.writeFileSync(path.join(work, 'Main', 'UsesKit.swift'), [
        'import VSXcodeCheckKit',
        'import VSXcodeCheckPackage',
        '@_silgen_name("totally_missing_c_symbol") func missingSym() -> Int',
        'public func triggerLink() -> Int { missingSym() }',
        '',
    ].join('\n'));
    const ldBundle = createTransientResultBundlePath();
    const ldBundleDir = path.dirname(ldBundle);
    const ldBuild = spawnSync('xcodebuild', [
        '-project', 'VSXcodeCheck.xcodeproj', '-scheme', 'VSXcodeCheckMain', '-configuration', 'Debug',
        '-destination', 'platform=macOS', '-derivedDataPath', dd, '-resultBundlePath', ldBundle,
        'CODE_SIGNING_ALLOWED=NO', 'build',
    ], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

    const ldSession = startRun(makeBaseOptions(work, runsBase, {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
    }));
    ldSession.appendLog((ldBuild.stdout || '') + '\n' + (ldBuild.stderr || ''));
    const ldRec = await ldSession.finish({
        status: ldBuild.status === 0 ? 'passed' : 'failed',
        exitCode: ldBuild.status ?? 1,
        resultBundlePath: ldBundle,
    });
    const ldErr = ldRec.build.errors.find((e) => e.message.includes('totally_missing_c_symbol'));
    report(
        ldBuild.status !== 0
            && ldErr !== undefined
            && ldErr.targetName === 'VSXcodeCheckMain'
            && ldErr.file === undefined
            && !fs.existsSync(ldBundleDir),
        'live linker error captures targetName from Xcode3ProjectDocumentLocation with no .xcodeproj source file and removes transient .xcresult',
        ldErr ? `${ldErr.targetName}: ${ldErr.message}` : 'missing linker error'
    );
}

(async () => {
    if (process.argv[2] === '--task-provider-child') {
        await runTaskProviderChild(JSON.parse(process.argv[3]));
        return;
    }

    const realRunsBase = runsBasePath();
    const realRunsBefore = fs.existsSync(realRunsBase) ? fs.readdirSync(realRunsBase).sort() : null;
    const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-run-records-check-')));
    try {
        checkDiagnosticsParser();
        checkTimestamps();
        await checkLogBounds(tmpRoot);
        await checkConcurrencyAndLifecycle(tmpRoot);
        await checkRetentionPruning(tmpRoot);
        await checkNonFatalAndTransientBounds(tmpRoot);
        checkTaskProviderIntegration(tmpRoot);
        await checkTestControllerIntegration(tmpRoot);
        await checkLiveDapLaunch(tmpRoot);
        await checkLiveXcode27(tmpRoot);

        const realRunsAfter = fs.existsSync(realRunsBase) ? fs.readdirSync(realRunsBase).sort() : null;
        report(JSON.stringify(realRunsBefore) === JSON.stringify(realRunsAfter),
            'writes nothing under real ~/Library/Developer/VSCode/Runs');
    } finally {
        if (failures > 0) {
            console.log(`        temp dir kept in ${tmpRoot}`);
        } else {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }

    if (failures > 0) {
        console.log(`\n${failures} run records check failure(s).`);
        process.exit(1);
    }
    console.log('\nRun records check OK.');
})();
