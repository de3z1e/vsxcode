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
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');

const {
    MAX_LAUNCH_TAIL_LINES,
    MAX_LINE_BYTES,
    MAX_LOG_BYTES,
    MAX_RETAINED_RUNS,
    RUN_RECORD_SCHEMA_VERSION,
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
}

// ── 7. Live Xcode 27+ failing Swift + linker error probe under temp dir ──────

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
