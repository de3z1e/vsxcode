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
const { workspaceKey } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));

const {
    MAX_LAUNCH_TAIL_LINES,
    MAX_LINE_BYTES,
    MAX_LOG_BYTES,
    MAX_RETAINED_RUNS,
    RUN_RECORD_SCHEMA_VERSION,
    TRANSIENT_RESULT_PREFIX,
    createDapAttachObserver,
    createDapLaunchObserver,
    createTransientResultBundlePath,
    parseBuildDiagnostics,
    readBuildResultBundle,
    readLatestRunsIndex,
    readRunRecord,
    removeTransientResultBundle,
    resolveLaunchOutcome,
    runsBasePath,
    runsPathForWorkspace,
    startRun,
    stripAnsi,
    stripLaunchTimestamp,
} = require(path.join(OUT, 'utils', 'runRecords.js'));
const { formatFailureContext, readSelectedRunForContext } = require(path.join(OUT, 'utils', 'failureContext.js'));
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
            && idx.lastFailure === undefined,
        'concurrent overlapping finishes preserve all byKind slots, monotonic latest, and clear lastFailure when a newer same-kind run passes',
        `latest=${idx?.latest.id}, lastFailure=${idx?.lastFailure?.id}`
    );

    // Out-of-order concurrent finish: newer passBuild2 commits BEFORE older failBuild1 -> lastFailure stays undefined
    const failBuild1 = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
    const passBuild2 = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
    await passBuild2.finish({ status: 'passed', exitCode: 0 });
    await failBuild1.finish({ status: 'failed', exitCode: 65 });
    const idxOutOfOrder = await readLatestRunsIndex(ws, runsBase);
    report(
        idxOutOfOrder?.byKind.build?.id === passBuild2.id && idxOutOfOrder?.lastFailure === undefined,
        'out-of-order finish where newer passing build commits before older failing build still keeps lastFailure cleared',
        `byKind.build=${idxOutOfOrder?.byKind.build?.id}, lastFailure=${idxOutOfOrder?.lastFailure?.id}`
    );

    // Different-kind unresolved failure is preserved across another kind passing, then cleared by same-kind pass
    const failTest = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    await failTest.finish({ status: 'failed', exitCode: 65, passed: 0, failed: 1, skipped: 0, failures: [], tests: [] });
    const passBuildOther = startRun(makeBaseOptions(ws, runsBase, { kind: 'build' }));
    await passBuildOther.finish({ status: 'passed', exitCode: 0 });
    const idxDiffKind = await readLatestRunsIndex(ws, runsBase);
    report(
        idxDiffKind?.lastFailure?.id === failTest.id && idxDiffKind?.lastFailure?.kind === 'test',
        'passing build preserves unresolved test lastFailure',
        `lastFailure=${idxDiffKind?.lastFailure?.id}`
    );
    const passTestClear = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    await passTestClear.finish({ status: 'passed', exitCode: 0, passed: 1, failed: 0, skipped: 0, failures: [], tests: [] });
    const cancelTestAfterPass = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    await cancelTestAfterPass.finish({ status: 'cancelled', exitCode: 15, passed: 0, failed: 0, skipped: 0, failures: [], tests: [] });
    const idxClearedThenCancelled = await readLatestRunsIndex(ws, runsBase);
    report(
        idxClearedThenCancelled?.lastFailure === undefined,
        'failed -> passed -> cancelled of same kind leaves lastFailure cleared (never resurfaces)',
        `lastFailure=${idxClearedThenCancelled?.lastFailure?.id}`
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

    // Multi-window cross-process concurrency: 3 separate OS processes finishing 6 runs each on the same workspace simultaneously
    const mwWs = path.join(tmpRoot, 'ws-multi-window');
    fs.mkdirSync(mwWs, { recursive: true });
    const runWorker = (kind, status, count) => new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [
            __filename,
            '--multi-window-child',
            JSON.stringify({ workspace: mwWs, runsBase, kind, status, count }),
        ], { encoding: 'utf8' });
        let out = '';
        let err = '';
        proc.stdout.on('data', (d) => { out += d; });
        proc.stderr.on('data', (d) => { err += d; });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`worker(${kind}) exit=${code}: ${err.slice(0, 400)}`));
                return;
            }
            resolve(JSON.parse(out.trim()));
        });
    });
    const [wBuild, wTest, wLaunch] = await Promise.all([
        runWorker('build', 'passed', 6),
        runWorker('test', 'failed', 6),
        runWorker('launch', 'passed', 6),
    ]);
    const mwIdx = await readLatestRunsIndex(mwWs, runsBase);
    const mwAllIds = [...wBuild.ids, ...wTest.ids, ...wLaunch.ids];
    const mwDir = runsPathForWorkspace(mwWs, runsBase);
    const mwEntries = fs.readdirSync(mwDir);
    const mwLockFiles = mwEntries.filter((n) => n.startsWith('.latest.lock'));
    report(
        new Set(mwAllIds).size === 18
            && mwAllIds.every((id) => /-p\d+-/.test(id))
            && mwIdx?.byKind.build?.id === wBuild.ids[wBuild.ids.length - 1]
            && mwIdx?.byKind.test?.id === wTest.ids[wTest.ids.length - 1]
            && mwIdx?.byKind.launch?.id === wLaunch.ids[wLaunch.ids.length - 1]
            && mwIdx?.lastFailure?.id === wTest.ids[wTest.ids.length - 1]
            && mwLockFiles.length === 0,
        'multi-window concurrent processes preserve all byKind slots, lastFailure, and unique PID-tagged run IDs with zero leftover locks',
        JSON.stringify({
            uniqueIds: new Set(mwAllIds).size,
            byKind: { b: mwIdx?.byKind.build?.kind, t: mwIdx?.byKind.test?.kind, l: mwIdx?.byKind.launch?.kind },
            lastFailureKind: mwIdx?.lastFailure?.kind,
            locks: mwLockFiles,
        })
    );

    // Stale dead-PID .latest.lock recovery: dead owner PID is reclaimed cleanly and promptly
    const staleWs = path.join(tmpRoot, 'ws-stale-lock');
    fs.mkdirSync(staleWs, { recursive: true });
    const staleDir = runsPathForWorkspace(staleWs, runsBase);
    fs.mkdirSync(staleDir, { recursive: true });
    const deadLockPid = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
    fs.writeFileSync(path.join(staleDir, '.latest.lock'), `${deadLockPid}\n`, 'utf8');
    const staleStartMs = Date.now();
    const staleRun = startRun(makeBaseOptions(staleWs, runsBase, { kind: 'build' }));
    await staleRun.finish({ status: 'passed', exitCode: 0 });
    const staleElapsedMs = Date.now() - staleStartMs;
    const staleIdx = await readLatestRunsIndex(staleWs, runsBase);
    const staleLockLeft = fs.existsSync(path.join(staleDir, '.latest.lock'));
    report(
        staleIdx?.latest?.id === staleRun.id && !staleLockLeft && staleElapsedMs < 2000,
        'reclaims stale dead-PID .latest.lock cleanly without hanging',
        `elapsed=${staleElapsedMs}ms, lockLeft=${staleLockLeft}, latest=${staleIdx?.latest?.id}`
    );

    // Unreadable (mode 000), directory, and dangling-symlink .latest.lock entries respect the bounded timeout without spinning forever
    for (const [kind, plantBadLock] of [
        ['mode-000 file', (p) => { fs.writeFileSync(p, '999999\n', 'utf8'); fs.chmodSync(p, 0o000); }],
        ['directory', (p) => { fs.mkdirSync(p); }],
        ['dangling symlink', (p) => { fs.symlinkSync(path.join(tmpRoot, 'does-not-exist-target'), p); }],
    ]) {
        const badWs = path.join(tmpRoot, `ws-bad-lock-${kind.replace(/\s+/g, '-')}`);
        fs.mkdirSync(badWs, { recursive: true });
        const badDir = runsPathForWorkspace(badWs, runsBase);
        fs.mkdirSync(badDir, { recursive: true });
        const badLockPath = path.join(badDir, '.latest.lock');
        plantBadLock(badLockPath);
        try {
            const t0 = Date.now();
            const badRun = startRun(makeBaseOptions(badWs, runsBase, { kind: 'build', lockTimeoutMs: 120 }));
            await badRun.finish({ status: 'passed', exitCode: 0 });
            const elapsed = Date.now() - t0;
            const badIdx = await readLatestRunsIndex(badWs, runsBase);
            report(
                badIdx?.latest?.id === badRun.id && elapsed >= 100 && elapsed < 1500,
                `malformed .latest.lock (${kind}) falls back cleanly within bounded lockTimeoutMs without hanging`,
                `elapsed=${elapsed}ms, latest=${badIdx?.latest?.id}`
            );
        } finally {
            try { fs.chmodSync(badLockPath, 0o600); } catch { /* directory or symlink */ }
            fs.rmSync(badLockPath, { recursive: true, force: true });
        }
    }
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

    // Use a failed 'test' run so 24 passing 'build' runs keep it as an unresolved lastFailure under retention pruning.
    const earlyFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    earlyFail.appendLog('/tmp/FailTests.swift:1:1: error: fail\n');
    await earlyFail.finish({ status: 'failed', exitCode: 65, passed: 0, failed: 1, skipped: 0, failures: [], tests: [] });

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
        'retention pruning preserves the run referenced by latest.json unresolved lastFailure'
    );
    report(
        !fs.existsSync(path.join(runsDir, `${createdIds[0]}.json`)) && fs.existsSync(path.join(runsDir, `${createdIds[createdIds.length - 1]}.json`))
            && remaining.length <= MAX_RETAINED_RUNS + 3,
        'retention pruning drops older completed runs while keeping the newest ones intact',
        `${remaining.length} json files retained (including protected active/sibling/lastFailure)`
    );

    const resolveTest = startRun(makeBaseOptions(ws, runsBase, { kind: 'test' }));
    await resolveTest.finish({ status: 'passed', exitCode: 0, passed: 1, failed: 0, skipped: 0, failures: [], tests: [] });
    const idxAfterResolve = await readLatestRunsIndex(ws, runsBase);
    report(
        idxAfterResolve?.lastFailure === undefined,
        'subsequent passing test clears lastFailure in latest.json',
        `lastFailure=${idxAfterResolve?.lastFailure?.id}`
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

// ── 6b. Launch outcome resolver, DAP attach/launch observers & immediate crash flush ──

async function checkDapObserversAndLaunchOutcome(tmpRoot) {
    console.log('launch outcome resolution, DAP attach/launch observers, and immediate crash flush');

    // Pure resolveLaunchOutcome matrix
    report(
        resolveLaunchOutcome({ forcedFailed: true, userStopped: true, running: true, processExitCode: 0 }).status === 'failed'
            && resolveLaunchOutcome({ forcedFailed: false, crashReason: 'Fatal error: boom', dapExitCode: 0, userStopped: true, running: true }).exitCode === 1
            && resolveLaunchOutcome({ forcedFailed: false, dapExitCode: 0, userStopped: false, running: true }).status === 'passed'
            && resolveLaunchOutcome({ forcedFailed: false, dapExitCode: 7, userStopped: false, running: true }).exitCode === 7
            && resolveLaunchOutcome({ forcedFailed: false, userStopped: true, running: true }).status === 'passed'
            && resolveLaunchOutcome({ forcedFailed: false, userStopped: true, running: false }).status === 'cancelled'
            && resolveLaunchOutcome({ forcedFailed: false, userStopped: false, running: true, processExitCode: 0 }).status === 'passed'
            && resolveLaunchOutcome({ forcedFailed: false, userStopped: false, running: true, processExitCode: undefined }).status === 'failed',
        'resolveLaunchOutcome enforces precedence across forcedFailed, crashReason, dapExitCode, userStopped/running, and processExitCode'
    );

    // createDapAttachObserver: disconnect sets userStopped and suppresses teardown exited(9) and teardown stopped(SIGABRT)
    let attachUserStops = 0;
    const attachCrashes = [];
    const attachExits = [];
    let attachEndState;
    const obsCleanStop = createDapAttachObserver({
        onUserStop: () => { attachUserStops += 1; },
        onCrash: (r) => attachCrashes.push(r),
        onExited: (c) => attachExits.push(c),
        onSessionEnd: (s) => { attachEndState = s; },
    });
    obsCleanStop.onClientMessage({ type: 'request', command: 'disconnect' });
    obsCleanStop.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 9 } });
    obsCleanStop.onStopped({ reason: 'exception', description: 'signal SIGABRT' });
    obsCleanStop.onAdapterMessage({ type: 'event', event: 'terminated' });
    obsCleanStop.onSessionEnd(); // idempotent second call
    report(
        attachUserStops === 1 && attachCrashes.length === 0 && attachExits.length === 0
            && obsCleanStop.hasEnded === true
            && attachEndState?.userStopped === true && attachEndState?.dapExitCode === undefined && attachEndState?.crashReason === undefined,
        'createDapAttachObserver disconnect suppresses teardown exited(9) and stopped signals and settles idempotently'
    );

    // createDapAttachObserver: failed attach response followed by teardown disconnect -> attachFailed: true
    let attachFailReason;
    let attachFailEnd;
    const obsAttachFail = createDapAttachObserver({
        onAttachFailed: (r) => { attachFailReason = r; },
        onSessionEnd: (s) => { attachFailEnd = s; },
    });
    obsAttachFail.onAdapterMessage({ type: 'response', command: 'attach', success: false, message: 'unable to attach to pid 99' });
    obsAttachFail.onClientMessage({ type: 'request', command: 'disconnect' });
    obsAttachFail.onAdapterMessage({ type: 'event', event: 'terminated' });
    report(
        attachFailReason === 'unable to attach to pid 99' && attachFailEnd?.attachFailed === true,
        'createDapAttachObserver marks attachFailed on failed attach response even after teardown disconnect',
        `reason=${attachFailReason}`
    );

    // createDapAttachObserver: pre-stop exited(1) + first-crash-wins (Fatal error beats follow-on EXC_BREAKPOINT)
    const crashes2 = [];
    const exits2 = [];
    let end2;
    const obsCrash = createDapAttachObserver({
        onCrash: (r) => crashes2.push(r),
        onExited: (c) => exits2.push(c),
        onSessionEnd: (s) => { end2 = s; },
    });
    obsCrash.onStopped({ reason: 'breakpoint', description: 'Fatal error: boom' });
    obsCrash.onStopped({ reason: 'exception', description: 'EXC_BREAKPOINT (code=1, subcode=0x1)' });
    obsCrash.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 1 } });
    obsCrash.onSessionEnd();
    report(
        crashes2.length === 1 && crashes2[0] === 'Fatal error: boom'
            && exits2.length === 1 && exits2[0] === 1
            && end2?.crashReason === 'Fatal error: boom' && end2?.dapExitCode === 1,
        'createDapAttachObserver captures pre-stop exited(1) and keeps first crash reason across follow-on traps'
    );

    // createDapAttachObserver: unexpected end vs cancelled window shutdown end
    let unexpEnd;
    const obsUnexp = createDapAttachObserver({ onSessionEnd: (s) => { unexpEnd = s; } });
    obsUnexp.onSessionEnd();
    let shutStops = 0;
    let shutEnd;
    const obsShutdown = createDapAttachObserver({
        onUserStop: () => { shutStops += 1; },
        onSessionEnd: (s) => { shutEnd = s; },
    });
    obsShutdown.onSessionEnd({ cancelled: true });
    report(
        unexpEnd?.userStopped === false && unexpEnd?.attachFailed === false && unexpEnd?.dapExitCode === undefined
            && shutStops === 1 && shutEnd?.userStopped === true,
        'createDapAttachObserver distinguishes unexpected session end from cancelled window shutdown'
    );

    // createDapLaunchObserver: pre-running disconnect -> 'cancelled' preserving prior lastFailure; post-disconnect stopped ignored
    const runsBase = path.join(tmpRoot, 'runs-dap-unit');
    const ws = path.join(tmpRoot, 'ws-dap-unit');
    const priorFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    await priorFail.finish({ status: 'failed', exitCode: 1 });

    const preRunning = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    const obsPre = createDapLaunchObserver(preRunning);
    obsPre.onClientMessage({ type: 'request', command: 'disconnect' });
    obsPre.onAdapterMessage({ type: 'event', event: 'stopped', body: { reason: 'exception', description: 'signal SIGABRT' } });
    obsPre.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 9 } });
    const preRec = await obsPre.finalize();
    const idxAfterPre = await readLatestRunsIndex(ws, runsBase);
    report(
        preRec.status === 'cancelled' && preRec.launch.crashReason === undefined
            && idxAfterPre?.lastFailure?.id === priorFail.id,
        'createDapLaunchObserver pre-running disconnect records cancelled, ignores teardown crash/exit, and preserves prior lastFailure',
        `status=${preRec.status}, crash=${preRec.launch.crashReason}`
    );

    // createDapAttachObserver: failed attach/initialize/configurationDone + teardown disconnect suppresses onUserStop
    for (const cmd of ['attach', 'initialize', 'configurationDone']) {
        let userStops = 0;
        let failReason;
        let endState;
        const obsFail = createDapAttachObserver({
            onUserStop: () => { userStops += 1; },
            onAttachFailed: (r) => { failReason = r; },
            onSessionEnd: (s) => { endState = s; },
        });
        obsFail.onAdapterMessage({ type: 'response', command: cmd, success: false, message: `${cmd} rejected` });
        obsFail.onClientMessage({ type: 'request', command: 'disconnect' });
        obsFail.onAdapterMessage({ type: 'event', event: 'terminated' });
        report(
            userStops === 0 && failReason === `${cmd} rejected` && endState?.attachFailed === true,
            `createDapAttachObserver failed ${cmd} suppresses teardown onUserStop and records attachFailed`,
            `userStops=${userStops}, reason=${failReason}`
        );
    }

    // createDapAttachObserver: disconnect FIRST suppresses late failed attach/handshake; process event filters valid PIDs
    let cancelAttachFails = 0;
    let cancelEndState;
    const pidsSeen = [];
    const obsCancelFirst = createDapAttachObserver({
        onAttachFailed: () => { cancelAttachFails += 1; },
        onPid: (p) => { pidsSeen.push(p); },
        onSessionEnd: (s) => { cancelEndState = s; },
    });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: 4321 } });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: 0 } });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: -5 } });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: 1.5 } });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: '42' } });
    obsCancelFirst.onAdapterMessage({ type: 'event', event: 'process' });
    obsCancelFirst.onClientMessage({ type: 'request', command: 'disconnect' });
    obsCancelFirst.onAdapterMessage({ type: 'response', command: 'attach', success: false, message: 'late attach fail' });
    obsCancelFirst.onAdapterMessage({ type: 'response', command: 'configurationDone', success: false, message: 'late cfg fail' });
    obsCancelFirst.onSessionEnd();
    report(
        cancelAttachFails === 0 && cancelEndState?.attachFailed === false && cancelEndState?.userStopped === true
            && JSON.stringify(pidsSeen) === JSON.stringify([4321]),
        'createDapAttachObserver disconnect suppresses late startup failures and process event forwards only positive safe integer PIDs',
        `fails=${cancelAttachFails}, pids=${JSON.stringify(pidsSeen)}`
    );

    // createDapLaunchObserver: disconnect first ignores late launch(false)/launch(true)/process/markRunning/markFailed
    const obsCancelLaunch = createDapLaunchObserver(startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' })));
    const hasEndedBefore = obsCancelLaunch.hasEnded;
    obsCancelLaunch.onClientMessage({ type: 'request', command: 'disconnect' });
    obsCancelLaunch.onAdapterMessage({ type: 'response', command: 'launch', success: false, message: 'late launch fail' });
    obsCancelLaunch.onAdapterMessage({ type: 'response', command: 'launch', success: true });
    obsCancelLaunch.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: 7777 } });
    obsCancelLaunch.markRunning();
    obsCancelLaunch.markFailed('late thrown error');
    const cancelLaunchPromise = obsCancelLaunch.finalize();
    const hasEndedSync = obsCancelLaunch.hasEnded;
    const cancelLaunchRec = await cancelLaunchPromise;
    const idxAfterCancelLaunch = await readLatestRunsIndex(ws, runsBase);
    report(
        hasEndedBefore === false && hasEndedSync === true
            && cancelLaunchRec.status === 'cancelled'
            && idxAfterCancelLaunch?.lastFailure?.id === priorFail.id,
        'createDapLaunchObserver sets hasEnded synchronously on finalize and ignores all late pass/fail transitions after disconnect',
        `hasEnded=${hasEndedBefore}->${hasEndedSync}, status=${cancelLaunchRec.status}, lastFailure=${idxAfterCancelLaunch?.lastFailure?.id}`
    );

    // createDapLaunchObserver: markFailed(reason), markRunning(), and failed initialize/configurationDone + teardown disconnect
    const sMarkFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    const obsMarkFail = createDapLaunchObserver(sMarkFail);
    obsMarkFail.markFailed('spawn EACCES');
    const recMarkFail = await obsMarkFail.finalize({ cancelled: true });

    const sInitFail = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    const obsInitFail = createDapLaunchObserver(sInitFail);
    obsInitFail.onAdapterMessage({ type: 'response', command: 'configurationDone', success: false, message: 'not stopped' });
    obsInitFail.onClientMessage({ type: 'request', command: 'disconnect' });
    const recInitFail = await obsInitFail.finalize();

    const sMarkRun = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch' }));
    const obsMarkRun = createDapLaunchObserver(sMarkRun);
    obsMarkRun.markRunning();
    const recMarkRun = await obsMarkRun.finalize({ cancelled: true });

    report(
        recMarkFail.status === 'failed' && recMarkFail.launch.tailLines.some((l) => l.includes('spawn EACCES'))
            && recInitFail.status === 'failed' && recInitFail.launch.tailLines.some((l) => l.includes('configurationDone failed: not stopped'))
            && recMarkRun.status === 'passed',
        'createDapLaunchObserver markFailed, failed handshake + disconnect, and markRunning resolve accurately',
        `markFail=${recMarkFail.status}, initFail=${recInitFail.status}, markRun=${recMarkRun.status}`
    );

    // Immediate crashReason flush bypasses 5000 ms mid-run debounce timer
    const wsImm = path.join(tmpRoot, 'ws-imm-crash');
    const immSession = startRun(makeBaseOptions(wsImm, runsBase, { kind: 'launch', debounceMs: 5000 }));
    await immSession.flush();
    immSession.updateMetadata({ crashReason: 'Fatal error: boom' });
    immSession.updateMetadata({ crashReason: 'EXC_BREAKPOINT (second)' });
    await immSession.flush();
    const diskImmRec = await readRunRecord(immSession.recordPath);
    const diskImmIdx = await readLatestRunsIndex(wsImm, runsBase);
    const pickedImm = await readSelectedRunForContext(wsImm, runsBase);
    const immMd = pickedImm ? formatFailureContext(pickedImm.record, { reason: pickedImm.reason }) : '';
    report(
        diskImmRec?.kind === 'launch' && diskImmRec.status === 'running'
            && diskImmRec.launch.crashReason === 'Fatal error: boom'
            && diskImmIdx?.latest.crashReason === 'Fatal error: boom'
            && pickedImm?.reason === 'failure'
            && immMd.startsWith('## VSXcode Failure — App Launch')
            && immMd.includes('- Crash: Fatal error: boom'),
        'updateMetadata({ crashReason }) flushes immediately past 5000 ms debounce (first-crash-wins) for live Copy Failure Context',
        `diskCrash=${diskImmRec?.launch?.crashReason}, latestCrash=${diskImmIdx?.latest.crashReason}`
    );
    await immSession.finish({ status: 'failed', exitCode: 1, crashReason: 'Fatal error: boom' });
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

    const { XcodeBuildTaskProvider, TaskTerminal } = require(path.join(OUT, 'providers', 'taskProvider.js'));
    const { derivedDataPathForScheme } = require(path.join(OUT, 'utils', 'destination.js'));
    const {
        createDapAttachObserver: makeAttachObserver,
        readLatestRunsIndex: readLatest,
        readRunRecord: readRec,
    } = require(path.join(OUT, 'utils', 'runRecords.js'));
    const {
        formatFailureContext: fmtContext,
        readSelectedRunForContext: readSelected,
    } = require(path.join(OUT, 'utils', 'failureContext.js'));

    const attachWire = (handle) => {
        handle.arm();
        return makeAttachObserver({
            onUserStop: () => handle.markUserStop(),
            onAttachFailed: (reason) => handle.markAttachFailed(reason),
            onPid: (pid) => handle.setPid(pid),
            onCrash: (reason) => handle.markCrashed(reason),
            onExited: (code) => handle.markExited(code),
            onSessionEnd: (state) => handle.markSessionEnded(state),
        });
    };

    const stateMap = new Map();
    const workspaceState = { get: (k) => stateMap.get(k) };
    const providerLogs = [];
    const provider = new XcodeBuildTaskProvider(workspaceState, undefined, (m) => providerLogs.push(m));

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

    // 7e. Test task with space-bearing target name ('My App Tests'): unifies console + stream AND keeps .xcresult in DerivedData/.../Logs/Test
    stateMap.set('buildTaskConfig', { ...baseConfig, targetName: 'My App Tests' });
    process.env.MOCK_XB_MODE = 'pass-test-stream';
    const testTask = provider.provideTasks().find((t) => t.name === 'Test');
    const testDone = await runTask(testTask);
    const afterTest = await readLatest(spec.workspace);
    const testLogsDir = path.join(derivedDataPathForScheme(spec.workspace, baseConfig.schemeName), 'Logs', 'Test');
    const bundlesAfterPassTest = fs.existsSync(testLogsDir) ? fs.readdirSync(testLogsDir).filter((n) => n.endsWith('.xcresult')).sort() : [];
    results.testStream = {
        code: testDone.code,
        latest: afterTest?.latest,
        record: afterTest?.latest ? await readRec(afterTest.latest.recordPath) : null,
        bundlesAfterPassTest,
    };

    // 7e2. Compile-failing Test task: extracts buildErrors AND keeps its .xcresult in DerivedData/.../Logs/Test
    process.env.MOCK_XB_MODE = 'fail-bft';
    const failTestTask = provider.provideTasks().find((t) => t.name === 'Test');
    const failTestDone = await runTask(failTestTask);
    const afterFailTest = await readLatest(spec.workspace);
    const bundlesAfterFailTest = fs.existsSync(testLogsDir) ? fs.readdirSync(testLogsDir).filter((n) => n.endsWith('.xcresult')).sort() : [];
    results.testCompileFail = {
        code: failTestDone.code,
        record: afterFailTest?.latest ? await readRec(afterFailTest.latest.recordPath) : null,
        bundlesAfterFailTest,
    };

    // 7e3. Test task with real Xcode 27.2 raw.stream (issue-before-finished): preserves failsThenWaits() message & 1-based line
    process.env.MOCK_XB_MODE = 'raw-stream-test';
    const rawStreamTask = provider.provideTasks().find((t) => t.name === 'Test');
    const rawStreamDone = await runTask(rawStreamTask);
    const afterRawStream = await readLatest(spec.workspace);
    const rawSelected = await readSelected(spec.workspace);
    results.testRawStream = {
        code: rawStreamDone.code,
        record: afterRawStream?.latest ? await readRec(afterRawStream.latest.recordPath) : null,
        markdown: rawSelected ? fmtContext(rawSelected.record, { reason: rawSelected.reason }) : '',
    };

    // 7e4. Test task with mid-test Swift Testing crash (started without finished): records failed === 1 under targetName
    process.env.MOCK_XB_MODE = 'crash-test-stream';
    const crashStreamTask = provider.provideTasks().find((t) => t.name === 'Test');
    const crashStreamDone = await runTask(crashStreamTask);
    const afterCrashStream = await readLatest(spec.workspace);
    results.testCrashStream = {
        code: crashStreamDone.code,
        record: afterCrashStream?.latest ? await readRec(afterCrashStream.latest.recordPath) : null,
    };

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

    // 7k. Producer->consumer Journey 1: failed launch -> clean Simulator launch + Stop Debugging -> 'passed', clears lastFailure
    stateMap.set('buildTaskConfig', baseConfig);
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const j1FailTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j1FailTask, () => {
        setTimeout(() => {
            provider.markActiveLaunchFailed();
            provider.killConsoleProcess();
        }, 80);
    });
    const j1AfterFail = await readLatest(spec.workspace);
    const j1PassTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const j1PassDone = await runTask(j1PassTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            obs.onClientMessage({ type: 'request', command: 'disconnect' });
            obs.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 9 } });
            obs.onSessionEnd();
            handle.killConsoleProcess();
        }, 80);
    });
    const j1AfterPass = await readLatest(spec.workspace);
    const j1Selected = await readSelected(spec.workspace);
    results.journeyCleanStop = {
        hadFailureBefore: j1AfterFail?.lastFailure?.kind === 'launch',
        code: j1PassDone.code,
        record: j1AfterPass?.latest ? await readRec(j1AfterPass.latest.recordPath) : null,
        lastFailure: j1AfterPass?.lastFailure,
        selectedReason: j1Selected?.reason,
        markdown: j1Selected ? fmtContext(j1Selected.record, { reason: j1Selected.reason }) : '',
    };

    // 7l. Producer->consumer Journey 2: paused-at-crash immediately flushed + first-crash-wins + Stop Debugging -> 'failed'
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    let j2PausedSelected;
    let j2PausedMarkdown = '';
    const j2Task = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const j2Done = await runTask(j2Task, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        handle.markRunning();
        setTimeout(async () => {
            obs.onStopped({ reason: 'breakpoint', description: 'Fatal error: boom' });
            obs.onStopped({ reason: 'exception', description: 'EXC_BREAKPOINT (follow-on)' });
            await new Promise((r) => setTimeout(r, 80));
            j2PausedSelected = await readSelected(spec.workspace);
            j2PausedMarkdown = j2PausedSelected ? fmtContext(j2PausedSelected.record, { reason: j2PausedSelected.reason }) : '';
            obs.onClientMessage({ type: 'request', command: 'disconnect' });
            obs.onSessionEnd();
            handle.killConsoleProcess();
        }, 80);
    });
    const j2After = await readLatest(spec.workspace);
    const j2Selected = await readSelected(spec.workspace);
    results.journeyCrash = {
        pausedReason: j2PausedSelected?.reason,
        pausedStatus: j2PausedSelected?.record?.status,
        pausedMarkdown: j2PausedMarkdown,
        code: j2Done.code,
        record: j2After?.latest ? await readRec(j2After.latest.recordPath) : null,
        lastFailureId: j2After?.lastFailure?.id,
        selectedReason: j2Selected?.reason,
        markdown: j2Selected ? fmtContext(j2Selected.record, { reason: j2Selected.reason }) : '',
    };

    // 7m. Journey 3a & 3b: simctl-exit-0 race where DAP exited(1) or OOM terminated arrives 40 ms AFTER console exits 0
    process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
    const j3aTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j3aTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            obs.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 1 } });
            obs.onAdapterMessage({ type: 'event', event: 'terminated' });
        }, 90);
    });
    const j3aAfter = await readLatest(spec.workspace);
    const j3bTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j3bTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            obs.onAdapterMessage({ type: 'event', event: 'terminated' });
        }, 90);
    });
    const j3bAfter = await readLatest(spec.workspace);
    results.journeySimctlRace = {
        exit1Rec: j3aAfter?.latest ? await readRec(j3aAfter.latest.recordPath) : null,
        oomRec: j3bAfter?.latest ? await readRec(j3bAfter.latest.recordPath) : null,
    };

    // 7n. Journey 3c: unclaimed attachActiveLaunch has no 500 ms stall; closed console keeps isSuperseded() === false until a newer launch starts
    process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
    const j3cStart = Date.now();
    let j3cFirstHandle;
    const j3cTask1 = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j3cTask1, () => {
        j3cFirstHandle = provider.attachActiveLaunch(); // intentionally NOT armed
    });
    const j3cElapsedMs = Date.now() - j3cStart;
    const firstIsCurrentAfterOwnClose = j3cFirstHandle.isCurrent();
    const firstIsSupersededAfterOwnClose = j3cFirstHandle.isSuperseded();
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const j3cTask2 = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    let firstIsCurrentDuringSecond;
    let firstIsSupersededDuringSecond;
    await runTask(j3cTask2, (terminal) => {
        firstIsCurrentDuringSecond = j3cFirstHandle.isCurrent();
        firstIsSupersededDuringSecond = j3cFirstHandle.isSuperseded();
        setTimeout(() => terminal.close(), 50);
    });
    results.journeyUnclaimedAndSuperseded = {
        unclaimedElapsedMs: j3cElapsedMs,
        firstIsCurrentAfterOwnClose,
        firstIsSupersededAfterOwnClose,
        firstIsCurrentDuringSecond,
        firstIsSupersededDuringSecond,
    };

    // 7o. Journey 3d: terminal.close() sets stopping synchronously before SIGTERM so pre-close DAP teardown signals cannot poison the launch
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    let j3dObs;
    let j3dCloseStart = 0;
    const j3dTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j3dTask, (terminal) => {
        const handle = provider.attachActiveLaunch();
        j3dObs = attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            j3dCloseStart = Date.now();
            terminal.close();
            // Fire synchronously on the next line (guaranteed before async child 'close') to prove onBeforeClose set entry.stopping before SIGTERM.
            j3dObs.onStopped({ reason: 'exception', description: 'signal SIGTERM' });
            j3dObs.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 9 } });
            j3dObs.onSessionEnd();
        }, 60);
    });
    const j3dElapsedMs = Date.now() - j3dCloseStart;
    const j3dAfter = await readLatest(spec.workspace);
    results.journeyTerminalClose = {
        elapsedMs: j3dElapsedMs,
        record: j3dAfter?.latest ? await readRec(j3dAfter.latest.recordPath) : null,
    };

    // 7p. Journey 3e: markTerminalStopping + killConsoleProcess after abnormal exit on exit-143 pipeline -> VS Code code 0, record 'failed'
    process.env.MOCK_XCRUN_MODE = 'launch-stop-nonzero';
    const j3eTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const j3eDone = await runTask(j3eTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            obs.onSessionEnd(); // unexpected termination (no userStopped, no exited(0))
            handle.markTerminalStopping();
            handle.killConsoleProcess();
        }, 60);
    });
    const j3eAfter = await readLatest(spec.workspace);
    results.journeyTerminalZeroOnAbnormal = {
        code: j3eDone.code,
        record: j3eAfter?.latest ? await readRec(j3eAfter.latest.recordPath) : null,
    };

    // 7q. Journey 4 & 6: failed attach response -> 'failed'; pre-running stop + late markCrashed('signal SIGTERM') -> 'cancelled' preserving lastFailure
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const j6Task = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j6Task, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        setTimeout(() => {
            obs.onAdapterMessage({ type: 'response', command: 'attach', success: false, message: 'attach refused' });
            obs.onClientMessage({ type: 'request', command: 'disconnect' });
            obs.onSessionEnd();
            handle.killConsoleProcess();
        }, 60);
    });
    const j6After = await readLatest(spec.workspace);

    const j4Task = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(j4Task, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        setTimeout(() => {
            provider.markActiveLaunchStopping();
            obs.onStopped({ reason: 'exception', description: 'signal SIGTERM' });
            handle.killConsoleProcess();
        }, 60);
    });
    const j4After = await readLatest(spec.workspace);
    results.journeyAttachFailAndPreRunningCancel = {
        attachFailRec: j6After?.latest ? await readRec(j6After.latest.recordPath) : null,
        preCancelRec: j4After?.latest ? await readRec(j4After.latest.recordPath) : null,
        lastFailureAfterPreCancel: j4After?.lastFailure?.id,
    };

    // 7r. Journey 5: provider.cancelActiveRuns() (deactivate path) on (a) running clean, (b) crashed, (c) pre-running launches
    const runDeactivateCase = async (setupFn) => {
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        const task = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
        const term = await task.execution.callback();
        term.open();
        await new Promise((r) => setTimeout(r, 80));
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        setupFn(handle, obs);
        provider.markActiveLaunchStopping();
        obs.onSessionEnd({ cancelled: true });
        await provider.cancelActiveRuns();
        const after = await readLatest(spec.workspace);
        return {
            record: after?.latest ? await readRec(after.latest.recordPath) : null,
            activeLaunchCleared: provider.attachActiveLaunch() === undefined,
        };
    };
    results.journeyDeactivate = {
        runningClean: await runDeactivateCase((handle) => { handle.markRunning(); }),
        crashed: await runDeactivateCase((handle, obs) => {
            handle.markRunning();
            obs.onStopped({ reason: 'breakpoint', description: 'Fatal error: before close' });
        }),
        preRunning: await runDeactivateCase(() => {}),
    };

    // 7s. TaskTerminal.silenceExit() called DURING async onClose wait silences VS Code close code to 0 while onClose sees cancelled: false
    let midCloseInfo;
    let midTerm;
    midTerm = new TaskTerminal('exit 42', spec.workspace, {
        onClose: async (code, info) => {
            midCloseInfo = { code, cancelled: info.cancelled };
            await new Promise((r) => setTimeout(r, 20));
            midTerm.silenceExit();
        },
    });
    const midTermCode = await new Promise((resolve) => {
        midTerm.onDidClose((code) => resolve(code));
        midTerm.open();
    });
    results.midCloseSilence = { code: midTermCode, onCloseInfo: midCloseInfo };

    // 7s2. TaskTerminal.killAndWait() during bracket.ready wait prevents spawn after ready resolves and still releases bracket.end()
    const bracketSentinel = path.join(spec.workspace, '.should-not-spawn-bracket');
    let releaseBracketReady;
    const bracketReady = new Promise((r) => { releaseBracketReady = r; });
    let bracketEnded = false;
    let bracketCloseInfo;
    const bracketTerm = new TaskTerminal(`touch ${JSON.stringify(bracketSentinel)}`, spec.workspace, {
        activity: {
            begin: () => ({
                ready: bracketReady,
                end: () => { bracketEnded = true; },
            }),
        },
        onClose: (code, info) => {
            bracketCloseInfo = { code, cancelled: info.cancelled };
        },
    });
    const bracketTermClosed = new Promise((resolve) => {
        bracketTerm.onDidClose((code) => resolve(code));
    });
    bracketTerm.open();
    await bracketTerm.killAndWait();
    releaseBracketReady();
    const bracketTermCode = await bracketTermClosed;
    await new Promise((r) => setTimeout(r, 40));
    results.killDuringBracketReady = {
        code: bracketTermCode,
        onCloseInfo: bracketCloseInfo,
        bracketEnded,
        spawned: fs.existsSync(bracketSentinel),
    };

    // 7s3. TaskTerminal.killAndWait() before open() skips activity.begin() and spawns nothing
    const preOpenSentinel = path.join(spec.workspace, '.should-not-spawn-preopen');
    let preOpenBeginCalls = 0;
    let preOpenCloseInfo;
    const preOpenTerm = new TaskTerminal(`touch ${JSON.stringify(preOpenSentinel)}`, spec.workspace, {
        activity: {
            begin: () => {
                preOpenBeginCalls += 1;
                return { ready: Promise.resolve(), end: () => {} };
            },
        },
        onClose: (code, info) => {
            preOpenCloseInfo = { code, cancelled: info.cancelled };
        },
    });
    await preOpenTerm.killAndWait();
    const preOpenCode = await new Promise((resolve) => {
        preOpenTerm.onDidClose((code) => resolve(code));
        preOpenTerm.open();
    });
    await new Promise((r) => setTimeout(r, 40));
    results.killBeforeOpen = {
        code: preOpenCode,
        onCloseInfo: preOpenCloseInfo,
        beginCalls: preOpenBeginCalls,
        spawned: fs.existsSync(preOpenSentinel),
    };

    // 7t. markRunning() + markTerminalStopping() + killConsoleProcess() WITHOUT prior onSessionEnd() -> VS Code code 0, Run Record 'failed' (never 'passed')
    process.env.MOCK_XCRUN_MODE = 'launch-stop-nonzero';
    const orderFailTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    const orderFailDone = await runTask(orderFailTask, () => {
        const handle = provider.attachActiveLaunch();
        attachWire(handle);
        handle.markRunning();
        setTimeout(() => {
            handle.markTerminalStopping();
            handle.killConsoleProcess();
        }, 60);
    });
    const orderFailAfter = await readLatest(spec.workspace);
    results.silenceBeforeSessionEnd = {
        code: orderFailDone.code,
        record: orderFailAfter?.latest ? await readRec(orderFailAfter.latest.recordPath) : null,
        lastFailureId: orderFailAfter?.lastFailure?.id,
    };

    // 7u. Production-wired failed attach & configurationDone + teardown disconnect WITHOUT onAttachFailed wired -> 'failed' (not 'cancelled')
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const noCbFailTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(noCbFailTask, () => {
        const handle = provider.attachActiveLaunch();
        handle.arm();
        const obs = makeAttachObserver({
            onUserStop: () => handle.markUserStop(),
            onSessionEnd: (state) => handle.markSessionEnded(state),
        });
        setTimeout(() => {
            obs.onAdapterMessage({ type: 'response', command: 'configurationDone', success: false, message: 'handshake failed' });
            obs.onClientMessage({ type: 'request', command: 'disconnect' });
            obs.onSessionEnd();
            handle.killConsoleProcess();
        }, 60);
    });
    const noCbFailAfter = await readLatest(spec.workspace);
    results.handshakeFailNoAttachCb = {
        record: noCbFailAfter?.latest ? await readRec(noCbFailAfter.latest.recordPath) : null,
        lastFailureId: noCbFailAfter?.lastFailure?.id,
    };

    // 7v. Pre-running cancel + late markRunning / markAttachFailed / markActiveLaunchFailed / markSessionEnded(attachFailed) -> 'cancelled', preserves lastFailure
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const cancelGuardTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(cancelGuardTask, () => {
        const handle = provider.attachActiveLaunch();
        attachWire(handle);
        setTimeout(() => {
            provider.markActiveLaunchStopping();
            handle.markRunning();
            handle.markAttachFailed('late attach fail');
            provider.markActiveLaunchFailed(1);
            handle.markSessionEnded({ userStopped: true, attachFailed: true });
            handle.killConsoleProcess();
        }, 60);
    });
    const cancelGuardAfter = await readLatest(spec.workspace);
    results.cancelSiblingGuards = {
        record: cancelGuardAfter?.latest ? await readRec(cancelGuardAfter.latest.recordPath) : null,
        lastFailureId: cancelGuardAfter?.lastFailure?.id,
    };

    // 7w. DAP process event via onPid -> ActiveLaunchAttachHandle.setPid persists record.launch.pid end-to-end
    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const pidTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(pidTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        setTimeout(() => {
            obs.onAdapterMessage({ type: 'event', event: 'process', body: { systemProcessId: 9876 } });
            handle.markRunning();
            obs.onClientMessage({ type: 'request', command: 'disconnect' });
            obs.onSessionEnd();
            handle.killConsoleProcess();
        }, 60);
    });
    const pidAfter = await readLatest(spec.workspace);
    results.dapPidEndToEnd = {
        record: pidAfter?.latest ? await readRec(pidAfter.latest.recordPath) : null,
    };

    // 7x. expectsDebuggerAttach: (a) pre-attach exit 0 -> failed:1; (b) pre-attach cancel -> cancelled;
    // (c) fast clean DAP exited(0) before markRunning -> passed:0; (d) manual task (no flag) exit 0 -> passed:0
    process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
    const expFailTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim', expectsDebuggerAttach: true });
    await runTask(expFailTask);
    const expFailAfter = await readLatest(spec.workspace);

    process.env.MOCK_XCRUN_MODE = 'launch-sleep';
    const expCancelTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim', expectsDebuggerAttach: true });
    await runTask(expCancelTask, () => {
        setTimeout(() => {
            provider.markActiveLaunchStopping();
            provider.killConsoleProcess();
        }, 50);
    });
    const expCancelAfter = await readLatest(spec.workspace);

    process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
    const expCleanDapTask = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim', expectsDebuggerAttach: true });
    await runTask(expCleanDapTask, () => {
        const handle = provider.attachActiveLaunch();
        const obs = attachWire(handle);
        // Fast clean DAP exited(0) without markRunning() ever being called
        obs.onAdapterMessage({ type: 'event', event: 'exited', body: { exitCode: 0 } });
        obs.onAdapterMessage({ type: 'event', event: 'terminated' });
    });
    const expCleanDapAfter = await readLatest(spec.workspace);

    process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
    const manualExit0Task = provider.createRunAndDebugTask(baseConfig, folder, { bundleId: 'com.example.sim' });
    await runTask(manualExit0Task);
    const manualExit0After = await readLatest(spec.workspace);

    results.expectsAttachCases = {
        preAttachExit0: expFailAfter?.latest ? await readRec(expFailAfter.latest.recordPath) : null,
        preAttachCancel: expCancelAfter?.latest ? await readRec(expCancelAfter.latest.recordPath) : null,
        fastCleanDapExit0: expCleanDapAfter?.latest ? await readRec(expCleanDapAfter.latest.recordPath) : null,
        manualExit0: manualExit0After?.latest ? await readRec(manualExit0After.latest.recordPath) : null,
    };

    // 7x. Manual physical-device `Run and Debug` auto-detects running from devicectl output (passing on manual close),
    //     stays cancelled if closed before launch, and does NOT auto-detect when expectsDebuggerAttach: true (--start-stopped).
    const manualDevConfig = {
        ...baseConfig,
        simulatorDevice: 'My iPhone',
        simulatorUdid: '00008110-0000000000000000',
        deviceIdentifier: '11111111-2222-3333-4444-555555555555',
        isPhysicalDevice: true,
        destinationType: 'device',
    };
    // Seed a prior failed launch so we also confirm manual physical-device close clears lastFailure (and pre-launch cancel preserves it).
    process.env.MOCK_XCRUN_MODE = 'launch-fail-42';
    await runTask(provider.createRunAndDebugTask(manualDevConfig, folder, { bundleId: 'com.example.dev' }));
    const devSeedIdx = await readLatest(spec.workspace);
    const devPriorFailId = devSeedIdx?.lastFailure?.id;

    // 7x-1: Manual device launch closed BEFORE devicectl confirms launch -> 'cancelled', preserves prior lastFailure
    process.env.MOCK_XCRUN_MODE = 'devicectl-prelaunch';
    await runTask(provider.createRunAndDebugTask(manualDevConfig, folder, { bundleId: 'com.example.dev' }), (term) => {
        setTimeout(() => term.close(), 120);
    });
    const devPreCancelIdx = await readLatest(spec.workspace);

    // 7x-2: Build & Run physical device (`expectsDebuggerAttach: true`) closed BEFORE markRunning() even after devicectl prints Launched -> 'cancelled'
    process.env.MOCK_XCRUN_MODE = 'devicectl-launched';
    await runTask(provider.createPhysicalDebugTask(manualDevConfig, folder, { bundleId: 'com.example.dev', expectsDebuggerAttach: true }), (term) => {
        setTimeout(() => term.close(), 180);
    });
    const devAttachCancelIdx = await readLatest(spec.workspace);

    // 7x-3: Manual device launch (`!expectsDebuggerAttach`) after devicectl prints chunk-split Launched confirmation, then user closes tab -> 'passed', clears lastFailure
    process.env.MOCK_XCRUN_MODE = 'devicectl-launched';
    await runTask(provider.createRunAndDebugTask(manualDevConfig, folder, { bundleId: 'com.example.dev' }), (term) => {
        setTimeout(() => term.close(), 180);
    });
    const devManualPassIdx = await readLatest(spec.workspace);

    results.manualDeviceLaunch = {
        priorFailId: devPriorFailId,
        preCancelStatus: devPreCancelIdx?.latest?.status,
        preCancelPreservedFail: devPreCancelIdx?.lastFailure?.id === devPriorFailId,
        attachCancelStatus: devAttachCancelIdx?.latest?.status,
        attachCancelPreservedFail: devAttachCancelIdx?.lastFailure?.id === devPriorFailId,
        manualPassStatus: devManualPassIdx?.latest?.status,
        manualPassExitCode: devManualPassIdx?.latest?.exitCode,
        manualPassClearedFail: devManualPassIdx?.lastFailure === undefined,
    };

    // Verify no transient vsxcode-build-result-* or vsxcode-test-stream-* dirs were leaked in tmpdir by this child
    const tmpEntries = fs.readdirSync(fs.realpathSync.native(os.tmpdir()));
    results.leftover = tmpEntries.filter((n) => n.startsWith(TRANSIENT_RESULT_PREFIX));
    results.leftoverStreams = tmpEntries.filter((n) => n.startsWith('vsxcode-test-stream-'));
    results.boundaryWarnings = providerLogs.filter((m) => m.includes('outside transient temp boundary'));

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
if (mode === 'raw-stream-test') {
    if (streamPath && process.env.MOCK_RAW_STREAM_FILE) {
        fs.writeFileSync(streamPath, fs.readFileSync(process.env.MOCK_RAW_STREAM_FILE));
    }
    console.log('** TEST FAILED **');
    process.exit(65);
}
if (mode === 'crash-test-stream') {
    if (streamPath) {
        const startedEv = JSON.stringify({
            name: { _value: 'testStarted' },
            structuredPayload: { testIdentifier: { identifier: { _value: 'Suite/crashedMidTest()' } } }
        });
        fs.appendFileSync(streamPath, startedEv + '\\n');
    }
    console.log('** TEST FAILED **');
    process.exit(65);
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
if (mode === 'launch-exit-0-fast') {
    console.log('App exited cleanly from simctl perspective');
    setTimeout(() => process.exit(0), 40);
    return;
}
if (mode === 'launch-fail-42') {
    console.error('Device is locked');
    process.exit(42);
}
if (mode === 'devicectl-prelaunch') {
    console.log('Acquiring tunnel connection to device...');
    setTimeout(() => process.exit(0), 5000);
    return;
}
if (mode === 'devicectl-launched') {
    process.stdout.write('Launched application with ');
    setTimeout(() => {
        process.stdout.write('com.example.dev bundle identifier.\\n');
    }, 20);
    setTimeout(() => process.exit(0), 5000);
    return;
}
process.exit(Number(process.env.MOCK_XCRUN_EXIT || '0'));
`, { mode: 0o755 });

    const rawStreamFixture = path.join(__dirname, 'fixtures', 'testing-view', 'runs', 'raw.stream');
    const expectedRawFailLine = 16;

    const child = spawnSync(process.execPath, [__filename, '--task-provider-child', JSON.stringify({ workspace })], {
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, HOME: fakeHome, TMPDIR: fakeTmp, PATH: `${fakeBin}:${process.env.PATH}`, MOCK_RAW_STREAM_FILE: rawStreamFixture },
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
        && r.testStream.record.test.tests.some((t) => t.id === 'My App Tests/SwiftSuite/check()')
        && r.testStream.bundlesAfterPassTest.length === 1 && r.testStream.bundlesAfterPassTest[0].startsWith('Test-MyApp-'),
        'Test task unifies XCTest console + Swift Testing stream without double-counting and keeps .xcresult in DerivedData/Logs/Test',
        `passed=${r.testStream.record?.test?.passed}, bundles=${r.testStream.bundlesAfterPassTest.join(', ')}`);
    report(r.testCompileFail.code === 65 && r.testCompileFail.record?.kind === 'test' && r.testCompileFail.record.status === 'failed'
        && (r.testCompileFail.record.test.buildErrors?.length ?? 0) === 1
        && r.testCompileFail.record.test.buildErrors[0].line === 12
        && r.testCompileFail.bundlesAfterFailTest.length === 2,
        'compile-failing Test task extracts buildErrors and keeps its .xcresult intact in DerivedData/Logs/Test',
        `errors=${r.testCompileFail.record?.test?.buildErrors?.length}, bundles=${r.testCompileFail.bundlesAfterFailTest.length}`);
    const rawFailRec = r.testRawStream.record?.test?.failures?.find((f) => f.id === 'ProbeTests/failsThenWaits()');
    report(
        r.testRawStream.code === 65 && r.testRawStream.record?.status === 'failed'
            && rawFailRec?.messages?.length === 1
            && rawFailRec.messages[0].text !== 'Test failed'
            && rawFailRec.messages[0].file?.endsWith('RawTests.swift')
            && rawFailRec.messages[0].line === expectedRawFailLine
            && r.testRawStream.markdown.includes(`RawTests.swift:${expectedRawFailLine}`),
        'Test task with real raw.stream preserves failsThenWaits() issue-before-finished file, 1-based line, and Copy Failure Context',
        JSON.stringify(rawFailRec)
    );
    const crashTestRec = r.testCrashStream.record?.test;
    report(
        r.testCrashStream.code === 65 && r.testCrashStream.record?.status === 'failed'
            && crashTestRec?.failed === 1
            && crashTestRec.failures?.[0]?.id === 'My App Tests/Suite/crashedMidTest()'
            && /did not finish/.test(crashTestRec.failures?.[0]?.messages?.[0]?.text || ''),
        'Test task records mid-test Swift Testing crash (started without finished) as failed under targetName',
        JSON.stringify(crashTestRec)
    );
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
    report(Array.isArray(r.leftover) && r.leftover.length === 0
        && Array.isArray(r.leftoverStreams) && r.leftoverStreams.length === 0
        && Array.isArray(r.boundaryWarnings) && r.boundaryWarnings.length === 0,
        'all task provider transient .xcresult and test-stream temp directories were cleaned up with no boundary warnings',
        `bundles=${(r.leftover || []).length}, streams=${(r.leftoverStreams || []).length}, warnings=${(r.boundaryWarnings || []).length}`);
    report(
        r.journeyCleanStop.hadFailureBefore === true
            && r.journeyCleanStop.code === 0
            && r.journeyCleanStop.record?.status === 'passed' && r.journeyCleanStop.record?.exitCode === 0
            && r.journeyCleanStop.lastFailure === undefined
            && r.journeyCleanStop.selectedReason === 'latest'
            && r.journeyCleanStop.markdown.startsWith('## VSXcode Latest run — App Launch'),
        'Journey 1: clean Simulator stop after running records passed, clears lastFailure, and Copy Failure Context shows Latest run',
        `status=${r.journeyCleanStop.record?.status}, reason=${r.journeyCleanStop.selectedReason}`
    );
    report(
        r.journeyCrash.pausedReason === 'failure' && r.journeyCrash.pausedStatus === 'running'
            && r.journeyCrash.pausedMarkdown.includes('- Crash: Fatal error: boom')
            && r.journeyCrash.record?.status === 'failed' && r.journeyCrash.record?.exitCode === 1
            && r.journeyCrash.record?.launch?.crashReason === 'Fatal error: boom'
            && r.journeyCrash.lastFailureId === r.journeyCrash.record?.id
            && r.journeyCrash.selectedReason === 'failure'
            && r.journeyCrash.markdown.includes('- Crash: Fatal error: boom'),
        'Journey 2: crashed Simulator launch flushes immediately while paused, keeps first crash reason, and records failed after Stop Debugging',
        `paused=${r.journeyCrash.pausedStatus}:${r.journeyCrash.pausedReason}, final=${r.journeyCrash.record?.status}:${r.journeyCrash.record?.launch?.crashReason}`
    );
    report(
        r.journeySimctlRace.exit1Rec?.status === 'failed' && r.journeySimctlRace.exit1Rec?.exitCode === 1
            && r.journeySimctlRace.oomRec?.status === 'failed' && r.journeySimctlRace.oomRec?.exitCode === 1,
        'Journey 3a/3b: simctl exit 0 waits for armed attach observer so delayed exited(1) and OOM terminated still record failed',
        `exit1=${r.journeySimctlRace.exit1Rec?.status}:${r.journeySimctlRace.exit1Rec?.exitCode}, oom=${r.journeySimctlRace.oomRec?.status}`
    );
    report(
        r.journeyUnclaimedAndSuperseded.unclaimedElapsedMs < 350
            && r.journeyUnclaimedAndSuperseded.firstIsCurrentAfterOwnClose === false
            && r.journeyUnclaimedAndSuperseded.firstIsSupersededAfterOwnClose === false
            && r.journeyUnclaimedAndSuperseded.firstIsCurrentDuringSecond === false
            && r.journeyUnclaimedAndSuperseded.firstIsSupersededDuringSecond === true,
        'Journey 3c: unclaimed attachActiveLaunch incurs no 500 ms stall; closed console stays unsuperseded until a newer launch starts',
        `elapsed=${r.journeyUnclaimedAndSuperseded.unclaimedElapsedMs}ms`
    );
    report(
        r.journeyTerminalClose.elapsedMs < 350
            && r.journeyTerminalClose.record?.status === 'passed'
            && r.journeyTerminalClose.record?.launch?.crashReason === undefined,
        'Journey 3d: terminal.close() sets stopping synchronously before SIGTERM so pre-close DAP teardown signals cannot poison the launch',
        `elapsed=${r.journeyTerminalClose.elapsedMs}ms, status=${r.journeyTerminalClose.record?.status}`
    );
    report(
        r.journeyTerminalZeroOnAbnormal.code === 0
            && r.journeyTerminalZeroOnAbnormal.record?.status === 'failed',
        'Journey 3e: markTerminalStopping + killConsoleProcess keeps VS Code exit code 0 while preserving failed Run Record',
        `vsCodeExit=${r.journeyTerminalZeroOnAbnormal.code}, status=${r.journeyTerminalZeroOnAbnormal.record?.status}`
    );
    report(
        r.journeyAttachFailAndPreRunningCancel.attachFailRec?.status === 'failed'
            && r.journeyAttachFailAndPreRunningCancel.attachFailRec?.exitCode === 1
            && r.journeyAttachFailAndPreRunningCancel.preCancelRec?.status === 'cancelled'
            && r.journeyAttachFailAndPreRunningCancel.preCancelRec?.launch?.crashReason === undefined
            && r.journeyAttachFailAndPreRunningCancel.lastFailureAfterPreCancel === r.journeyAttachFailAndPreRunningCancel.attachFailRec?.id,
        'Journey 4 & 6: failed attach records failed; pre-running stop ignores teardown SIGTERM and preserves prior lastFailure',
        `attachFail=${r.journeyAttachFailAndPreRunningCancel.attachFailRec?.status}, preCancel=${r.journeyAttachFailAndPreRunningCancel.preCancelRec?.status}`
    );
    report(
        r.journeyDeactivate.runningClean.record?.status === 'passed' && r.journeyDeactivate.runningClean.activeLaunchCleared
            && r.journeyDeactivate.crashed.record?.status === 'failed'
            && r.journeyDeactivate.crashed.record?.launch?.crashReason === 'Fatal error: before close'
            && r.journeyDeactivate.crashed.activeLaunchCleared
            && r.journeyDeactivate.preRunning.record?.status === 'cancelled' && r.journeyDeactivate.preRunning.activeLaunchCleared,
        'Journey 5: cancelActiveRuns() finalizes running->passed, crashed->failed(crashReason), pre-running->cancelled and clears activeLaunch',
        `clean=${r.journeyDeactivate.runningClean.record?.status}, crashed=${r.journeyDeactivate.crashed.record?.status}, pre=${r.journeyDeactivate.preRunning.record?.status}`
    );
    report(
        r.midCloseSilence.code === 0 && r.midCloseSilence.onCloseInfo?.code === 42 && r.midCloseSilence.onCloseInfo?.cancelled === false,
        'TaskTerminal.silenceExit() during async onClose wait silences VS Code close code to 0 while keeping onClose cancelled=false',
        JSON.stringify(r.midCloseSilence)
    );
    report(
        r.killDuringBracketReady.code === 0 && r.killDuringBracketReady.onCloseInfo?.cancelled === true
            && r.killDuringBracketReady.bracketEnded && !r.killDuringBracketReady.spawned,
        'TaskTerminal.killAndWait() during bracket.ready wait prevents spawning after ready resolves and releases bracket.end()',
        JSON.stringify(r.killDuringBracketReady)
    );
    report(
        r.killBeforeOpen.code === 0 && r.killBeforeOpen.onCloseInfo?.cancelled === true
            && r.killBeforeOpen.beginCalls === 0 && !r.killBeforeOpen.spawned,
        'TaskTerminal.killAndWait() before open() skips activity.begin() and spawns no child process',
        JSON.stringify(r.killBeforeOpen)
    );
    report(
        r.silenceBeforeSessionEnd.code === 0
            && r.silenceBeforeSessionEnd.record?.status === 'failed'
            && r.silenceBeforeSessionEnd.lastFailureId === r.silenceBeforeSessionEnd.record?.id,
        'markRunning + markTerminalStopping + killConsoleProcess without prior onSessionEnd keeps VS Code exit 0 and records failed',
        `code=${r.silenceBeforeSessionEnd.code}, status=${r.silenceBeforeSessionEnd.record?.status}`
    );
    report(
        r.handshakeFailNoAttachCb.record?.status === 'failed'
            && r.handshakeFailNoAttachCb.lastFailureId === r.handshakeFailNoAttachCb.record?.id,
        'failed DAP configurationDone + teardown disconnect with onUserStop wired (no onAttachFailed) records failed',
        `status=${r.handshakeFailNoAttachCb.record?.status}`
    );
    report(
        r.cancelSiblingGuards.record?.status === 'cancelled'
            && r.cancelSiblingGuards.lastFailureId === r.handshakeFailNoAttachCb.record?.id,
        'pre-running stop ignores late markRunning/markAttachFailed/markActiveLaunchFailed/attachFailed and preserves prior lastFailure',
        `status=${r.cancelSiblingGuards.record?.status}, lastFailure=${r.cancelSiblingGuards.lastFailureId}`
    );
    report(
        r.dapPidEndToEnd.record?.status === 'passed' && r.dapPidEndToEnd.record?.launch?.pid === 9876,
        'createDapAttachObserver process event -> ActiveLaunchAttachHandle.setPid persists launch.pid end-to-end',
        `status=${r.dapPidEndToEnd.record?.status}, pid=${r.dapPidEndToEnd.record?.launch?.pid}`
    );
    report(
        r.expectsAttachCases.preAttachExit0?.status === 'failed' && r.expectsAttachCases.preAttachExit0?.exitCode === 1
            && r.expectsAttachCases.preAttachCancel?.status === 'cancelled'
            && r.expectsAttachCases.fastCleanDapExit0?.status === 'passed' && r.expectsAttachCases.fastCleanDapExit0?.exitCode === 0
            && r.expectsAttachCases.manualExit0?.status === 'passed' && r.expectsAttachCases.manualExit0?.exitCode === 0,
        'expectsDebuggerAttach fails pre-attach exit 0, cancels on pre-attach stop, passes on fast DAP exited(0), and leaves manual task unchanged',
        JSON.stringify({
            exit0: r.expectsAttachCases.preAttachExit0?.status,
            cancel: r.expectsAttachCases.preAttachCancel?.status,
            fastDap: r.expectsAttachCases.fastCleanDapExit0?.status,
            manual: r.expectsAttachCases.manualExit0?.status,
        })
    );
    report(
        r.manualDeviceLaunch.preCancelStatus === 'cancelled'
            && r.manualDeviceLaunch.preCancelPreservedFail
            && r.manualDeviceLaunch.attachCancelStatus === 'cancelled'
            && r.manualDeviceLaunch.attachCancelPreservedFail
            && r.manualDeviceLaunch.manualPassStatus === 'passed'
            && r.manualDeviceLaunch.manualPassExitCode === 0
            && r.manualDeviceLaunch.manualPassClearedFail,
        'manual physical-device Run and Debug marks running on devicectl launch output (passing on manual close), cancels pre-launch, and leaves expectsDebuggerAttach unaffected',
        JSON.stringify(r.manualDeviceLaunch)
    );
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

    const countProcessesByMarker = (marker) => {
        const res = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' });
        if (res.status !== 0 || !res.stdout) { return 0; }
        return res.stdout.split('\n').filter(Boolean).map(Number).filter((id) => id !== process.pid && id !== process.ppid).length;
    };

    // 8e. Run profile deactivate({ asHost: true }) mid-run: records 'cancelled', does not pollute lastFailure, kills detached child process group, cleans stream dir
    const runMarker8e = `vsxcode-tc-run-child-${process.pid}`;
    const steps8e = runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 200 },
        { kind: 'tests', run: ['VSXcodeCheckTests'], noWait: true, quietMs: 150 },
        { kind: 'wait', ms: 200, quietMs: 50 },
        { kind: 'deactivate', asHost: true, quietMs: 300 },
    ], {
        environment: env,
        languageClient: {
            testRunOutput: {
                lines: ["Test Case '-[VSXcodeCheckTests.KitTests testShout]' started."],
                ms: 5000,
                linesMs: 100,
                childMarker: runMarker8e,
                exitCode: 0,
            },
        },
    });
    const idx8e = await readLatestRunsIndex(ws, runsBase);
    const rec8e = idx8e?.latest ? await readRunRecord(idx8e.latest.recordPath) : undefined;
    const leftoverStream8e = fs.readdirSync(fakeTmp).filter((n) => n.startsWith('vsxcode-test-run-'));
    const orphaned8e = countProcessesByMarker(runMarker8e);
    const deactErrors8e = steps8e[3].events.filter((e) => e.type === 'rejection' || e.type === 'deactivate timeout');
    report(
        rec8e?.kind === 'test' && rec8e.status === 'cancelled'
            && idx8e?.lastFailure === undefined
            && orphaned8e === 0 && leftoverStream8e.length === 0 && deactErrors8e.length === 0,
        'Testing view Run deactivate({ asHost: true }) records cancelled without polluting lastFailure, kills process group, and removes stream dir',
        `status=${rec8e?.status}, lastFailure=${idx8e?.lastFailure?.id}, orphaned=${orphaned8e}, streams=${leftoverStream8e.length}, errors=${deactErrors8e.length}`
    );

    // 8f. Debug profile Phase 1 deactivate({ asHost: true }) mid-build: records 'cancelled', kills child group, cleans transient bundle, skips Phase 2
    const dbgMarker8f = `vsxcode-tc-dbg-child-${process.pid}`;
    const steps8f = runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 200 },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'], noWait: true, quietMs: 150 },
        { kind: 'wait', ms: 200, quietMs: 50 },
        { kind: 'deactivate', asHost: true, quietMs: 300 },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: { lines: ['Building phase 1...'], ms: 5000, childMarker: dbgMarker8f, exitCode: 0 },
        },
    });
    const idx8f = await readLatestRunsIndex(ws, runsBase);
    const rec8f = idx8f?.latest ? await readRunRecord(idx8f.latest.recordPath) : undefined;
    const leftoverBft8f = fs.readdirSync(fakeTmp).filter((n) => n.startsWith(TRANSIENT_RESULT_PREFIX));
    const orphaned8f = countProcessesByMarker(dbgMarker8f);
    const phase2Spawned8f = steps8f.flatMap((s) => s.events).some((e) => e.type === 'shell' && /\btest-without-building\b/.test(e.commandLine || ''));
    report(
        rec8f?.kind === 'test' && rec8f.status === 'cancelled'
            && idx8f?.lastFailure === undefined
            && orphaned8f === 0 && leftoverBft8f.length === 0 && !phase2Spawned8f,
        'Testing view Debug Phase 1 deactivate({ asHost: true }) records cancelled, kills child group, cleans transient bundle, and skips Phase 2',
        `status=${rec8f?.status}, lastFailure=${idx8f?.lastFailure?.id}, orphaned=${orphaned8f}, leftover=${leftoverBft8f.length}, phase2=${phase2Spawned8f}`
    );

    // 8g. Debug profile inter-phase (simctl boot hold, activeSpawns === 0, activeRuns === 1):
    // (a) Clean DerivedData sees isBusy === true and aborts; (b) deactivate({ asHost: true }) cancels cleanly and never spawns Phase 2 or creates stream dir.
    const simStatePath = path.join(tmpRoot, 'tc-sim-state.json');
    fs.writeFileSync(simStatePath, JSON.stringify({
        buildTaskConfig: {
            projectFile: 'VSXcodeCheck.xcodeproj',
            schemeName: 'VSXcodeCheckMain',
            targetName: 'VSXcodeCheckMain',
            productName: 'VSXcodeCheckMain',
            simulatorDevice: 'iPhone 16',
            simulatorUdid: '00000000-0000-0000-0000-000000000001',
            destinationType: 'simulator',
            devBundleId: false,
        },
    }));
    const plantedDdBuild = path.join(fakeHome, 'Library', 'Developer', 'VSCode', 'DerivedData', workspaceKey(ws), 'VSXcodeCheckMain', 'Build');
    fs.mkdirSync(plantedDdBuild, { recursive: true });
    const steps8g = runSteps({ root: ws, statePath: simStatePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 150 },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'], noWait: true, quietMs: 200 },
        { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', quietMs: 100 },
        { kind: 'deactivate', asHost: true, quietMs: 150 },
        { kind: 'wait', ms: 2100, quietMs: 100 },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: { lines: ['** TEST BUILD SUCCEEDED **'], exitCode: 0 },
            testRunOutput: { lines: ['** TEST EXECUTE SUCCEEDED **'], ms: 200, linesMs: 100, exitCode: 0 },
            interPhaseDelayMs: 2000,
            stubSimulatorUI: true,
        },
    });
    const allEvents8g = steps8g.flatMap((s) => s.events);
    const sawSimctlBoot8g = allEvents8g.some((e) => e.type === 'simctl boot');
    const busyNotice8g = steps8g[2].events.some((e) => e.type === 'notice' && /Cannot clean DerivedData while a build, test run, or debug session is active/.test(e.message || ''));
    const phase2Spawned8g = allEvents8g.some((e) => e.type === 'shell' && /\btest-without-building\b/.test(e.commandLine || ''));
    const leftoverStream8g = fs.readdirSync(fakeTmp).filter((n) => n.startsWith('vsxcode-test-run-'));
    const idx8g = await readLatestRunsIndex(ws, runsBase);
    const rec8g = idx8g?.latest ? await readRunRecord(idx8g.latest.recordPath) : undefined;
    report(
        sawSimctlBoot8g && busyNotice8g && fs.existsSync(plantedDdBuild),
        'XCTestController.isBusy stays true during Debug inter-phase gap and blocks Clean DerivedData',
        `simctlBoot=${sawSimctlBoot8g}, busyNotice=${busyNotice8g}, ddExists=${fs.existsSync(plantedDdBuild)}`
    );
    report(
        rec8g?.kind === 'test' && rec8g.status === 'cancelled'
            && idx8g?.lastFailure === undefined
            && !phase2Spawned8g && leftoverStream8g.length === 0,
        'Testing view Debug inter-phase deactivate({ asHost: true }) cancels cleanly without spawning Phase 2 or leaking stream dirs',
        `status=${rec8g?.status}, lastFailure=${idx8g?.lastFailure?.id}, phase2=${phase2Spawned8g}, streams=${leftoverStream8g.length}`
    );

    // 8h. Pre-cancelled token on Run and Debug spawns zero child processes and writes zero run records
    const jsonCountBefore8h = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length;
    const steps8h = runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 150 },
        { kind: 'tests', profile: 'Run', run: ['VSXcodeCheckTests'], preCancelled: true, quietMs: 100 },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'], preCancelled: true, quietMs: 100 },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: { lines: ['should not run'], exitCode: 0 },
            testRunOutput: { lines: ['should not run'], ms: 100, linesMs: 50, exitCode: 0 },
        },
    });
    const shells8h = [...steps8h[1].events, ...steps8h[2].events].filter((e) => e.type === 'shell' && /\bxcodebuild\b/.test(e.commandLine || ''));
    const jsonCountAfter8h = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'latest.json' && f !== 'workspace.json').length;
    report(
        shells8h.length === 0 && jsonCountAfter8h === jsonCountBefore8h,
        'pre-cancelled Run and Debug tokens spawn zero child processes and write zero run records',
        `shells=${shells8h.length}, newRecords=${jsonCountAfter8h - jsonCountBefore8h}`
    );

    // 8i. Debug profile Phase 2 runner/signing error (exit 65, 0 test failures, empty-of-errors stdout) reads xcresulttool diagnostics
    const steps8i = runSteps({ root: ws, statePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 150 },
        { kind: 'tests', profile: 'Debug', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended', quietMs: 200 },
    ], {
        environment: env,
        languageClient: {
            buildForTestingOutput: { lines: ['** TEST BUILD SUCCEEDED **'], exitCode: 0 },
            testRunOutput: { lines: ['** TEST EXECUTE FAILED **'], ms: 150, linesMs: 60, exitCode: 65, createBundle: true },
            xcresultJson: {
                status: 'failed',
                errorCount: 1,
                warningCount: 0,
                errors: [{ issueType: 'Test Runner Error', message: 'Runner launch failed on host', sourceURL: `${pathToFileURL(path.join(ws, 'Tests', 'KitTests.swift')).href}#StartingLineNumber=4` }],
                warnings: [],
            },
        },
    });
    const xcEvents8i = steps8i.flatMap((s) => s.events).filter((e) => e.type === 'xcresulttool');
    const idx8i = await readLatestRunsIndex(ws, runsBase);
    const rec8i = idx8i?.latest ? await readRunRecord(idx8i.latest.recordPath) : undefined;
    report(
        xcEvents8i.length === 1 && rec8i?.kind === 'test' && rec8i.status === 'failed'
            && rec8i.test.buildErrors?.length === 1
            && rec8i.test.buildErrors[0].message === 'Runner launch failed on host'
            && rec8i.test.buildErrors[0].issueType === 'Test Runner Error',
        'Testing view Debug Phase 2 runner error invokes xcresulttool and populates xcresult-only buildErrors',
        `xcCalls=${xcEvents8i.length}, buildErrors=${JSON.stringify(rec8i?.test?.buildErrors)}`
    );

    // 8j. Physical-device Run profile failure passes persistent -resultBundlePath under Logs/Test and reads xcresult-only diagnostics
    const devStatePath = path.join(tmpRoot, 'tc-dev-state.json');
    fs.writeFileSync(devStatePath, JSON.stringify({
        buildTaskConfig: {
            projectFile: 'VSXcodeCheck.xcodeproj',
            schemeName: 'VSXcodeCheckMain',
            targetName: 'VSXcodeCheckMain',
            productName: 'VSXcodeCheckMain',
            simulatorDevice: 'My iPhone',
            simulatorUdid: '00008130-0011223344556677',
            destinationType: 'device',
            devBundleId: false,
        },
    }));
    const steps8j = runSteps({ root: ws, statePath: devStatePath }, [
        { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists', quietMs: 150 },
        { kind: 'tests', profile: 'Run', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended', quietMs: 200 },
    ], {
        environment: env,
        languageClient: {
            testRunOutput: { lines: ['** TEST FAILED **'], ms: 150, linesMs: 60, exitCode: 65, createBundle: true },
            xcresultJson: {
                status: 'failed',
                errorCount: 1,
                warningCount: 0,
                errors: [{ issueType: 'Provisioning Error', message: 'Device profile expired', sourceURL: `${pathToFileURL(path.join(ws, 'Tests', 'KitTests.swift')).href}#StartingLineNumber=10` }],
                warnings: [],
            },
        },
    });
    const events8j = steps8j.flatMap((s) => s.events);
    const devShell8j = events8j.find((e) => e.type === 'shell' && /\bxcodebuild\b/.test(e.commandLine || ''));
    const devBundlePath8j = (/-resultBundlePath '([^']+)'/.exec(devShell8j?.commandLine || '') || [])[1];
    const xcEvents8j = events8j.filter((e) => e.type === 'xcresulttool');
    const idx8j = await readLatestRunsIndex(ws, runsBase);
    const rec8j = idx8j?.latest ? await readRunRecord(idx8j.latest.recordPath) : undefined;
    report(
        typeof devBundlePath8j === 'string' && devBundlePath8j.includes(path.join('VSXcodeCheckMain', 'Logs', 'Test', 'Test-VSXcodeCheckMain-'))
            && !(devShell8j?.commandLine || '').includes('-resultStreamPath')
            && fs.existsSync(devBundlePath8j)
            && xcEvents8j.length === 1 && xcEvents8j[0].path === devBundlePath8j
            && rec8j?.kind === 'test' && rec8j.status === 'failed'
            && rec8j.test.buildErrors?.length === 1
            && rec8j.test.buildErrors[0].message === 'Device profile expired'
            && rec8j.test.buildErrors[0].issueType === 'Provisioning Error',
        'physical-device Testing view Run passes persistent Logs/Test -resultBundlePath, keeps it on disk, and populates xcresult-only buildErrors',
        `bundle=${devBundlePath8j}, kept=${devBundlePath8j ? fs.existsSync(devBundlePath8j) : false}, xcCalls=${xcEvents8j.length}, buildErrors=${JSON.stringify(rec8j?.test?.buildErrors)}`
    );
}

