#!/usr/bin/env node
/**
 * Failure Context check: selector precedence, Markdown formatting, UTF-8 8 KB cap,
 * manifest contributions, and end-to-end `vsxcode.copyFailureContext` command execution.
 *
 * Usage: npm run test:failure-context
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const {
    MAX_FAILURE_CONTEXT_BYTES,
    MAX_DIAGNOSTIC_ITEMS,
    MAX_FALLBACK_WARNINGS,
    MAX_LAUNCH_TAIL_LINES_IN_CONTEXT,
    selectRunForContext,
    readSelectedRunForContext,
    formatFailureContext,
} = require(path.join(ROOT, 'out', 'utils/failureContext.js'));
const { startRun, runsPathForWorkspace } = require(path.join(ROOT, 'out', 'utils/runRecords.js'));
const { runSteps } = require(path.join(__dirname, 'lib/extension-harness.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function makeSummary(overrides) {
    const id = overrides.id || '20261204T100000.000Z-build-0001';
    const kind = overrides.kind || 'build';
    return {
        id,
        kind,
        status: 'passed',
        startedAt: '2026-12-04T10:00:00.000Z',
        endedAt: '2026-12-04T10:00:02.000Z',
        durationMs: 2000,
        exitCode: 0,
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'simulator', name: 'iPhone 17', udid: 'SIM-1234' },
        bundleId: 'com.example.MyApp',
        recordPath: `/tmp/runs/${id}.json`,
        logPath: `/tmp/runs/${id}.log`,
        ...overrides,
    };
}

function makeBaseRecord(overrides) {
    const id = overrides.id || '20261204T100000.000Z-build-0001';
    const kind = overrides.kind || 'build';
    return {
        schemaVersion: 1,
        id,
        kind,
        status: 'failed',
        writerPid: process.pid,
        startedAt: '2026-12-04T10:00:00.000Z',
        endedAt: '2026-12-04T10:00:02.000Z',
        durationMs: 2000,
        exitCode: 65,
        workspacePath: '/tmp/MyApp',
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'simulator', name: 'iPhone 17', udid: 'SIM-1234' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        xcodeVersion: '27.2',
        logPath: `/tmp/runs/${id}.log`,
        recordPath: `/tmp/runs/${id}.json`,
        truncated: false,
        ...overrides,
    };
}

// ── 1. package.json contributions ────────────────────────────────────────────

function checkManifest() {
    console.log('package.json contributions');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const cmds = pkg.contributes?.commands || [];
    const copyFailureCmd = cmds.find((c) => c.command === 'vsxcode.copyFailureContext');
    report(
        copyFailureCmd
            && copyFailureCmd.title === 'VSXcode: Copy Failure Context for AI Agent'
            && copyFailureCmd.shortTitle === 'Copy Failure Context for AI Agent',
        'contributes vsxcode.copyFailureContext command with expected title and shortTitle',
        copyFailureCmd ? `title=${copyFailureCmd.title}, shortTitle=${copyFailureCmd.shortTitle}` : 'missing'
    );
    const copyPromptCmd = cmds.find((c) => c.command === 'vsxcode.sidebar.copyAgentPrompt');
    report(Boolean(copyPromptCmd), 'preserves vsxcode.sidebar.copyAgentPrompt command');
    const connectAgentCmd = cmds.find((c) => c.command === 'vsxcode.connectAgent');
    report(
        connectAgentCmd
            && connectAgentCmd.title === 'VSXcode: Connect AI Agent'
            && connectAgentCmd.shortTitle === 'Connect AI Agent'
            && connectAgentCmd.icon === '$(sparkle)',
        'contributes vsxcode.connectAgent command with sparkle icon',
        connectAgentCmd ? `title=${connectAgentCmd.title}, icon=${connectAgentCmd.icon}` : 'missing'
    );

    const viewTitle = pkg.contributes?.menus?.['view/title'] || [];
    const navButtons = viewTitle.filter((m) => typeof m.group === 'string' && m.group.startsWith('navigation@'));
    const connectNavEntry = viewTitle.find((m) => m.command === 'vsxcode.connectAgent');
    const overflowEntry = viewTitle.find((m) => m.command === 'vsxcode.copyFailureContext');
    const copyPromptOverflow = viewTitle.find((m) => m.command === 'vsxcode.sidebar.copyAgentPrompt');
    report(
        navButtons.length === 6
            && connectNavEntry
            && connectNavEntry.when === 'view == vsxcode.sidebar'
            && connectNavEntry.group === 'navigation@6'
            && overflowEntry
            && overflowEntry.when === 'view == vsxcode.sidebar'
            && overflowEntry.group === '1_agent@1'
            && copyPromptOverflow
            && copyPromptOverflow.when === 'view == vsxcode.sidebar'
            && copyPromptOverflow.group === '1_agent@2',
        'places vsxcode.connectAgent on navigation@6 and keeps failure context + agent prompt in 1_agent overflow menu',
        `nav=${navButtons.length}, connect=${connectNavEntry?.group}, failure=${overflowEntry?.group}, prompt=${copyPromptOverflow?.group}`
    );

    const palette = pkg.contributes?.menus?.commandPalette || [];
    const paletteEntry = palette.find((m) => m.command === 'vsxcode.copyFailureContext');
    const connectPaletteEntry = palette.find((m) => m.command === 'vsxcode.connectAgent');
    report(
        paletteEntry && paletteEntry.when === 'vsxcode.hasXcodeProject'
            && connectPaletteEntry && connectPaletteEntry.when === 'vsxcode.hasXcodeProject',
        'gates vsxcode.copyFailureContext and vsxcode.connectAgent in commandPalette on vsxcode.hasXcodeProject',
        `failure=${paletteEntry?.when}, connect=${connectPaletteEntry?.when}`
    );
}

// ── 2. selectRunForContext precedence ────────────────────────────────────────

function checkSelectionPrecedence() {
    console.log('selectRunForContext precedence');
    report(selectRunForContext(undefined) === undefined, 'undefined index yields undefined');

    const failedBuild = makeSummary({ id: '20261204T100001.000Z-build-0001', kind: 'build', status: 'failed', exitCode: 65 });
    const passedBuild = makeSummary({ id: '20261204T100002.000Z-build-0002', kind: 'build', status: 'passed', exitCode: 0 });
    const runningBuild = makeSummary({ id: '20261204T100002.000Z-build-0002', kind: 'build', status: 'running', exitCode: undefined });
    const cancelledBuild = makeSummary({ id: '20261204T100002.000Z-build-0002', kind: 'build', status: 'cancelled', exitCode: undefined });
    const failedTest = makeSummary({ id: '20261204T100001.000Z-test-0001', kind: 'test', status: 'failed', exitCode: 65 });
    const passedTest = makeSummary({ id: '20261204T100003.000Z-test-0003', kind: 'test', status: 'passed', exitCode: 0 });
    const failedLaunch = makeSummary({ id: '20261204T100004.000Z-launch-0004', kind: 'launch', status: 'failed', exitCode: 1 });
    const passedLaunch = makeSummary({ id: '20261204T100004.000Z-launch-0004', kind: 'launch', status: 'passed', exitCode: 0 });

    // Rule 1: latest failed across each kind
    const r1b = selectRunForContext({ schemaVersion: 1, latest: failedBuild, byKind: { build: failedBuild }, lastFailure: failedBuild });
    const r1t = selectRunForContext({ schemaVersion: 1, latest: failedTest, byKind: { test: failedTest }, lastFailure: failedTest });
    const r1l = selectRunForContext({ schemaVersion: 1, latest: failedLaunch, byKind: { launch: failedLaunch }, lastFailure: failedLaunch });
    report(
        r1b?.summary.id === failedBuild.id && r1b.reason === 'failure'
            && r1t?.summary.id === failedTest.id && r1t.reason === 'failure'
            && r1l?.summary.id === failedLaunch.id && r1l.reason === 'failure',
        'selects latest as failure when latest failed (build, test, launch)'
    );

    // Rule 2: passing run of a DIFFERENT kind does not clear lastFailure
    const r2DiffKind = selectRunForContext({
        schemaVersion: 1,
        latest: passedBuild,
        byKind: { build: passedBuild, test: failedTest },
        lastFailure: failedTest,
    });
    report(
        r2DiffKind?.summary.id === failedTest.id && r2DiffKind.reason === 'failure',
        'keeps unresolved test lastFailure when a newer build passed',
        r2DiffKind ? `${r2DiffKind.summary.kind}:${r2DiffKind.reason}` : 'undefined'
    );

    // Rule 2: newer running or cancelled run of SAME kind does not resolve lastFailure
    const r2Running = selectRunForContext({
        schemaVersion: 1,
        latest: runningBuild,
        byKind: { build: runningBuild },
        lastFailure: failedBuild,
    });
    const r2Cancelled = selectRunForContext({
        schemaVersion: 1,
        latest: cancelledBuild,
        byKind: { build: cancelledBuild },
        lastFailure: failedBuild,
    });
    report(
        r2Running?.summary.id === failedBuild.id && r2Running.reason === 'failure'
            && r2Cancelled?.summary.id === failedBuild.id && r2Cancelled.reason === 'failure',
        'keeps unresolved build lastFailure when newer build is running or cancelled'
    );

    // Rule 3: newer passing run of SAME kind resolves lastFailure -> falls back to latest ('latest')
    const r3SameKind = selectRunForContext({
        schemaVersion: 1,
        latest: passedBuild,
        byKind: { build: passedBuild },
        lastFailure: failedBuild,
    });
    report(
        r3SameKind?.summary.id === passedBuild.id && r3SameKind.reason === 'latest',
        'falls back to latest when a newer build passed after build lastFailure',
        r3SameKind ? `${r3SameKind.summary.id}:${r3SameKind.reason}` : 'undefined'
    );

    // Rule 3: earlier build failure resolved by passing build, then newer passing test is latest
    const r3EarlierResolved = selectRunForContext({
        schemaVersion: 1,
        latest: passedTest,
        byKind: { build: passedBuild, test: passedTest },
        lastFailure: failedBuild,
    });
    report(
        r3EarlierResolved?.summary.id === passedTest.id && r3EarlierResolved.reason === 'latest',
        'falls back to latest passing test when older build lastFailure was resolved by a passing build'
    );

    // Rule 1: paused-at-crash running launch (crashReason present) -> 'failure' immediately before Stop Debugging
    const pausedCrashLaunch = makeSummary({
        id: '20261204T100005.000Z-launch-0005',
        kind: 'launch',
        status: 'running',
        exitCode: undefined,
        crashReason: 'Fatal error: boom',
    });
    const r1Crash = selectRunForContext({
        schemaVersion: 1,
        latest: pausedCrashLaunch,
        byKind: { launch: pausedCrashLaunch },
    });
    report(
        r1Crash?.summary.id === pausedCrashLaunch.id && r1Crash.reason === 'failure',
        'selects running launch paused at a crash as failure immediately',
        r1Crash ? `${r1Crash.summary.id}:${r1Crash.reason}` : 'undefined'
    );

    // Rule 2: concurrent passing build while launch is still paused at a crash keeps selecting the paused crash
    const newerPassedBuild = makeSummary({ id: '20261204T100006.000Z-build-0006', kind: 'build', status: 'passed', exitCode: 0 });
    const newerFailedBuild = makeSummary({ id: '20261204T100006.000Z-build-0006', kind: 'build', status: 'failed', exitCode: 65 });
    const newerFailedTest = makeSummary({ id: '20261204T100007.000Z-test-0007', kind: 'test', status: 'failed', exitCode: 65 });
    const evenNewerPassedBuild = makeSummary({ id: '20261204T100008.000Z-build-0008', kind: 'build', status: 'passed', exitCode: 0 });
    const r2PausedVsPassBuild = selectRunForContext({
        schemaVersion: 1,
        latest: newerPassedBuild,
        byKind: { build: newerPassedBuild, launch: pausedCrashLaunch },
    });
    const r2PausedVsOlderFail = selectRunForContext({
        schemaVersion: 1,
        latest: newerPassedBuild,
        byKind: { build: newerPassedBuild, test: failedTest, launch: pausedCrashLaunch },
        lastFailure: failedTest,
    });
    const r2PausedVsNewerFail = selectRunForContext({
        schemaVersion: 1,
        latest: evenNewerPassedBuild,
        byKind: { build: evenNewerPassedBuild, test: newerFailedTest, launch: pausedCrashLaunch },
        lastFailure: newerFailedTest,
    });
    const r2PausedVsLatestFailBuild = selectRunForContext({
        schemaVersion: 1,
        latest: newerFailedBuild,
        byKind: { build: newerFailedBuild, launch: pausedCrashLaunch },
        lastFailure: newerFailedBuild,
    });
    report(
        r2PausedVsPassBuild?.summary.id === pausedCrashLaunch.id && r2PausedVsPassBuild.reason === 'failure'
            && r2PausedVsOlderFail?.summary.id === pausedCrashLaunch.id && r2PausedVsOlderFail.reason === 'failure'
            && r2PausedVsNewerFail?.summary.id === newerFailedTest.id && r2PausedVsNewerFail.reason === 'failure'
            && r2PausedVsLatestFailBuild?.summary.id === newerFailedBuild.id && r2PausedVsLatestFailBuild.reason === 'failure',
        'preserves active paused launch crash across concurrent passing builds and orders it against newer/older failures',
        JSON.stringify({
            passBuild: r2PausedVsPassBuild?.summary.id,
            olderFail: r2PausedVsOlderFail?.summary.id,
            newerFail: r2PausedVsNewerFail?.summary.id,
            latestFail: r2PausedVsLatestFailBuild?.summary.id,
        })
    );

    // Rule 3: clean workspace with only passing launch
    const r3Launch = selectRunForContext({
        schemaVersion: 1,
        latest: passedLaunch,
        byKind: { launch: passedLaunch },
    });
    report(
        r3Launch?.summary.id === passedLaunch.id && r3Launch.reason === 'latest',
        'falls back to latest launch when no failure exists'
    );
}

// ── 3. readSelectedRunForContext disk integration ────────────────────────────

async function checkDiskSelection(tmpRoot) {
    console.log('readSelectedRunForContext disk integration');
    const runsBase = path.join(tmpRoot, 'runs-base');
    const wsEmpty = path.join(tmpRoot, 'ws-empty');
    const wsActive = path.join(tmpRoot, 'ws-active');
    fs.mkdirSync(wsEmpty, { recursive: true });
    fs.mkdirSync(wsActive, { recursive: true });

    const empty = await readSelectedRunForContext(wsEmpty, runsBase);
    report(empty === undefined, 'returns undefined when workspace has no latest.json');

    // Failed build, then passing launch -> selects failed build
    const s1 = startRun({
        kind: 'build',
        buildAction: 'build',
        workspacePath: wsActive,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        devBundleId: false,
        runsBase,
    });
    s1.appendLog('/tmp/MyApp/App.swift:12:5: error: cannot find \'missing\' in scope\n');
    const failedBuildRec = await s1.finish({ status: 'failed', exitCode: 65 });

    const s2 = startRun({
        kind: 'launch',
        workspacePath: wsActive,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        runsBase,
    });
    s2.appendLog('Hello from app\n');
    const launchRec = await s2.finish({ status: 'passed', exitCode: 0 });

    const picked1 = await readSelectedRunForContext(wsActive, runsBase);
    report(
        picked1?.record.id === failedBuildRec.id && picked1.reason === 'failure',
        'reads unresolved failed build from disk even after a passing launch',
        picked1 ? `${picked1.record.id}:${picked1.reason}` : 'undefined'
    );

    // Delete lastFailure record file -> gracefully falls back to index.latest
    fs.rmSync(failedBuildRec.recordPath);
    const pickedStale = await readSelectedRunForContext(wsActive, runsBase);
    report(
        pickedStale?.record.id === launchRec.id && pickedStale.reason === 'latest',
        'falls back to index.latest when lastFailure recordPath is missing on disk',
        pickedStale ? `${pickedStale.record.id}:${pickedStale.reason}` : 'undefined'
    );

    // Delete latest record file too -> returns undefined without throwing
    fs.rmSync(launchRec.recordPath);
    const pickedGone = await readSelectedRunForContext(wsActive, runsBase);
    report(pickedGone === undefined, 'returns undefined cleanly when both record files are missing');

    // Failed launch -> passing launch clears lastFailure on disk -> selects passing launch as 'latest'
    const wsLaunch = path.join(tmpRoot, 'ws-launch');
    fs.mkdirSync(wsLaunch, { recursive: true });
    const lFail = startRun({
        kind: 'launch',
        workspacePath: wsLaunch,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        runsBase,
    });
    await lFail.finish({ status: 'failed', exitCode: 1 });
    const lPass = startRun({
        kind: 'launch',
        workspacePath: wsLaunch,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        runsBase,
    });
    const lPassRec = await lPass.finish({ status: 'passed', exitCode: 0 });
    const pickedAfterPass = await readSelectedRunForContext(wsLaunch, runsBase);
    report(
        pickedAfterPass?.record.id === lPassRec.id && pickedAfterPass.reason === 'latest',
        'passing launch clears earlier launch lastFailure so disk selection returns latest',
        pickedAfterPass ? `${pickedAfterPass.record.id}:${pickedAfterPass.reason}` : 'undefined'
    );

    // Paused-at-crash launch (status 'running' + updateMetadata({ crashReason })) selected immediately as 'failure'
    const lCrash = startRun({
        kind: 'launch',
        workspacePath: wsLaunch,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        runsBase,
        debounceMs: 5000,
    });
    lCrash.updateMetadata({ crashReason: 'Fatal error: boom' });
    await lCrash.flush();
    const pickedCrash = await readSelectedRunForContext(wsLaunch, runsBase);
    report(
        pickedCrash?.record.id === lCrash.id && pickedCrash.reason === 'failure'
            && pickedCrash.record.kind === 'launch' && pickedCrash.record.launch.crashReason === 'Fatal error: boom',
        'paused-at-crash launch is immediately selected from disk as failure before finish()',
        pickedCrash ? `${pickedCrash.record.status}:${pickedCrash.reason}:${pickedCrash.record.launch?.crashReason}` : 'undefined'
    );

    // Concurrent passing build while launch stays paused at crash must not hide the paused crash
    const bPassDuringCrash = startRun({
        kind: 'build',
        buildAction: 'build',
        workspacePath: wsLaunch,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        devBundleId: false,
        runsBase,
    });
    await bPassDuringCrash.finish({ status: 'passed', exitCode: 0 });
    const pickedCrashAfterBuild = await readSelectedRunForContext(wsLaunch, runsBase);
    report(
        pickedCrashAfterBuild?.record.id === lCrash.id && pickedCrashAfterBuild.reason === 'failure'
            && pickedCrashAfterBuild.record.launch?.crashReason === 'Fatal error: boom',
        'passing build while app is paused at a crash still selects the paused crash from disk',
        pickedCrashAfterBuild ? `${pickedCrashAfterBuild.record.id}:${pickedCrashAfterBuild.reason}` : 'undefined'
    );
    await lCrash.finish({ status: 'failed', exitCode: 1, crashReason: 'Fatal error: boom' });
    const lPassAfterCrash = startRun({
        kind: 'launch',
        workspacePath: wsLaunch,
        projectFile: 'MyApp.xcodeproj',
        schemeName: 'MyApp',
        targetName: 'MyApp',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        bundleId: 'com.example.MyApp',
        devBundleId: false,
        runsBase,
    });
    const lPassAfterCrashRec = await lPassAfterCrash.finish({ status: 'passed', exitCode: 0 });
    const pickedAfterRecovery = await readSelectedRunForContext(wsLaunch, runsBase);
    report(
        pickedAfterRecovery?.record.id === lPassAfterCrashRec.id && pickedAfterRecovery.reason === 'latest',
        'later passing launch clears the finished crash and returns latest',
        pickedAfterRecovery ? `${pickedAfterRecovery.record.id}:${pickedAfterRecovery.reason}` : 'undefined'
    );
}

// ── 4. formatFailureContext formatting & caps ────────────────────────────────

function checkFormatting() {
    console.log('formatFailureContext formatting');

    // 4a. Failed build with 28 errors (caps at 25), notes, dev bundle ID, inline newline sanitization
    const manyErrors = Array.from({ length: 28 }, (_, i) => ({
        severity: 'error',
        file: `/tmp/MyApp/File${i + 1}.swift`,
        line: i + 10,
        column: 4,
        targetName: 'MyApp',
        message: `error message ${i + 1}`,
        ...(i === 0 ? {
            notes: [{ file: '/tmp/MyApp/Proto.swift', line: 3, message: 'protocol requires function \'run()\'' }],
        } : {}),
    }));
    const buildFailedRec = makeBaseRecord({
        kind: 'build',
        status: 'failed',
        schemeName: 'MyApp\nInjected',
        devBundleId: true,
        build: {
            action: 'build',
            errorCount: 28,
            warningCount: 3,
            errors: manyErrors,
            warnings: [{ severity: 'warning', file: '/tmp/MyApp/W.swift', line: 1, message: 'unused var' }],
        },
    });
    const buildFailedMd = formatFailureContext(buildFailedRec, { reason: 'failure' });
    report(
        buildFailedMd.startsWith('## VSXcode Failure — Build (build)')
            && buildFailedMd.includes('`MyApp Injected`')
            && buildFailedMd.includes('Bundle ID: `com.example.MyApp` (dev) | Xcode: 27.2')
            && buildFailedMd.includes('kind=build | status=failed | exitCode=65 | duration=2000ms | endedAt=2026-12-04T10:00:02.000Z')
            && buildFailedMd.includes('`/tmp/MyApp/File1.swift:10:4` [MyApp]: error message 1')
            && buildFailedMd.includes("  - note (`/tmp/MyApp/Proto.swift:3`): protocol requires function 'run()'")
            && buildFailedMd.includes('`/tmp/MyApp/File25.swift:34:4`')
            && !buildFailedMd.includes('File26.swift')
            && buildFailedMd.includes('... and 3 more error(s)'),
        `formats failed build with metadata, notes, and ${MAX_DIAGNOSTIC_ITEMS}-error cap`
    );

    // 4b. Passing build with 7 warnings -> Latest run label and 5-warning cap
    const buildPassRec = makeBaseRecord({
        kind: 'build',
        status: 'passed',
        exitCode: 0,
        build: {
            action: 'build-for-testing',
            errorCount: 0,
            warningCount: 7,
            errors: [],
            warnings: Array.from({ length: 7 }, (_, i) => ({
                severity: 'warning',
                file: `/tmp/MyApp/Warn${i + 1}.swift`,
                line: i + 1,
                message: `warning ${i + 1}`,
            })),
        },
    });
    const buildPassMd = formatFailureContext(buildPassRec, { reason: 'latest' });
    report(
        buildPassMd.startsWith('## VSXcode Latest run — Build (build-for-testing)')
            && buildPassMd.includes('Warn5.swift')
            && !buildPassMd.includes('Warn6.swift')
            && buildPassMd.includes('... and 2 more warning(s)'),
        `formats passing build as Latest run with ${MAX_FALLBACK_WARNINGS}-warning cap`
    );

    // 4b2. Failed build with 0 structured errors and 1 warning -> shows warning AND points to logPath
    const buildWarnOnlyFailRec = makeBaseRecord({
        kind: 'build',
        status: 'failed',
        exitCode: 65,
        build: {
            action: 'build',
            errorCount: 0,
            warningCount: 1,
            errors: [],
            warnings: [{ severity: 'warning', file: '/tmp/MyApp/Warn1.swift', line: 2, message: 'deprecated call' }],
        },
    });
    const buildWarnOnlyFailMd = formatFailureContext(buildWarnOnlyFailRec, { reason: 'failure' });
    report(
        buildWarnOnlyFailMd.includes('deprecated call')
            && buildWarnOnlyFailMd.includes('No structured compiler diagnostics extracted'),
        'surfaces warnings and logPath fallback when failed build has errorCount=0'
    );

    // 4c. Failing tests (27 failures -> cap at 25, XCTest + Swift Testing IDs)
    const testFailRec = makeBaseRecord({
        kind: 'test',
        status: 'failed',
        exitCode: 65,
        test: {
            passed: 10,
            failed: 27,
            skipped: 1,
            failures: Array.from({ length: 27 }, (_, i) => ({
                id: i === 0 ? 'MyAppTests/MathSuite/adds()' : `MyAppTests/Case${i}/testFail`,
                durationMs: 12,
                messages: [{ text: `assertion ${i + 1}`, file: `/tmp/MyApp/Tests${i + 1}.swift`, line: 40 + i }],
            })),
            tests: [],
        },
    });
    const testFailMd = formatFailureContext(testFailRec);
    report(
        testFailMd.startsWith('## VSXcode Failure — Tests')
            && testFailMd.includes('### Test results (10 passed, 27 failed, 1 skipped)')
            && testFailMd.includes('`MyAppTests/MathSuite/adds()` (12ms)')
            && testFailMd.includes('  - `/tmp/MyApp/Tests1.swift:40`: assertion 1')
            && !testFailMd.includes('Case25/testFail')
            && testFailMd.includes('... and 2 more failing test(s)'),
        'formats failing tests with counts, Swift Testing/XCTest IDs, file:line, and 25-item cap'
    );

    // 4d. Compile-failing test run (test.buildErrors populated)
    const testCompileFailRec = makeBaseRecord({
        kind: 'test',
        status: 'failed',
        exitCode: 65,
        test: {
            passed: 0,
            failed: 0,
            skipped: 0,
            failures: [],
            tests: [],
            buildErrors: [{
                severity: 'error',
                file: '/tmp/MyApp/BrokenTest.swift',
                line: 9,
                column: 12,
                targetName: 'MyAppTests',
                message: 'cannot find type \'Missing\' in scope',
            }],
        },
    });
    const testCompileFailMd = formatFailureContext(testCompileFailRec);
    report(
        testCompileFailMd.includes('### Build errors during test run (1)')
            && testCompileFailMd.includes('`/tmp/MyApp/BrokenTest.swift:9:12` [MyAppTests]: cannot find type \'Missing\' in scope'),
        'formats compile-failing test run buildErrors'
    );

    // 4e. Failed test run with zero parsed failures/buildErrors but buildWarnings present
    const testWarnOnlyFailRec = makeBaseRecord({
        kind: 'test',
        status: 'failed',
        exitCode: 65,
        test: {
            passed: 0,
            failed: 0,
            skipped: 0,
            failures: [],
            tests: [],
            buildWarnings: [{ severity: 'warning', file: '/tmp/MyApp/W.swift', line: 5, message: 'deprecated API' }],
        },
    });
    const testWarnOnlyFailMd = formatFailureContext(testWarnOnlyFailRec);
    report(
        testWarnOnlyFailMd.includes('### Build warnings during test run (1)')
            && testWarnOnlyFailMd.includes('deprecated API')
            && testWarnOnlyFailMd.includes('No structured test failures extracted'),
        'surfaces test.buildWarnings and logPath fallback when failed test has no failures or buildErrors'
    );

    // 4f. Launch record with 50 tailLines (capped to 40) and triple backticks inside output
    const tail50 = Array.from({ length: 50 }, (_, i) => (i === 45 ? 'literal ``` fence in app log' : `app line ${i + 1}`));
    const launchRec = makeBaseRecord({
        kind: 'launch',
        status: 'running',
        exitCode: undefined,
        endedAt: undefined,
        durationMs: undefined,
        launch: {
            pid: 43210,
            logLineCount: 120,
            tailLines: tail50,
        },
    });
    const launchMd = formatFailureContext(launchRec, { reason: 'latest' });
    report(
        launchMd.startsWith('## VSXcode Latest run — App Launch')
            && launchMd.includes('Bundle ID: `com.example.MyApp` | PID: 43210 | Lines captured: 120')
            && launchMd.includes(`Showing last ${MAX_LAUNCH_TAIL_LINES_IN_CONTEXT} of 120 line(s)`)
            && !launchMd.includes('app line 10\n')
            && launchMd.includes('app line 11\n')
            && launchMd.includes('app line 50\n')
            && launchMd.includes('\n````\n')
            && launchMd.endsWith('\n````'),
        `formats launch record with PID, last ${MAX_LAUNCH_TAIL_LINES_IN_CONTEXT} lines, and safe 4-backtick fence`
    );

    // 4g. Paused-at-crash launch (status 'running' + multi-line crashReason) defaults to Failure and sanitizes Crash line
    const pausedCrashRec = makeBaseRecord({
        kind: 'launch',
        status: 'running',
        exitCode: undefined,
        endedAt: undefined,
        durationMs: undefined,
        launch: {
            pid: 54321,
            crashReason: 'Fatal error: boom\nsecond line',
            logLineCount: 2,
            tailLines: ['starting up', 'about to crash'],
        },
    });
    const pausedCrashMd = formatFailureContext(pausedCrashRec);
    report(
        pausedCrashMd.startsWith('## VSXcode Failure — App Launch')
            && pausedCrashMd.includes('- Crash: Fatal error: boom second line')
            && pausedCrashMd.includes('about to crash'),
        'formats paused-at-crash launch as Failure by default and renders sanitized Crash line'
    );
}

// ── 5. UTF-8 8 KB cap, tiny maxBytes, and fence balance ──────────────────────

function countFenceLines(md, fence) {
    return md.split('\n').filter((line) => line === fence).length;
}

function checkByteCaps() {
    console.log('UTF-8 8 KB cap & truncation boundaries');

    // 5a. Oversized build errors with 4-byte emoji + 3-byte CJK
    const hugeBuild = makeBaseRecord({
        kind: 'build',
        status: 'failed',
        build: {
            action: 'build',
            errorCount: 25,
            warningCount: 0,
            errors: Array.from({ length: 25 }, (_, i) => ({
                severity: 'error',
                file: `/tmp/MyApp/Unicode${i}.swift`,
                line: i + 1,
                message: `${'🚀日本語エラー'.repeat(60)} #${i}`,
            })),
            warnings: [],
        },
    });
    const cappedBuild = formatFailureContext(hugeBuild);
    const cappedBuildBytes = Buffer.byteLength(cappedBuild, 'utf8');
    report(
        cappedBuildBytes <= MAX_FAILURE_CONTEXT_BYTES
            && !cappedBuild.includes('\uFFFD')
            && cappedBuild.includes('truncated to 8192 bytes')
            && cappedBuild.includes(hugeBuild.recordPath),
        'caps oversized multi-byte UTF-8 build context to <= 8 KB without U+FFFD',
        `${cappedBuildBytes} bytes`
    );

    // 5b. Oversized launch log -> <= 8 KB, no U+FFFD, balanced Markdown fences
    const hugeLaunch = makeBaseRecord({
        kind: 'launch',
        status: 'failed',
        exitCode: 1,
        launch: {
            pid: 999,
            logLineCount: 40,
            tailLines: Array.from({ length: 40 }, (_, i) => `line-${i}: ${'🔥データ'.repeat(40)}`),
        },
    });
    const cappedLaunch = formatFailureContext(hugeLaunch);
    const cappedLaunchBytes = Buffer.byteLength(cappedLaunch, 'utf8');
    const launchFenceCount = countFenceLines(cappedLaunch, '```');
    report(
        cappedLaunchBytes <= MAX_FAILURE_CONTEXT_BYTES
            && !cappedLaunch.includes('\uFFFD')
            && launchFenceCount === 2
            && cappedLaunch.includes('truncated to 8192 bytes'),
        'caps oversized launch context to <= 8 KB with balanced closing fence and no U+FFFD',
        `${cappedLaunchBytes} bytes, fences=${launchFenceCount}`
    );

    // 5c. Sweep maxBytes around opening and closing fence boundaries to verify fences stay balanced everywhere
    const smallLaunch = makeBaseRecord({
        kind: 'launch',
        status: 'failed',
        exitCode: 1,
        launch: {
            pid: 123,
            logLineCount: 4,
            tailLines: ['alpha line one', 'beta line two', 'gamma line three', 'delta line four'],
        },
    });
    const fullSmall = formatFailureContext(smallLaunch, { maxBytes: 100_000 });
    const fullBytes = Buffer.byteLength(fullSmall, 'utf8');
    let sweepOk = true;
    let sweepDetail = '';
    for (let cap = 1; cap <= fullBytes + 5; cap += 1) {
        const out = formatFailureContext(smallLaunch, { maxBytes: cap });
        const len = Buffer.byteLength(out, 'utf8');
        const fences = countFenceLines(out, '```');
        if (len > cap || out.includes('\uFFFD') || (fences !== 0 && fences !== 2)) {
            sweepOk = false;
            sweepDetail = `cap=${cap}, len=${len}, fences=${fences}`;
            break;
        }
    }
    report(
        sweepOk,
        `every byte cap from 1..${fullBytes + 5} preserves <= maxBytes, valid UTF-8, and balanced fences`,
        sweepDetail || 'all balanced'
    );
}

// ── 6. End-to-end command execution via extension-harness.js ─────────────────

async function checkCommandEndToEnd(tmpRoot) {
    console.log('vsxcode.copyFailureContext end-to-end command (isolated HOME via extension-harness)');
    const fakeHome = path.join(tmpRoot, 'cmd-home');
    const ws = path.join(tmpRoot, 'cmd-workspace');
    const statePath = path.join(tmpRoot, 'cmd-state.json');
    fs.mkdirSync(fakeHome, { recursive: true });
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
    // Package-mode manifest avoids SourceKit-LSP startup so this check runs with no Xcode required.
    fs.writeFileSync(
        path.join(ws, 'Package.swift'),
        '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "VSXcodeCheck")\n'
    );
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

    const env = { HOME: fakeHome };
    const realRunsDir = runsPathForWorkspace(ws);

    // 6a. Empty workspace -> informative toast, nothing copied to clipboard
    const emptyRes = runSteps({ root: ws, statePath }, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.copyFailureContext' },
        { kind: 'deactivate' },
    ], { environment: env });
    const emptyEvents = emptyRes[1].events;
    const emptyClip = emptyEvents.filter((e) => e.type === 'clipboard');
    const emptyInfo = emptyEvents.filter((e) => e.type === 'info');
    report(
        emptyClip.length === 0
            && emptyInfo.some((e) => e.message === 'VSXcode: no build, test, or launch run recorded for this workspace yet.'),
        'shows empty-workspace message and writes nothing to clipboard when no run exists',
        emptyInfo.map((e) => e.message).join('; ')
    );

    // 6b. Populate a failed build Run Record under fakeHome -> copies structured failure Markdown
    const fakeRunsBase = path.join(fakeHome, 'Library', 'Developer', 'VSCode', 'Runs');
    const session = startRun({
        kind: 'build',
        buildAction: 'build',
        workspacePath: ws,
        projectFile: 'VSXcodeCheck.xcodeproj',
        schemeName: 'VSXcodeCheckMain',
        targetName: 'VSXcodeCheckMain',
        configuration: 'Debug',
        destination: { type: 'mac', name: 'My Mac' },
        devBundleId: false,
        runsBase: fakeRunsBase,
    });
    session.appendLog(`${ws}/Sources/App.swift:7:9: error: cannot find 'brokenSymbol' in scope\n`);
    const rec = await session.finish({ status: 'failed', exitCode: 65 });

    const popRes = runSteps({ root: ws, statePath }, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.copyFailureContext' },
        { kind: 'deactivate' },
    ], { environment: env });
    const popEvents = popRes[1].events;
    const popClip = popEvents.find((e) => e.type === 'clipboard');
    const popInfo = popEvents.find((e) => e.type === 'info');
    report(
        popClip
            && popClip.text.startsWith('## VSXcode Failure — Build (build)')
            && popClip.text.includes("cannot find 'brokenSymbol' in scope")
            && popClip.text.includes(rec.recordPath)
            && popInfo?.message === 'VSXcode: copied failed build context (VSXcodeCheckMain) to the clipboard.',
        'copies formatted failed build context to clipboard and notifies user',
        popInfo?.message || 'no info toast'
    );
    report(!fs.existsSync(realRunsDir), 'writes nothing under real ~/Library/Developer/VSCode/Runs');
}

async function main() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-failure-context-'));
    try {
        checkManifest();
        checkSelectionPrecedence();
        await checkDiskSelection(tmpRoot);
        checkFormatting();
        checkByteCaps();
        await checkCommandEndToEnd(tmpRoot);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    if (failures > 0) {
        console.log(`\n${failures} failure context check failure(s).`);
        process.exit(1);
    }
    console.log('\nFailure context check OK.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