// ── 9. Live lldb-dap macOS launch observer check ─────────────────────────────

async function runLldbDapScenario(lldbDapPath, program, args, session, { disconnectAfterMs, disconnectOnStopped, breakpoints } = {}) {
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
    let sawStopped = false;
    let terminatedResolve;
    let stoppedResolve;
    const terminatedDone = new Promise((resolve) => { terminatedResolve = resolve; });
    const stoppedDone = new Promise((resolve) => { stoppedResolve = resolve; });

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
            if (msg.type === 'response') {
                observer.onAdapterMessage(msg);
                if (pendingResponses.has(msg.request_seq)) {
                    const res = pendingResponses.get(msg.request_seq);
                    pendingResponses.delete(msg.request_seq);
                    res(msg);
                }
            } else if (msg.type === 'event') {
                if (msg.event === 'output' && msg.body?.category === 'console') {
                    sawConsoleEvent = true;
                }
                observer.onAdapterMessage(msg);
                if (msg.event === 'stopped' && !sawStopped) {
                    sawStopped = true;
                    stoppedResolve(msg.body);
                }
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
        if (breakpoints) {
            await send('setBreakpoints', {
                source: { path: breakpoints.path },
                breakpoints: breakpoints.lines.map((line) => ({ line })),
            });
        }
        await send('configurationDone', {});
        if (disconnectOnStopped) {
            await Promise.race([stoppedDone, terminatedDone, exited, new Promise((r) => setTimeout(r, 8000))]);
            if (!sawTerminated) {
                await Promise.race([send('disconnect', { terminateDebuggee: true }), new Promise((r) => setTimeout(r, 1500))]);
            }
        } else if (disconnectAfterMs !== undefined) {
            await new Promise((r) => setTimeout(r, disconnectAfterMs));
            await send('disconnect', { terminateDebuggee: true });
        }
        await Promise.race([terminatedDone, exited, new Promise((r) => setTimeout(r, 8000))]);
        if (!sawTerminated && disconnectAfterMs === undefined && !disconnectOnStopped) {
            await Promise.race([send('disconnect', { terminateDebuggee: true }), new Promise((r) => setTimeout(r, 1500))]);
        }
    } finally {
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
    }
    const record = await observer.finalize();
    return { record, sawConsoleEvent, sawStopped };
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

    // 9c. Client disconnect while running -> clean stop records 'passed' and clears 9b's failed launch lastFailure
    const sCleanStop = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resCleanStop = await runLldbDapScenario(lldbDap, binPath, ['sleep'], sCleanStop, { disconnectAfterMs: 350 });
    const idxAfterCleanStop = await readLatestRunsIndex(ws, runsBase);
    report(
        resCleanStop.record.status === 'passed' && resCleanStop.record.exitCode === 0
            && typeof resCleanStop.record.launch.pid === 'number' && resCleanStop.record.launch.pid > 0
            && idxAfterCleanStop?.lastFailure === undefined,
        'live lldb-dap client disconnect on running process records passed launch and clears prior launch lastFailure',
        `status=${resCleanStop.record.status}, exit=${resCleanStop.record.exitCode}, pid=${resCleanStop.record.launch.pid}, lastFailure=${idxAfterCleanStop?.lastFailure?.id}`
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

    // 9e-9g. Live Swift binary under lldb-dap: fatalError, abort(), and user breakpoint + disconnect
    const swiftSrcPath = path.join(binDir, 'crash_probe.swift');
    const swiftBinPath = path.join(binDir, 'crash_probe');
    fs.writeFileSync(swiftSrcPath, [
        'import Foundation',
        'let mode = CommandLine.arguments.dropFirst().first ?? "bp"',
        'if mode == "fatal" { fatalError("boom") }',
        'if mode == "abort" { abort() }',
        'let x = 42',
        'print("bp-line \\(x)")',
        '',
    ].join('\n'));
    const sc = spawnSync('xcrun', ['swiftc', '-g', '-o', swiftBinPath, swiftSrcPath], { encoding: 'utf8' });
    if (sc.status !== 0) {
        report(false, 'compiled Swift crash/breakpoint probe binary for lldb-dap check', (sc.stderr || '').slice(0, 200));
        return;
    }

    // 9e. Live fatalError("boom") + disconnect -> 'failed', crashReason 'Fatal error: boom', non-zero exitCode
    const sFatal = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resFatal = await runLldbDapScenario(lldbDap, swiftBinPath, ['fatal'], sFatal, { disconnectOnStopped: true });
    const pickedFatal = await readSelectedRunForContext(ws, runsBase);
    const fatalMd = pickedFatal ? formatFailureContext(pickedFatal.record, { reason: pickedFatal.reason }) : '';
    report(
        resFatal.sawStopped === true
            && resFatal.record.status === 'failed' && resFatal.record.exitCode === 1
            && resFatal.record.launch.crashReason === 'Fatal error: boom'
            && fatalMd.includes('- Crash: Fatal error: boom'),
        'live lldb-dap Swift fatalError("boom") + disconnect records failed with crashReason and surfaces Crash in Copy Failure Context',
        `status=${resFatal.record.status}, exit=${resFatal.record.exitCode}, crash=${resFatal.record.launch.crashReason}`
    );

    // 9f. Live abort() + disconnect -> 'failed', crashReason 'signal SIGABRT', non-zero exitCode
    const sAbort = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resAbort = await runLldbDapScenario(lldbDap, swiftBinPath, ['abort'], sAbort, { disconnectOnStopped: true });
    report(
        resAbort.sawStopped === true
            && resAbort.record.status === 'failed' && resAbort.record.exitCode === 1
            && resAbort.record.launch.crashReason === 'signal SIGABRT',
        'live lldb-dap Swift abort() + disconnect records failed with crashReason "signal SIGABRT"',
        `status=${resAbort.record.status}, exit=${resAbort.record.exitCode}, crash=${resAbort.record.launch.crashReason}`
    );

    // 9g. Live user breakpoint hit + disconnect -> 'passed', no crashReason, clears prior launch lastFailure
    const sBp = startRun(makeBaseOptions(ws, runsBase, { kind: 'launch', bundleId: 'com.example.macprobe' }));
    const resBp = await runLldbDapScenario(lldbDap, swiftBinPath, ['bp'], sBp, {
        breakpoints: { path: swiftSrcPath, lines: [5] },
        disconnectOnStopped: true,
    });
    const idxAfterBp = await readLatestRunsIndex(ws, runsBase);
    report(
        resBp.sawStopped === true
            && resBp.record.status === 'passed' && resBp.record.exitCode === 0
            && resBp.record.launch.crashReason === undefined
            && idxAfterBp?.lastFailure === undefined,
        'live lldb-dap user breakpoint + disconnect records passed (not crash) and clears prior launch lastFailure',
        `status=${resBp.record.status}, crash=${resBp.record.launch.crashReason}, lastFailure=${idxAfterBp?.lastFailure?.id}`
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

// ── 11. Compiled out/extension.js Build & Run orchestration checks ───────────

async function runExtensionOrchChild(spec) {
    const util = require('util');
    const cp = require('child_process');
    const fspLocal = fs.promises;

    class EventEmitter {
        constructor() {
            this._listeners = [];
            this.event = (listener) => {
                this._listeners.push(listener);
                return { dispose: () => { const i = this._listeners.indexOf(listener); if (i >= 0) this._listeners.splice(i, 1); } };
            };
        }
        fire(value) { for (const fn of [...this._listeners]) { fn(value); } }
        dispose() { this._listeners.length = 0; }
    }
    class Task {
        constructor(definition, scope, name, source, execution, problemMatchers) {
            this.definition = definition; this.scope = scope; this.name = name;
            this.source = source; this.execution = execution; this.problemMatchers = problemMatchers;
        }
    }
    class CustomExecution { constructor(cb) { this.callback = cb; } }
    const disposable = { dispose() {} };
    const folder = { uri: { fsPath: spec.workspace, scheme: 'file', path: spec.workspace }, name: path.basename(spec.workspace), index: 0 };

    const hooks = {
        simInstall: async () => ({ stdout: '', stderr: '' }),
        devInstall: async () => ({ stdout: '', stderr: '' }),
        psOutput: () => '',
        simctlListDelayMs: 0,
        fetchTasksDelayMs: 0,
        onExecuteBuildTask: null,
        onStartDebugging: null,
        onStopDebugging: null,
        renameDelayMs: 0,
        renameFinishedAt: 0,
    };

    const origRename = fspLocal.rename.bind(fspLocal);
    fspLocal.rename = async function (oldPath, newPath) {
        if (hooks.renameDelayMs > 0 && String(newPath).includes(`${path.sep}Runs${path.sep}`)) {
            const delay = hooks.renameDelayMs;
            hooks.renameDelayMs = 0;
            await new Promise((r) => setTimeout(r, delay));
            const res = await origRename(oldPath, newPath);
            hooks.renameFinishedAt = Date.now();
            return res;
        }
        return origRename(oldPath, newPath);
    };

    // Stub child_process before requiring out/extension.js
    const origExecFile = cp.execFile;
    const origExecFileP = origExecFile[util.promisify.custom] || util.promisify(origExecFile);
    const matchExecFile = (file, args) => {
        const list = Array.isArray(args) ? args : [];
        if (file === 'xcodebuild' && list[0] === '-checkFirstLaunchStatus') {
            return async () => ({ stdout: '', stderr: '' });
        }
        if (file === 'xcodebuild' && list[0] === '-version') {
            return async () => ({ stdout: 'Xcode 27.2\nBuild version 27B52\n', stderr: '' });
        }
        if (file === 'xcode-select') {
            return async () => ({ stdout: '/Fake/Xcode.app/Contents/Developer\n', stderr: '' });
        }
        if (file === 'scutil') {
            return async () => ({ stdout: 'My Mac\n', stderr: '' });
        }
        if (file === 'uname') {
            return async () => ({ stdout: 'arm64\n', stderr: '' });
        }
        if (file === 'open') {
            return async () => ({ stdout: '', stderr: '' });
        }
        if (file === 'ps') {
            return async () => ({ stdout: hooks.psOutput(), stderr: '' });
        }
        if (file === 'xcrun' && list[0] === 'simctl' && list[1] === 'list') {
            return async () => {
                if (hooks.simctlListDelayMs > 0) {
                    await new Promise((r) => setTimeout(r, hooks.simctlListDelayMs));
                }
                return { stdout: JSON.stringify({ devices: {} }), stderr: '' };
            };
        }
        if (file === 'xcrun' && list[0] === 'simctl' && (list[1] === 'terminate' || list[1] === 'boot' || list[1] === 'listapps' || list[1] === 'get_app_container')) {
            return async () => ({ stdout: '', stderr: '' });
        }
        if (file === 'xcrun' && list[0] === 'devicectl' && list[1] === 'device' && list[2] === 'install') {
            return () => hooks.devInstall();
        }
        if (file === 'xcrun' && list[0] === 'devicectl' && list[1] === 'list') {
            return async () => ({ stdout: JSON.stringify({ info: { jsonVersion: 5 }, result: { devices: [] } }), stderr: '' });
        }
        if (file === 'xcrun' && list[0] === 'lldb') {
            return async () => ({ stdout: '', stderr: '' });
        }
        if (file === 'xcrun' && list[0] === 'xcresulttool') {
            return async () => ({ stdout: JSON.stringify({ status: 'succeeded', errorCount: 0, warningCount: 0, errors: [], warnings: [] }), stderr: '' });
        }
        if (file === 'plutil') {
            return async () => ({ stdout: JSON.stringify({ CFBundleIdentifier: 'com.example.vsxcodecheck', CFBundleExecutable: 'VSXcodeCheckMain' }), stderr: '' });
        }
        return undefined;
    };
    const stubExecFile = function (file, args, options, cb) {
        let argList = args; let callback = cb;
        if (typeof args === 'function') { callback = args; argList = []; }
        else if (typeof options === 'function') { callback = options; }
        const handler = matchExecFile(file, argList);
        if (!handler) { return origExecFile.apply(this, arguments); }
        handler().then(
            (r) => { if (typeof callback === 'function') callback(null, r.stdout, r.stderr); },
            (e) => { if (typeof callback === 'function') callback(e, e?.stdout || '', e?.stderr || ''); }
        );
        return {};
    };
    stubExecFile[util.promisify.custom] = function (file, args, options) {
        const handler = matchExecFile(file, args);
        return handler ? handler() : origExecFileP.call(this, file, args, options);
    };
    cp.execFile = stubExecFile;
    const origExec = cp.exec;
    cp.exec = function (command, options, cb) {
        let callback = cb;
        if (typeof options === 'function') { callback = options; }
        if (String(command).includes('simctl') && String(command).includes('install')) {
            hooks.simInstall().then(
                (r) => { if (typeof callback === 'function') callback(null, r.stdout || '', r.stderr || ''); },
                (e) => { if (typeof callback === 'function') callback(e, e?.stdout || '', e?.stderr || ''); }
            );
            return {};
        }
        return origExec.apply(this, arguments);
    };

    const commands = new Map();
    const taskProviders = [];
    const trackerFactories = [];
    const warnings = [];
    const errors = [];
    const printedPanels = [];
    const consoleWrites = [];
    const stoppedSessions = [];
    const endTaskProcessEmitter = new EventEmitter();
    const endTaskEmitter = new EventEmitter();
    const startDebugEmitter = new EventEmitter();
    const endDebugEmitter = new EventEmitter();
    const changeActiveDebugEmitter = new EventEmitter();
    const taskExecutions = [];
    const stateMap = new Map();

    const makeUniversal = (name) => new Proxy(() => {}, {
        get(_t, prop) {
            if (prop === 'then') return undefined;
            if (prop === 'dispose') return () => {};
            return makeUniversal(`${name}.${String(prop)}`);
        },
        apply() { return makeUniversal(`${name}()`); },
        construct() { return new Proxy({}, { get: (_t, p) => p === 'then' ? undefined : makeUniversal(`${name}.${String(p)}`) }); },
    });

    const vscodeStub = {
        EventEmitter,
        Task,
        CustomExecution,
        TaskGroup: { Build: 'build', Test: 'test' },
        TaskRevealKind: { Always: 1 },
        TaskPanelKind: { Dedicated: 1, Shared: 2 },
        TreeItem: class { constructor(label) { this.label = label; } },
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ThemeIcon: class { constructor(id) { this.id = id; } },
        ThemeColor: class { constructor(id) { this.id = id; } },
        ProgressLocation: { Notification: 15 },
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
        DiagnosticSeverity: { Error: 0, Warning: 1 },
        TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
        TestMessage: class { constructor(msg) { this.message = msg; } },
        Uri: { file: (fsPath) => ({ fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}` }) },
        Range: class {},
        Position: class {},
        Location: class {},
        commands: {
            registerCommand: (id, fn) => { commands.set(id, fn); return disposable; },
            executeCommand: async () => undefined,
        },
        workspace: {
            workspaceFolders: [folder],
            getConfiguration: () => ({
                get: (_k, def) => def,
                inspect: () => ({}),
                update: async () => undefined,
            }),
            createFileSystemWatcher: () => ({
                onDidCreate: () => disposable,
                onDidChange: () => disposable,
                onDidDelete: () => disposable,
                dispose: () => {},
            }),
            onDidChangeConfiguration: () => disposable,
            onDidChangeWorkspaceFolders: () => disposable,
            onDidSaveTextDocument: () => disposable,
            onDidCreateFiles: () => disposable,
            onDidDeleteFiles: () => disposable,
            onDidRenameFiles: () => disposable,
            textDocuments: [],
            findFiles: async () => [],
        },
        window: {
            showWarningMessage: async (msg) => { warnings.push(String(msg)); return undefined; },
            showErrorMessage: async (msg) => { errors.push(String(msg)); return undefined; },
            showInformationMessage: async () => undefined,
            showQuickPick: async () => undefined,
            createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, clear() {}, dispose() {} }),
            createTreeView: () => ({ onDidChangeVisibility: () => disposable, dispose() {} }),
            registerTreeDataProvider: () => disposable,
            withProgress: (_opts, fn) => fn({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable }),
            onDidChangeActiveTextEditor: () => disposable,
            activeTextEditor: undefined,
            visibleTextEditors: [],
        },
        languages: {
            registerDocumentFormattingEditProvider: () => disposable,
            createDiagnosticCollection: () => ({ set() {}, delete() {}, clear() {}, dispose() {} }),
            match: () => 0,
        },
        extensions: {
            getExtension: () => undefined,
            onDidChange: () => disposable,
            all: [],
        },
        tests: {
            createTestController: () => ({
                items: { replace() {}, add() {}, forEach() {}, get() {}, [Symbol.iterator]: function* () {} },
                createRunProfile: () => ({ loadDetailedCoverage: undefined }),
                createTestItem: (id, label) => ({ id, label, children: { replace() {}, add() {}, [Symbol.iterator]: function* () {} } }),
                createTestRun: () => ({ enqueued() {}, started() {}, passed() {}, failed() {}, errored() {}, skipped() {}, appendOutput() {}, end() {} }),
                dispose() {},
            }),
        },
        tasks: {
            taskExecutions,
            registerTaskProvider: (_type, provider) => { taskProviders.push(provider); return disposable; },
            fetchTasks: async () => {
                if (hooks.fetchTasksDelayMs > 0) {
                    const d = hooks.fetchTasksDelayMs;
                    await new Promise((r) => setTimeout(r, d));
                }
                return taskProviders.flatMap((p) => p.provideTasks({ isCancellationRequested: false }) || []);
            },
            onDidEndTaskProcess: endTaskProcessEmitter.event,
            onDidEndTask: endTaskEmitter.event,
            executeTask: async (task) => {
                if (task.definition?.type === 'xcode-message') {
                    const term = await task.execution.callback();
                    term.onDidWrite((chunk) => printedPanels.push(chunk));
                    const exec = { task, terminate() {} };
                    term.open();
                    return exec;
                }
                if (task.name === 'Build' && hooks.onExecuteBuildTask) {
                    return await hooks.onExecuteBuildTask(task, {
                        fireProcessEnd: (exec, exitCode) => {
                            const idx = taskExecutions.indexOf(exec);
                            if (idx >= 0) taskExecutions.splice(idx, 1);
                            endTaskProcessEmitter.fire({ execution: exec, exitCode });
                        },
                        fireTaskEnd: (exec) => {
                            const idx = taskExecutions.indexOf(exec);
                            if (idx >= 0) taskExecutions.splice(idx, 1);
                            endTaskEmitter.fire({ execution: exec });
                        },
                        trackExec: (exec) => { taskExecutions.push(exec); },
                    });
                }
                const term = await task.execution.callback();
                const exec = {
                    task,
                    terminated: false,
                    terminate() {
                        this.terminated = true;
                        term.close();
                    },
                };
                taskExecutions.push(exec);
                term.onDidWrite((chunk) => consoleWrites.push(chunk));
                term.onDidClose((code) => {
                    const idx = taskExecutions.indexOf(exec);
                    if (idx >= 0) taskExecutions.splice(idx, 1);
                    endTaskProcessEmitter.fire({ execution: exec, exitCode: code });
                    endTaskEmitter.fire({ execution: exec });
                });
                term.open();
                return exec;
            },
        },
        debug: {
            activeDebugSession: undefined,
            registerDebugConfigurationProvider: () => disposable,
            registerDebugAdapterTrackerFactory: (_type, factory) => { trackerFactories.push(factory); return disposable; },
            onDidStartDebugSession: startDebugEmitter.event,
            onDidTerminateDebugSession: endDebugEmitter.event,
            onDidChangeActiveDebugSession: changeActiveDebugEmitter.event,
            startDebugging: async (f, cfg) => {
                if (hooks.onStartDebugging) {
                    return await hooks.onStartDebugging(f, cfg, {
                        createTrackers: (session) => trackerFactories.map((fac) => fac.createDebugAdapterTracker(session)).filter(Boolean),
                        fireStart: (session) => startDebugEmitter.fire(session),
                        fireEnd: (session) => endDebugEmitter.fire(session),
                    });
                }
                return false;
            },
            stopDebugging: async (session) => {
                stoppedSessions.push(session ? session.id : '<UNSCOPED>');
                if (hooks.onStopDebugging) {
                    return await hooks.onStopDebugging(session, {
                        fireEnd: (s) => endDebugEmitter.fire(s),
                    });
                }
            },
        },
        env: { clipboard: { writeText: async () => {} } },
    };

    const withFallback = (stub, extra) => new Proxy(stub, {
        get(target, prop) {
            if (!(prop in extra)) { return target[prop]; }
            const value = extra[prop];
            const plain = value && typeof value === 'object' && !Array.isArray(value) && !('fsPath' in value);
            return plain ? withFallback(makeUniversal(String(prop)), value) : value;
        },
        set(_target, prop, value) {
            extra[prop] = value;
            return true;
        },
    });
    const vscodeProxied = withFallback(makeUniversal('vscode'), vscodeStub);

    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        if (request === 'vscode') { return 'vscode'; }
        if (request === 'vscode-languageclient/node') { return 'vscode-languageclient/node'; }
        return origResolve.call(this, request, ...rest);
    };
    require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeProxied };
    require.cache['vscode-languageclient/node'] = { id: 'vscode-languageclient/node', filename: 'vscode-languageclient/node', loaded: true, exports: makeUniversal('lc') };

    const extension = require(path.join(OUT, 'extension.js'));
    const { readLatestRunsIndex: readLatest, readRunRecord: readRec } = require(path.join(OUT, 'utils', 'runRecords.js'));

    const simConfig = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'iPhone 16',
        simulatorUdid: 'SIM-UDID-1',
        destinationType: 'simulator',
        devBundleId: false,
    };
    const macConfig = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'My Mac',
        simulatorUdid: '',
        destinationType: 'mac',
        devBundleId: false,
    };
    const devConfig = {
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        productName: 'VSXcodeCheckMain',
        simulatorDevice: 'My iPhone',
        simulatorUdid: 'DEV-UDID-1',
        deviceIdentifier: 'DEV-UDID-1',
        destinationType: 'device',
        devBundleId: false,
    };

    stateMap.set('buildTaskConfig', simConfig);
    const context = {
        subscriptions: [],
        workspaceState: {
            get: (k, def) => (stateMap.has(k) ? stateMap.get(k) : def),
            update: async (k, v) => { stateMap.set(k, v); },
            keys: () => [...stateMap.keys()],
        },
        globalState: { get: (_k, def) => def, update: async () => {}, keys: () => [], setKeysForSync: () => {} },
        extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) },
        extensionUri: vscodeStub.Uri.file(REPO),
        extensionPath: REPO,
        asAbsolutePath: (p) => path.join(REPO, p),
    };
    extension.activate(context);
    await new Promise((r) => setTimeout(r, 80));

    const runCmd = (id) => commands.get(id)();
    const setInstantPassBuild = () => {
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const exec = { task, terminate() {} };
            ctl.trackExec(exec);
            setTimeout(() => { ctl.fireProcessEnd(exec, 0); ctl.fireTaskEnd(exec); }, 10);
            return exec;
        };
    };

    const out = {};

    if (spec.mode === 'deactivate-mid-build') {
        stateMap.set('buildTaskConfig', simConfig);
        let installCalls = 0;
        let debugStarts = 0;
        let inDeactivate = false;
        let terminatedByDeactivate = false;
        hooks.simInstall = async () => { installCalls += 1; return { stdout: '', stderr: '' }; };
        hooks.onStartDebugging = async () => { debugStarts += 1; return true; };
        let onBuildStarted;
        const buildStarted = new Promise((r) => { onBuildStarted = r; });
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const exec = {
                task,
                terminate() {
                    if (inDeactivate) {
                        terminatedByDeactivate = true;
                    }
                    // Mirrors TaskTerminal.finish() firing 0 when this.stopping is set during deactivate().
                    setTimeout(() => { ctl.fireProcessEnd(exec, 0); ctl.fireTaskEnd(exec); }, 10);
                },
            };
            ctl.trackExec(exec);
            // Defer until after executeTaskAndWait's onStart assigns buildExecution = exec.
            setImmediate(onBuildStarted);
            return exec;
        };
        const runP = runCmd('vsxcode.sidebar.buildAndRun');
        await buildStarted;
        inDeactivate = true;
        const deactP = extension.deactivate();
        inDeactivate = false;
        await Promise.all([deactP, runP]);
        process.stdout.write(`${JSON.stringify({ terminatedByDeactivate, installCalls, debugStarts })}\n`);
        return;
    }

    if (spec.mode === 'deactivate-mid-install') {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        let onInstallEntered;
        let failInstall;
        const installEntered = new Promise((r) => { onInstallEntered = r; });
        hooks.simInstall = () => new Promise((_resolve, reject) => {
            onInstallEntered();
            failInstall = reject;
        });
        printedPanels.length = 0;
        const runP = runCmd('vsxcode.sidebar.buildAndRun');
        await installEntered;
        const deactP = extension.deactivate();
        const err = new Error('install aborted on shutdown');
        err.code = 1;
        err.stderr = 'simctl aborted';
        failInstall(err);
        await Promise.all([deactP, runP]);
        const idx = await readLatest(spec.workspace);
        process.stdout.write(`${JSON.stringify({
            latestKind: idx?.latest?.kind,
            lastFailureId: idx?.lastFailure?.id,
            installFailedBanner: printedPanels.some((c) => c.includes('APP INSTALL FAILED')),
        })}\n`);
        return;
    }

    // Scenario 1a: Mid-build restart race — exec1 exits 0 at 60ms after cancel while exec2 exits 65 at 140ms
    {
        stateMap.set('buildTaskConfig', simConfig);
        let installCalls = 0;
        hooks.simInstall = async () => { installCalls += 1; return { stdout: '', stderr: '' }; };
        let buildCount = 0;
        let onBuild1Started;
        const build1Started = new Promise((r) => { onBuild1Started = r; });
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const n = ++buildCount;
            const exec = {
                task,
                terminate() {
                    if (n === 1) {
                        setTimeout(() => { ctl.fireProcessEnd(exec, 0); ctl.fireTaskEnd(exec); }, 60);
                    }
                },
            };
            ctl.trackExec(exec);
            if (n === 1) {
                onBuild1Started();
            }
            if (n === 2) {
                setTimeout(() => { ctl.fireProcessEnd(exec, 65); ctl.fireTaskEnd(exec); }, 140);
            }
            return exec;
        };
        const p1 = runCmd('vsxcode.sidebar.buildAndRun');
        await build1Started;
        const p2 = runCmd('vsxcode.sidebar.buildAndRun');
        await Promise.all([p1, p2]);
        out.midBuildRace = { buildCount, installCalls };
    }

    // Scenario 1b: Pre-resolve onDidEndTask abort resolves executeTaskAndWait without hanging
    {
        stateMap.set('buildTaskConfig', simConfig);
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const exec = { task, terminate() {} };
            ctl.fireTaskEnd(exec); // fires synchronously BEFORE executeTask resolves, with no onDidEndTaskProcess
            return exec;
        };
        const start = Date.now();
        await runCmd('vsxcode.sidebar.build');
        out.preResolveEnd = { elapsedMs: Date.now() - start };
    }

    // Scenario 2: Cancel during fetchTasks + ensureProjectData race (earlier buildAndRun superseded by newer buildCmd)
    {
        stateMap.set('buildTaskConfig', simConfig);
        hooks.fetchTasksDelayMs = 80;
        let buildsStarted = 0;
        hooks.onExecuteBuildTask = async (task, ctl) => {
            buildsStarted += 1;
            const exec = { task, terminate() {} };
            ctl.trackExec(exec);
            setTimeout(() => { ctl.fireProcessEnd(exec, 65); ctl.fireTaskEnd(exec); }, 20);
            return exec;
        };
        const p1 = runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 20));
        const p2 = runCmd('vsxcode.sidebar.buildAndRun');
        await Promise.all([p1, p2]);
        hooks.fetchTasksDelayMs = 0;

        // Drop cached projectData and delay simctl list so buildCmd supersedes buildAndRunCmd mid-ensureProjectData.
        await runCmd('vsxcode.sidebar.refresh');
        hooks.simctlListDelayMs = 120;
        let ensureBuilds = 0;
        let ensureBuildTerminated = false;
        hooks.onExecuteBuildTask = async (task, ctl) => {
            ensureBuilds += 1;
            const exec = { task, terminate() { ensureBuildTerminated = true; } };
            ctl.trackExec(exec);
            setTimeout(() => { ctl.fireProcessEnd(exec, 65); ctl.fireTaskEnd(exec); }, 40);
            return exec;
        };
        const q1 = runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 20));
        const q2 = runCmd('vsxcode.sidebar.build');
        await Promise.all([q1, q2]);
        hooks.simctlListDelayMs = 0;
        out.fetchTasksCancel = { buildsStarted, ensureBuilds, ensureBuildTerminated };
    }

    // Scenario 3: Scoped stopDebugging spares unrelated debug session + never adopts unrelated activeDebugSession
    {
        const unrelated = { id: 'unrelated-node-1', name: 'Node Debug', configuration: { type: 'node', request: 'launch' } };
        vscodeStub.debug.activeDebugSession = unrelated;
        stoppedSessions.length = 0;
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            const s = { id: 'vsx-mac-1', name: cfg.name, configuration: cfg };
            const trackers = ctl.createTrackers(s);
            ctl.fireStart(s);
            for (const t of trackers) { t.onDidSendMessage?.({ type: 'response', command: 'launch', success: true }); }
            return true;
        };
        hooks.onStopDebugging = async (s, ctl) => { if (s) ctl.fireEnd(s); };
        await runCmd('vsxcode.sidebar.buildAndRun');
        // Restarting cancels vsx-mac-1 ONLY (never unrelated-node-1 and never unscoped)
        hooks.onStartDebugging = async () => false;
        await runCmd('vsxcode.sidebar.buildAndRun');

        // Simulator: started === true with debugSession === undefined while unrelated is activeDebugSession
        stateMap.set('buildTaskConfig', simConfig);
        hooks.simInstall = async () => ({ stdout: '', stderr: '' });
        hooks.psOutput = () => '55111 Ts /Fake/Devices/SIM-UDID-1/data/VSXcodeCheckMain.app/VSXcodeCheckMain\n';
        let psCalls = 0;
        const origPs = hooks.psOutput;
        hooks.psOutput = () => (++psCalls === 1 ? '' : origPs());
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        hooks.onStartDebugging = async () => true; // no session fired, no tracker claimed
        await runCmd('vsxcode.sidebar.buildAndRun');
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const exec = { task, terminate() {} };
            setTimeout(() => { ctl.fireProcessEnd(exec, 65); ctl.fireTaskEnd(exec); }, 10);
            return exec;
        };
        await runCmd('vsxcode.sidebar.build');
        vscodeStub.debug.activeDebugSession = undefined;
        hooks.onStopDebugging = null;
        out.scopedStop = { stoppedSessions: [...stoppedSessions] };
    }

    // Scenario 4a: Thrown startDebugging on Simulator -> no throw, console terminated, red banner, failed record
    {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        hooks.simInstall = async () => ({ stdout: '', stderr: '' });
        let psCalls = 0;
        hooks.psOutput = () => (++psCalls === 1 ? '' : '55222 Ts /Fake/Devices/SIM-UDID-1/data/VSXcodeCheckMain.app/VSXcodeCheckMain\n');
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        consoleWrites.length = 0;
        hooks.onStartDebugging = async () => { throw new Error('lldb-dap missing'); };
        let threw = false;
        try { await runCmd('vsxcode.sidebar.buildAndRun'); } catch { threw = true; }
        await new Promise((r) => setTimeout(r, 80));
        const idx = await readLatest(spec.workspace);
        const rec = idx?.latest ? await readRec(idx.latest.recordPath) : null;
        out.simStartThrow = {
            threw,
            redBanner: consoleWrites.some((c) => c.includes('\x1b[31m** APP LAUNCH FAILED **')),
            status: rec?.status,
            hasErrLog: (rec?.launch?.tailLines || []).some((l) => l.includes('lldb-dap missing')),
            activeTasks: taskExecutions.length,
        };
    }

    // Scenario 4b & 5: Device thrown startDebugging + Device !started
    {
        stateMap.set('buildTaskConfig', devConfig);
        setInstantPassBuild();
        hooks.devInstall = async () => ({ stdout: '', stderr: '' });
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        consoleWrites.length = 0;
        hooks.onStartDebugging = async () => { throw new Error('device attach boom'); };
        let threw = false;
        try { await runCmd('vsxcode.sidebar.buildAndRun'); } catch { threw = true; }
        await new Promise((r) => setTimeout(r, 80));
        const idxThrow = await readLatest(spec.workspace);
        const recThrow = idxThrow?.latest ? await readRec(idxThrow.latest.recordPath) : null;

        consoleWrites.length = 0;
        hooks.onStartDebugging = async () => false;
        await runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 80));
        const idxFalse = await readLatest(spec.workspace);
        const recFalse = idxFalse?.latest ? await readRec(idxFalse.latest.recordPath) : null;
        out.devStartFail = {
            threw,
            throwStatus: recThrow?.status,
            throwHasErr: (recThrow?.launch?.tailLines || []).some((l) => l.includes('device attach boom')),
            falseRedBanner: consoleWrites.some((c) => c.includes('\x1b[31m** APP LAUNCH FAILED **')),
            falseStatus: recFalse?.status,
            activeTasks: taskExecutions.length,
        };
    }

    // Scenario 6: Cancel mid-attach (!started with claimedSession) cleans activeAppAttachSessions and records 'cancelled'
    {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        hooks.simInstall = async () => ({ stdout: '', stderr: '' });
        let psCalls = 0;
        hooks.psOutput = () => (++psCalls === 1 ? '' : '55333 Ts /Fake/Devices/SIM-UDID-1/data/VSXcodeCheckMain.app/VSXcodeCheckMain\n');
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        const beforeIdx = await readLatest(spec.workspace);
        const priorFailId = beforeIdx?.lastFailure?.id;
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            const s = { id: 'vsx-sim-cancel-1', name: cfg.name, configuration: cfg };
            ctl.createTrackers(s);
            ctl.fireStart(s);
            hooks.onExecuteBuildTask = async (task, bctl) => {
                const exec = { task, terminate() {} };
                setTimeout(() => { bctl.fireProcessEnd(exec, 65); bctl.fireTaskEnd(exec); }, 10);
                return exec;
            };
            await runCmd('vsxcode.sidebar.build');
            return false;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 120));
        const idx = await readLatest(spec.workspace);
        const launchRec = idx?.byKind?.launch ? await readRec(idx.byKind.launch.recordPath) : null;
        warnings.length = 0;
        await runCmd('vsxcode.sidebar.cleanDerivedData');
        out.cancelMidAttach = {
            status: launchRec?.status,
            preservedPriorFail: priorFailId !== undefined && idx?.lastFailure?.id === priorFailId,
            cleanWarnedBusy: warnings.some((w) => w.includes('Cannot clean DerivedData')),
        };
    }

    // Scenario 7: End-to-end expectsDebuggerAttach: true on Simulator (early exit 0 before PID -> failed)
    {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        hooks.simInstall = async () => ({ stdout: '', stderr: '' });
        hooks.psOutput = () => '';
        process.env.MOCK_XCRUN_MODE = 'launch-exit-0-fast';
        printedPanels.length = 0;
        await runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 80));
        const idx = await readLatest(spec.workspace);
        const rec = idx?.latest ? await readRec(idx.latest.recordPath) : null;
        out.simEarlyExit0 = {
            bannerFailed: printedPanels.some((p) => p.includes('** APP LAUNCH FAILED **')),
            status: rec?.status,
            exitCode: rec?.exitCode,
        };
    }

    // Scenario 8: Mac fast crash before startDebugging resolves -> no SUCCEEDED, crashReason recorded
    {
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        printedPanels.length = 0;
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            const s = { id: 'vsx-mac-fastcrash', name: cfg.name, configuration: cfg };
            const trackers = ctl.createTrackers(s);
            ctl.fireStart(s);
            for (const t of trackers) {
                t.onDidSendMessage?.({ type: 'event', event: 'process', body: { systemProcessId: 61111 } });
                t.onDidSendMessage?.({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', description: 'Fatal error: boom' } });
                t.onDidSendMessage?.({ type: 'event', event: 'terminated' });
                t.onWillStopSession?.();
            }
            ctl.fireEnd(s);
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        await new Promise((r) => setTimeout(r, 80));
        const idx = await readLatest(spec.workspace);
        const rec = idx?.latest ? await readRec(idx.latest.recordPath) : null;
        out.macFastCrash = {
            printedSucceeded: printedPanels.some((p) => p.includes('** APP LAUNCH SUCCEEDED **')),
            status: rec?.status,
            crashReason: rec?.launch?.crashReason,
        };
    }

    // Scenario 9: Mac unclaimed (a) !ownedSession, (b) unclaimed-but-owned tracked:false, (c) unclaimed early-terminated
    {
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        // 9a: no tracker, no session start
        printedPanels.length = 0;
        hooks.onStartDebugging = async () => true;
        await runCmd('vsxcode.sidebar.buildAndRun');
        const idx9a = await readLatest(spec.workspace);
        const rec9a = idx9a?.latest ? await readRec(idx9a.latest.recordPath) : null;
        const suc9a = printedPanels.some((p) => p.includes('** APP LAUNCH SUCCEEDED **'));

        // 9b: no tracker, ownedSession started, ends later via onDebugEnd -> passed
        printedPanels.length = 0;
        let session9b;
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            session9b = { id: 'vsx-mac-unclaimed-9b', name: cfg.name, configuration: cfg };
            ctl.fireStart(session9b);
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        const suc9b = printedPanels.some((p) => p.includes('** APP LAUNCH SUCCEEDED **'));
        endDebugEmitter.fire(session9b);
        await new Promise((r) => setTimeout(r, 80));
        const idx9b = await readLatest(spec.workspace);
        const rec9b = idx9b?.latest ? await readRec(idx9b.latest.recordPath) : null;

        // 9c: no tracker, ownedSession starts AND terminates before startDebugging returns -> no SUCCEEDED, passed, clean not wedged
        printedPanels.length = 0;
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            const s = { id: 'vsx-mac-unclaimed-9c', name: cfg.name, configuration: cfg };
            ctl.fireStart(s);
            ctl.fireEnd(s);
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        const suc9c = printedPanels.some((p) => p.includes('** APP LAUNCH SUCCEEDED **'));
        const idx9c = await readLatest(spec.workspace);
        const rec9c = idx9c?.latest ? await readRec(idx9c.latest.recordPath) : null;
        warnings.length = 0;
        await runCmd('vsxcode.sidebar.cleanDerivedData');

        out.macUnclaimed = {
            a_suc: suc9a, a_status: rec9a?.status,
            b_suc: suc9b, b_status: rec9b?.status,
            c_suc: suc9c, c_status: rec9c?.status, c_cleanBusy: warnings.some((w) => w.includes('Cannot clean DerivedData')),
        };
    }

    // Scenario 10: Mac startError written to launch.log
    {
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        hooks.onStartDebugging = async () => { throw new Error('code sign invalid'); };
        await runCmd('vsxcode.sidebar.buildAndRun');
        const idx = await readLatest(spec.workspace);
        const rec = idx?.latest ? await readRec(idx.latest.recordPath) : null;
        out.macStartError = {
            status: rec?.status,
            hasErrLog: (rec?.launch?.tailLines || []).some((l) => l.includes('code sign invalid')),
            lastFailureId: idx?.lastFailure?.id,
        };
    }

    // Scenario 11: cancelActiveRun() mid-Mac-launch (running === false after macLaunchTracker added session) -> 'cancelled' preserving lastFailure
    {
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        const priorFailId = (await readLatest(spec.workspace))?.lastFailure?.id;
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            const s = { id: 'vsx-mac-midcancel', name: cfg.name, configuration: cfg };
            const trackers = ctl.createTrackers(s);
            ctl.fireStart(s);
            // Notice: running is still false (no launch success / process event yet!)
            hooks.onStopDebugging = async (stopped, sctl) => {
                for (const t of trackers) { t.onWillStopSession?.(); }
                if (stopped) sctl.fireEnd(stopped);
            };
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        // Cancel via buildCmd -> cancelActiveRun() must finalize as 'cancelled' BEFORE stopDebugging fires onWillStopSession!
        hooks.onExecuteBuildTask = async (task, ctl) => {
            const exec = { task, terminate() {} };
            setTimeout(() => { ctl.fireProcessEnd(exec, 65); ctl.fireTaskEnd(exec); }, 10);
            return exec;
        };
        await runCmd('vsxcode.sidebar.build');
        await new Promise((r) => setTimeout(r, 80));
        hooks.onStopDebugging = null;
        const idx = await readLatest(spec.workspace);
        const launchRec = idx?.byKind?.launch ? await readRec(idx.byKind.launch.recordPath) : null;
        out.macMidCancel = {
            status: launchRec?.status,
            priorFailPreserved: priorFailId !== undefined && idx?.lastFailure?.id === priorFailId,
        };
    }

    // Scenario 12a & 12b: Failed simctl install & failed devicectlInstall create failed launch Run Records
    {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        printedPanels.length = 0;
        hooks.simInstall = async () => {
            const err = new Error('Command failed: simctl install');
            err.code = 127;
            err.stderr = 'An error was encountered processing the simulator install';
            throw err;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        const idxSim = await readLatest(spec.workspace);
        const recSim = idxSim?.latest ? await readRec(idxSim.latest.recordPath) : null;
        const simBanner = printedPanels.some((p) => p.includes('** APP INSTALL FAILED **'));

        stateMap.set('buildTaskConfig', devConfig);
        setInstantPassBuild();
        printedPanels.length = 0;
        hooks.devInstall = async () => {
            const err = new Error('devicectl failed');
            err.code = 'ENOENT';
            err.stderr = 'device locked during install';
            throw err;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        const idxDev = await readLatest(spec.workspace);
        const recDev = idxDev?.latest ? await readRec(idxDev.latest.recordPath) : null;
        const devBanner = printedPanels.some((p) => p.includes('** APP INSTALL FAILED **'));
        out.installFailures = {
            simBanner, simKind: recSim?.kind, simStatus: recSim?.status, simExit: recSim?.exitCode,
            simHasStderr: (recSim?.launch?.tailLines || []).some((l) => l.includes('simulator install')),
            devBanner, devKind: recDev?.kind, devStatus: recDev?.status, devExit: recDev?.exitCode,
            devHasStderr: (recDev?.launch?.tailLines || []).some((l) => l.includes('device locked during install')),
        };
    }

    // Scenario 13: Device DAP process event sets launch.pid
    {
        stateMap.set('buildTaskConfig', devConfig);
        setInstantPassBuild();
        hooks.devInstall = async () => ({ stdout: '', stderr: '' });
        process.env.MOCK_XCRUN_MODE = 'launch-sleep';
        let devSession;
        let devTrackers = [];
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            devSession = { id: 'vsx-dev-pid-1', name: cfg.name, configuration: cfg };
            devTrackers = ctl.createTrackers(devSession);
            ctl.fireStart(devSession);
            for (const t of devTrackers) {
                t.onDidSendMessage?.({ type: 'event', event: 'process', body: { systemProcessId: 42424 } });
            }
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        for (const t of devTrackers) {
            t.onWillReceiveMessage?.({ type: 'request', command: 'disconnect' });
            t.onWillStopSession?.();
        }
        endDebugEmitter.fire(devSession);
        await new Promise((r) => setTimeout(r, 120));
        const idx = await readLatest(spec.workspace);
        const rec = idx?.latest ? await readRec(idx.latest.recordPath) : null;
        out.devDapPid = { status: rec?.status, pid: rec?.launch?.pid };
    }

    // Scenario 14a: Clean DerivedData warns busy during active Simulator install (activeBuildAndRuns > 0, zero tasks/debug)
    {
        stateMap.set('buildTaskConfig', simConfig);
        setInstantPassBuild();
        let releaseInstall;
        const installEntered = new Promise((r) => {
            hooks.simInstall = async () => {
                r();
                await new Promise((res) => { releaseInstall = res; });
                throw Object.assign(new Error('abort after check'), { code: 1 });
            };
        });
        const runP = runCmd('vsxcode.sidebar.buildAndRun');
        await installEntered;
        warnings.length = 0;
        await runCmd('vsxcode.sidebar.cleanDerivedData');
        const busyDuringInstall = warnings.some((w) => w.includes('Cannot clean DerivedData'));
        releaseInstall();
        await runP;
        out.busyInstall = { busyDuringInstall };
    }

    // Scenario 14b: Clean DerivedData busy AND deactivate() awaiting pendingRunFinalizers after macLaunchTracker.onWillStopSession() emptied activeMacLaunches
    {
        stateMap.set('buildTaskConfig', macConfig);
        setInstantPassBuild();
        let macSession;
        let macTrackers = [];
        hooks.onStartDebugging = async (_f, cfg, ctl) => {
            macSession = { id: 'vsx-mac-finalizer-1', name: cfg.name, configuration: cfg };
            macTrackers = ctl.createTrackers(macSession);
            ctl.fireStart(macSession);
            for (const t of macTrackers) {
                t.onDidSendMessage?.({ type: 'response', command: 'launch', success: true });
            }
            return true;
        };
        await runCmd('vsxcode.sidebar.buildAndRun');
        // Hold the atomic rename open after session teardown so only pendingRunFinalizers keeps Clean DerivedData busy.
        hooks.renameDelayMs = 250;
        hooks.renameFinishedAt = 0;
        for (const t of macTrackers) {
            t.onWillReceiveMessage?.({ type: 'request', command: 'disconnect' });
            t.onWillStopSession?.();
        }
        endDebugEmitter.fire(macSession);
        await new Promise((r) => setTimeout(r, 20));
        warnings.length = 0;
        await runCmd('vsxcode.sidebar.cleanDerivedData');
        const busyDuringFinalize = warnings.some((w) => w.includes('Cannot clean DerivedData'));
        const deactStart = Date.now();
        await extension.deactivate();
        const deactEnd = Date.now();
        out.busyFinalizeAndDeactivate = {
            busyDuringFinalize,
            deactWaitedMs: deactEnd - deactStart,
            awaitedPastRename: hooks.renameFinishedAt > 0 && deactEnd >= hooks.renameFinishedAt,
        };
    }

    process.stdout.write(`${JSON.stringify(out)}\n`);
}

function checkBuildAndRunOrchestration(tmpRoot) {
    console.log('compiled extension.js Build & Run orchestration (isolated HOME + stubbed vscode)');
    const fakeHome = path.join(tmpRoot, 'orch-home');
    const fakeTmp = path.join(tmpRoot, 'orch-tmp');
    const fakeBin = path.join(tmpRoot, 'orch-bin');
    const ws = path.join(tmpRoot, 'orch-workspace');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeTmp, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(path.join(ws, 'VSXcodeCheck.xcodeproj'), { recursive: true });

    const bgFixture = path.join(__dirname, 'fixtures', 'background-build');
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
    fs.writeFileSync(path.join(ws, 'Package.swift'), '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "VSXcodeCheck")\n');
    // Stand-in xcrun + plutil on PATH for TaskTerminal shell commands (simctl/devicectl launch)
    fs.writeFileSync(path.join(fakeBin, 'plutil'), '#!/bin/sh\necho "com.example.vsxcodecheck"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, 'xcrun'), `#!/usr/bin/env node
const mode = process.env.MOCK_XCRUN_MODE || '';
if (mode === 'launch-sleep') { setTimeout(() => process.exit(0), 10000); return; }
if (mode === 'launch-exit-0-fast') { setTimeout(() => process.exit(0), 40); return; }
process.exit(0);
`, { mode: 0o755 });

    const child = spawnSync(process.execPath, [__filename, '--extension-orch-child', JSON.stringify({ workspace: ws })], {
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, HOME: fakeHome, TMPDIR: fakeTmp, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    if (child.status !== 0) {
        report(false, 'extension orchestration child completed', `exit=${child.status} stderr=${(child.stderr || '').slice(0, 600)}`);
        return;
    }
    const r = JSON.parse(child.stdout.trim());

    report(r.midBuildRace.buildCount === 2 && r.midBuildRace.installCalls === 0,
        'mid-build restart race: Build 1 delayed exit 0 does not resolve Build 2 (exiting 65) or trigger install',
        JSON.stringify(r.midBuildRace));
    report(r.preResolveEnd.elapsedMs < 1000,
        'executeTaskAndWait resolves pre-resolve onDidEndTask abort immediately without hanging',
        `${r.preResolveEnd.elapsedMs}ms`);
    report(r.fetchTasksCancel.buildsStarted === 1 && r.fetchTasksCancel.ensureBuilds === 1 && !r.fetchTasksCancel.ensureBuildTerminated,
        'cancelling during fetchTasks or ensureProjectData lets only the latest run start Build without cancelling it',
        JSON.stringify(r.fetchTasksCancel));
    report(
        r.scopedStop.stoppedSessions.includes('vsx-mac-1')
            && !r.scopedStop.stoppedSessions.includes('<UNSCOPED>')
            && !r.scopedStop.stoppedSessions.includes('unrelated-node-1'),
        'cancelActiveRun stops only owned VSXcode sessions and never stops or adopts an unrelated debug session',
        JSON.stringify(r.scopedStop.stoppedSessions)
    );
    report(
        !r.simStartThrow.threw && r.simStartThrow.redBanner
            && r.simStartThrow.status === 'failed' && r.simStartThrow.hasErrLog
            && r.simStartThrow.activeTasks === 0,
        'Simulator startDebugging throw is caught, terminates console task, prints red failure banner, and records failed launch',
        JSON.stringify(r.simStartThrow)
    );
    report(
        !r.devStartFail.threw && r.devStartFail.throwStatus === 'failed' && r.devStartFail.throwHasErr
            && r.devStartFail.falseRedBanner && r.devStartFail.falseStatus === 'failed'
            && r.devStartFail.activeTasks === 0,
        'Device startDebugging throw and !started both print red banner, terminate console task, and record failed launch',
        JSON.stringify(r.devStartFail)
    );
    report(
        r.cancelMidAttach.status === 'cancelled' && r.cancelMidAttach.preservedPriorFail && !r.cancelMidAttach.cleanWarnedBusy,
        'cancel mid-attach (!started) cleans activeAppAttachSessions and records cancelled',
        JSON.stringify(r.cancelMidAttach)
    );
    report(
        r.simEarlyExit0.bannerFailed && r.simEarlyExit0.status === 'failed' && r.simEarlyExit0.exitCode === 1,
        'Simulator Build & Run wires expectsDebuggerAttach so pre-attach exit 0 records failed (exitCode 1)',
        JSON.stringify(r.simEarlyExit0)
    );
    report(
        !r.macFastCrash.printedSucceeded && r.macFastCrash.status === 'failed' && r.macFastCrash.crashReason === 'Fatal error: boom',
        'Mac fast crash before startDebugging resolves skips APP LAUNCH SUCCEEDED and records crashReason',
        JSON.stringify(r.macFastCrash)
    );
    report(
        !r.macUnclaimed.a_suc && r.macUnclaimed.a_status === 'cancelled'
            && r.macUnclaimed.b_suc && r.macUnclaimed.b_status === 'passed'
            && !r.macUnclaimed.c_suc && r.macUnclaimed.c_status === 'passed' && !r.macUnclaimed.c_cleanBusy,
        'Mac unclaimed fallback handles !ownedSession (cancelled), tracked:false clean stop (passed), and pre-resolve termination without wedging Clean',
        JSON.stringify(r.macUnclaimed)
    );
    report(
        r.macStartError.status === 'failed' && r.macStartError.hasErrLog,
        'Mac startDebugging throw logs error into launch.log and records failed',
        JSON.stringify(r.macStartError)
    );
    report(
        r.macMidCancel.status === 'cancelled' && r.macMidCancel.priorFailPreserved,
        'cancelActiveRun mid-Mac-launch (running=false after tracker claimed) records cancelled instead of failed',
        JSON.stringify(r.macMidCancel)
    );
    report(
        r.installFailures.simBanner && r.installFailures.simKind === 'launch' && r.installFailures.simStatus === 'failed'
            && r.installFailures.simExit === 127 && r.installFailures.simHasStderr
            && r.installFailures.devBanner && r.installFailures.devKind === 'launch' && r.installFailures.devStatus === 'failed'
            && r.installFailures.devExit === 1 && r.installFailures.devHasStderr,
        'failed simctl install and devicectlInstall record failed launch Run Records with stderr and normalized exitCode',
        JSON.stringify(r.installFailures)
    );
    report(
        r.devDapPid.status === 'passed' && r.devDapPid.pid === 42424,
        'Device dyldTracker DAP process event sets launch.pid on LaunchRunRecord',
        JSON.stringify(r.devDapPid)
    );
    report(
        r.busyInstall.busyDuringInstall
            && r.busyFinalizeAndDeactivate.busyDuringFinalize
            && r.busyFinalizeAndDeactivate.awaitedPastRename,
        'Clean DerivedData warns busy during active install and in-flight Mac finalize, and deactivate() awaits pendingRunFinalizers',
        JSON.stringify({ install: r.busyInstall, finalize: r.busyFinalizeAndDeactivate })
    );

    // Isolated deactivate() race checks (fresh extension module instances)
    const runOrchMode = (mode, label) => {
        const modeHome = path.join(tmpRoot, `orch-home-${mode}`);
        fs.mkdirSync(modeHome, { recursive: true });
        const res = spawnSync(process.execPath, [__filename, '--extension-orch-child', JSON.stringify({ workspace: ws, mode })], {
            encoding: 'utf8',
            timeout: 60000,
            env: { ...process.env, HOME: modeHome, TMPDIR: fakeTmp, PATH: `${fakeBin}:${process.env.PATH}` },
        });
        if (res.status !== 0) {
            report(false, `${label} child completed`, `exit=${res.status} stderr=${(res.stderr || '').slice(0, 600)}`);
            return null;
        }
        return JSON.parse(res.stdout.trim());
    };
    const deactBuild = runOrchMode('deactivate-mid-build', 'deactivate mid-build');
    if (deactBuild) {
        report(
            deactBuild.terminatedByDeactivate && deactBuild.installCalls === 0 && deactBuild.debugStarts === 0,
            'deactivate() mid-build terminates buildExecution and invalidates currentRunId so exitCode 0 never advances to install or debug',
            JSON.stringify(deactBuild)
        );
    }
    const deactInstall = runOrchMode('deactivate-mid-install', 'deactivate mid-install');
    if (deactInstall) {
        report(
            deactInstall.latestKind === undefined && deactInstall.lastFailureId === undefined && !deactInstall.installFailedBanner,
            'deactivate() mid-install invalidates currentRunId so install rejection skips recordInstallFailure and APP INSTALL FAILED',
            JSON.stringify(deactInstall)
        );
    }
}

(async () => {
    if (process.argv[2] === '--multi-window-child') {
        const spec = JSON.parse(process.argv[3]);
        const ids = [];
        for (let i = 0; i < spec.count; i += 1) {
            const session = startRun(makeBaseOptions(spec.workspace, spec.runsBase, { kind: spec.kind }));
            ids.push(session.id);
            if (spec.kind === 'test') {
                await session.finish({
                    status: spec.status,
                    exitCode: spec.status === 'failed' ? 65 : 0,
                    passed: spec.status === 'passed' ? 1 : 0,
                    failed: spec.status === 'failed' ? 1 : 0,
                    skipped: 0,
                    failures: [],
                    tests: [],
                });
            } else {
                await session.finish({
                    status: spec.status,
                    exitCode: spec.status === 'failed' ? 1 : 0,
                });
            }
        }
        process.stdout.write(`${JSON.stringify({ pid: process.pid, ids })}\n`);
        return;
    }
    if (process.argv[2] === '--task-provider-child') {
        await runTaskProviderChild(JSON.parse(process.argv[3]));
        return;
    }
    if (process.argv[2] === '--extension-orch-child') {
        await runExtensionOrchChild(JSON.parse(process.argv[3]));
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
        await checkDapObserversAndLaunchOutcome(tmpRoot);
        checkTaskProviderIntegration(tmpRoot);
        await checkTestControllerIntegration(tmpRoot);
        checkBuildAndRunOrchestration(tmpRoot);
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
