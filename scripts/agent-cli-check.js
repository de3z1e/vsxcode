#!/usr/bin/env node
/**
 * Integration tests for the headless/routed `vsxcode` CLI (`mcp`, `sync`, `check`)
 * and upgrade-proof POSIX launcher shim.
 * Isolates HOME, VSXCODE_BIN_DIR, VSXCODE_SOCKETS_DIR, and VSXCODE_FORMAT_DIR
 * into a temporary directory so ~/Library/Developer/VSCode/ is never touched.
 *
 * Usage: npm run test:agent-cli
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI_PATH = path.join(OUT, 'cli', 'vsxcodeCli.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;

const {
    buildLauncherScript,
    defaultLauncherBinDir,
    defaultLauncherPath,
    ensureLauncherShim
} = require(path.join(OUT, 'agent', 'launcher.js'));
const { startWorkspaceSocketServer } = require(path.join(OUT, 'agent', 'socketBridge.js'));
const { toolError } = require(path.join(OUT, 'agent', 'tools.js'));
const { writeMaterializedFormatConfig } = require(path.join(OUT, 'agent', 'formatConfig.js'));
const { parseGitPorcelainZ, parseSwiftFormatStderr } = require(CLI_PATH);

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function writeFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
}

function runSync(bin, args, { cwd, env, input, timeout = 120_000 } = {}) {
    return cp.spawnSync(bin, args, {
        cwd,
        env,
        input,
        encoding: 'utf8',
        timeout,
        maxBuffer: 32 * 1024 * 1024
    });
}

function runAsync(bin, args, { cwd, env, timeout = 30_000 } = {}) {
    return new Promise((resolve) => {
        const child = cp.spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let done = false;
        const timer = setTimeout(() => {
            if (done) { return; }
            done = true;
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            resolve({ status: -1, stdout, stderr: stderr + '\nTIMEOUT' });
        }, timeout);
        child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
        child.on('close', (code) => {
            if (done) { return; }
            done = true;
            clearTimeout(timer);
            resolve({ status: code, stdout, stderr });
        });
    });
}

function setupMacFixture(wsDir) {
    const bundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
    fs.mkdirSync(bundle, { recursive: true });
    const xcproj = fs.readFileSync(path.join(FIXTURES, 'background-build', 'VSXcodeCheck.xcproj.txt'), 'utf8')
        .replace('__WAIT_MARKER__', path.join(wsDir, '.wait-marker'))
        .replace('__WAIT_AFTER_MARKER__', path.join(wsDir, '.wait-after-marker'));
    fs.writeFileSync(path.join(bundle, 'project.xcproj'), xcproj, 'utf8');
    const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'background-build', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(sources)) {
        writeFile(path.join(wsDir, rel), text);
    }
}

function setupPbxprojSyncFixture(wsDir) {
    const bundle = path.join(wsDir, 'FixtureApp.xcodeproj');
    fs.mkdirSync(bundle, { recursive: true });
    const pbx = fs.readFileSync(path.join(FIXTURES, 'file-sync', 'FixtureApp.pbxproj.txt'), 'utf8');
    fs.writeFileSync(path.join(bundle, 'project.pbxproj'), pbx, 'utf8');
    const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'file-sync', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(sources)) {
        writeFile(path.join(wsDir, rel), text);
    }
    // Add an unregistered .swift file and delete a tracked one so both add and stale/prune paths run.
    writeFile(path.join(wsDir, 'MyApp', 'NewFeature.swift'), 'import Foundation\nstruct NewFeature {}\n');
    fs.unlinkSync(path.join(wsDir, 'MyApp', 'Views', 'Bar.swift'));
}

async function checkLauncherShim(tempRoot) {
    console.log('\n── Launcher Shim & Runtime Fallback ──');
    const binDir = path.join(tempRoot, 'launcher-bin');

    // 1. Atomic write, 0755 permissions, idempotent skip, permission repair
    const r1 = await ensureLauncherShim({
        binDir,
        cliScriptPath: CLI_PATH,
        vscodeExecPath: process.execPath,
        extensionVersion: PKG_VERSION
    });
    const mode1 = fs.statSync(r1.launcherPath).mode & 0o777;
    const mtime1 = fs.statSync(r1.launcherPath).mtimeMs;
    await new Promise((r) => setTimeout(r, 25));
    const r2 = await ensureLauncherShim({
        binDir,
        cliScriptPath: CLI_PATH,
        vscodeExecPath: process.execPath,
        extensionVersion: PKG_VERSION
    });
    const mtime2 = fs.statSync(r1.launcherPath).mtimeMs;
    fs.chmodSync(r1.launcherPath, 0o644);
    const r3 = await ensureLauncherShim({
        binDir,
        cliScriptPath: CLI_PATH,
        vscodeExecPath: process.execPath,
        extensionVersion: PKG_VERSION
    });
    const mode3 = fs.statSync(r1.launcherPath).mode & 0o777;
    report(
        r1.updated === true && mode1 === 0o755
            && r2.updated === false && mtime1 === mtime2
            && r3.updated === true && mode3 === 0o755
            && defaultLauncherBinDir(binDir) === binDir
            && defaultLauncherPath(binDir) === r1.launcherPath,
        'ensureLauncherShim creates 0755 executable, skips byte+mode-identical rewrites, and repairs drifted mode',
        `modes=${mode1.toString(8)}/${mode3.toString(8)}`
    );

    // 2. Concurrent two-process ensureLauncherShim leaves valid executable with zero .tmp residue
    const concBinDir = path.join(tempRoot, 'conc-bin');
    const concCode = `
        const { ensureLauncherShim } = require(${JSON.stringify(path.join(OUT, 'agent', 'launcher.js'))});
        Promise.all(Array.from({ length: 5 }, (_, i) => ensureLauncherShim({
            binDir: ${JSON.stringify(concBinDir)},
            cliScriptPath: ${JSON.stringify(CLI_PATH)},
            vscodeExecPath: process.execPath,
            extensionVersion: '4.2.' + i
        }))).then(() => process.exit(0));
    `;
    const pA = cp.spawn(process.execPath, ['-e', concCode], { stdio: 'ignore' });
    const pB = cp.spawn(process.execPath, ['-e', concCode], { stdio: 'ignore' });
    const [codeA, codeB] = await Promise.all([
        new Promise((r) => pA.on('close', r)),
        new Promise((r) => pB.on('close', r))
    ]);
    const concEntries = fs.readdirSync(concBinDir);
    const concRun = runSync(path.join(concBinDir, 'vsxcode'), ['--version'], { env: process.env });
    report(
        codeA === 0 && codeB === 0
            && concEntries.length === 1 && concEntries[0] === 'vsxcode'
            && concRun.status === 0 && concRun.stdout.trim() === PKG_VERSION,
        'concurrent two-process ensureLauncherShim produces clean executable with zero .tmp residue',
        `entries=[${concEntries.join(',')}] ver=${concRun.stdout.trim()}`
    );

    // 3. Upgrade path swap: same fixed shim invokes v1 then v2
    const upgradeBinDir = path.join(tempRoot, 'upgrade-bin');
    const cliV1 = path.join(tempRoot, 'ext-v1', 'cli.js');
    const cliV2 = path.join(tempRoot, 'ext-v2', 'cli.js');
    writeFile(cliV1, 'process.stdout.write("v1-ok\\n");\n');
    writeFile(cliV2, 'process.stdout.write("v2-ok\\n");\n');
    const up1 = await ensureLauncherShim({ binDir: upgradeBinDir, cliScriptPath: cliV1, vscodeExecPath: process.execPath, extensionVersion: '4.2.0' });
    const out1 = runSync(up1.launcherPath, [], { env: process.env }).stdout.trim();
    const up2 = await ensureLauncherShim({ binDir: upgradeBinDir, cliScriptPath: cliV2, vscodeExecPath: process.execPath, extensionVersion: '4.2.1' });
    const out2 = runSync(up2.launcherPath, [], { env: process.env }).stdout.trim();
    report(
        up1.launcherPath === up2.launcherPath && out1 === 'v1-ok' && out2 === 'v2-ok',
        'updating ensureLauncherShim atomically switches the same fixed shim path from v1 to v2',
        `${out1} -> ${out2}`
    );

    // 4. Deterministic Node <22 rejection, quote-hostile paths (spaces, parens, single quotes), and ELECTRON_RUN_AS_NODE=1 fallback
    const hostileDir = path.join(tempRoot, "Code Helper (Plugin) 'quoted'");
    const oldNodeDir = path.join(tempRoot, 'old-node-path');
    const oldNodeBin = path.join(oldNodeDir, 'node');
    const fakeElectronBin = path.join(hostileDir, 'Code Helper (Plugin)');
    const hostileCli = path.join(hostileDir, "cli 'entry'.js");

    // Old Node v20 stub in PATH (must be rejected because < 22!)
    writeFile(oldNodeBin, '#!/bin/sh\nif [ "$1" = "-p" ]; then echo "20"; exit 0; fi\necho "WRONG_OLD_NODE"\nexit 0\n');
    fs.chmodSync(oldNodeBin, 0o755);

    // Fake VS Code Electron helper verifying ELECTRON_RUN_AS_NODE=1 and passing through to real Node
    writeFile(
        fakeElectronBin,
        `#!/bin/sh\nif [ "\${ELECTRON_RUN_AS_NODE:-}" != "1" ]; then echo "MISSING_ELECTRON_ENV" >&2; exit 9; fi\nexec '${process.execPath.replace(/'/g, "'\\''")}' "$@"\n`
    );
    fs.chmodSync(fakeElectronBin, 0o755);
    writeFile(hostileCli, 'process.stdout.write("electron-ok:" + process.argv.slice(2).join(",") + "\\n");\n');

    const fallbackBinDir = path.join(tempRoot, 'fallback-bin');
    const fallbackScript = buildLauncherScript({
        cliScriptPath: hostileCli,
        vscodeExecPath: fakeElectronBin,
        extensionVersion: '4.2.0',
        nodeCandidates: [oldNodeBin] // only an old <22 candidate so fallback MUST reach ELECTRON_RUN_AS_NODE=1
    });
    const fallbackShim = path.join(fallbackBinDir, 'vsxcode');
    writeFile(fallbackShim, fallbackScript);
    fs.chmodSync(fallbackShim, 0o755);

    const fbRun = runSync(fallbackShim, ['arg one', "arg'two"], {
        env: { PATH: `${oldNodeDir}:/usr/bin:/bin`, HOME: tempRoot }
    });
    report(
        fbRun.status === 0 && fbRun.stdout.trim() === "electron-ok:arg one,arg'two",
        'launcher shim rejects Node < 22, handles quote-hostile paths (spaces/parens/single-quotes), and activates ELECTRON_RUN_AS_NODE=1 fallback',
        `status=${fbRun.status} out=${fbRun.stdout.trim()} err=${fbRun.stderr.trim()}`
    );

    return r1.launcherPath;
}

async function checkCliParsers() {
    console.log('\n── Pure CLI Parsers (git porcelain -z & swift-format stderr) ──');
    const porcelain = [
        ' M Main/App.swift',
        'D  Main/Deleted.swift',
        'R  Main/NewName.swift',
        'Main/OldName.swift',
        '?? NewFolder/Sub File.swift',
        ''
    ].join('\0');
    const parsedGit = parseGitPorcelainZ(porcelain);
    report(
        parsedGit.length === 3
            && parsedGit.includes('Main/App.swift')
            && parsedGit.includes('Main/NewName.swift')
            && parsedGit.includes('NewFolder/Sub File.swift')
            && !parsedGit.includes('Main/Deleted.swift')
            && !parsedGit.includes('Main/OldName.swift'),
        'parseGitPorcelainZ handles modified, nested untracked, spaces, deletes, and rename pairs'
    );

    const sfErr = [
        '/tmp/ws/Main/App.swift:3:12: warning: [Spacing] add 1 space',
        '/tmp/ws/Main/Bad.swift:5:1: error: expected \'}\' to end struct',
        '<unknown>: error: Unable to read configuration: bad json'
    ].join('\n');
    const parsedSf = parseSwiftFormatStderr(sfErr, '/tmp/ws');
    report(
        parsedSf.diagnostics.length === 2
            && parsedSf.diagnostics[0].rule === 'Spacing' && parsedSf.diagnostics[0].severity === 'warning'
            && parsedSf.diagnostics[1].rule === undefined && parsedSf.diagnostics[1].severity === 'error'
            && parsedSf.unparsedError && parsedSf.unparsedError.includes('Unable to read configuration'),
        'parseSwiftFormatStderr extracts [RuleName] warnings, rule-less syntax errors, and unlocated config errors'
    );
}

async function checkSyncAndCheckEndToEnd(tempRoot, launcherPath) {
    console.log('\n── CLI End-to-End (version, help, sync, check, format, lint, build, mcp, signals) ──');
    const fakeHome = path.join(tempRoot, 'cli-home');
    const socketsDir = path.join(tempRoot, 'cli-sockets');
    const formatDir = path.join(tempRoot, 'cli-format');
    const binDir = path.join(tempRoot, 'cli-bin');
    fs.mkdirSync(fakeHome, { recursive: true });
    const baseEnv = {
        ...process.env,
        HOME: fakeHome,
        VSXCODE_SOCKETS_DIR: socketsDir,
        VSXCODE_FORMAT_DIR: formatDir,
        VSXCODE_BIN_DIR: binDir
    };

    // 1. --version, --help, bad usage
    const ver = runSync(launcherPath, ['--version'], { env: baseEnv });
    const help = runSync(launcherPath, ['--help'], { env: baseEnv });
    const badCmd = runSync(launcherPath, ['bogus', '--json'], { env: baseEnv });
    const emptyFilesFlag = runSync(launcherPath, ['check', '--files', '--json'], { env: baseEnv });
    report(
        ver.status === 0 && ver.stdout.trim() === PKG_VERSION
            && help.status === 0 && help.stdout.includes('vsxcode check')
            && badCmd.status === 2 && JSON.parse(badCmd.stdout).code === 'INVALID_ARGUMENTS'
            && emptyFilesFlag.status === 2 && JSON.parse(emptyFilesFlag.stdout).code === 'INVALID_ARGUMENTS',
        'CLI handles --version, --help, unknown command, and empty --files with exit codes 0 / 2'
    );

    // 2. vsxcode sync (headless add + stale warning + --prune-missing; live socket + WORKSPACE_UNTRUSTED)
    const syncWs = path.join(tempRoot, 'sync-ws');
    setupPbxprojSyncFixture(syncWs);
    const sync1 = runSync(launcherPath, ['sync', '--workspace', syncWs, '--json'], { env: baseEnv });
    const sync1Json = JSON.parse(sync1.stdout);
    const sync2 = runSync(launcherPath, ['sync', '--workspace', syncWs, '--prune-missing', '--json'], { env: baseEnv });
    const sync2Json = JSON.parse(sync2.stdout);
    report(
        sync1.status === 0 && sync1Json.ok === true && sync1Json.mode === 'headless'
            && sync1Json.swift.added >= 1 && sync1Json.swift.staleFound >= 1 && sync1Json.swift.removed === 0
            && sync1Json.warnings.some((w) => w.includes('--prune-missing'))
            && sync2.status === 0 && sync2Json.ok === true && sync2Json.swift.removed >= 1,
        'vsxcode sync headless adds new files, warns on stale refs without --prune-missing, and prunes with --prune-missing',
        `added=${sync1Json.swift.added} stale=${sync1Json.swift.staleFound} pruned=${sync2Json.swift.removed}`
    );

    // Live-socket sync (trusted vs untrusted)
    let syncTrusted = false;
    let liveSyncCalls = 0;
    const syncServer = await startWorkspaceSocketServer(
        syncWs,
        {
            callTool: async () => toolError('INTERNAL_ERROR', 'unused'),
            syncProject: async () => {
                liveSyncCalls += 1;
                if (!syncTrusted) {
                    return toolError('WORKSPACE_UNTRUSTED', 'Workspace is untrusted');
                }
                return {
                    ok: true,
                    projectFile: 'SimpleApp.xcodeproj',
                    format: 'pbxproj',
                    changed: false,
                    swift: { added: 0, rehomed: 0, repointed: 0, caseFixed: 0, staleFound: 0, removed: 0 },
                    dataModels: { added: 0, updated: 0, removed: 0 },
                    changes: []
                };
            }
        },
        { socketsDir, extensionVersion: PKG_VERSION }
    );
    const liveSyncUntrusted = await runAsync(launcherPath, ['sync', '--workspace', syncWs, '--json'], { env: baseEnv });
    syncTrusted = true;
    const liveSyncTrusted = await runAsync(launcherPath, ['sync', '--workspace', syncWs, '--json'], { env: baseEnv });
    await syncServer.dispose();
    report(
        liveSyncUntrusted.status === 2 && JSON.parse(liveSyncUntrusted.stdout).code === 'WORKSPACE_UNTRUSTED'
            && JSON.parse(liveSyncUntrusted.stdout).mode === 'window'
            && liveSyncTrusted.status === 0 && JSON.parse(liveSyncTrusted.stdout).mode === 'window'
            && liveSyncCalls === 2,
        'vsxcode sync routes through live window socket, surfacing WORKSPACE_UNTRUSTED (exit 2) and trusted success (exit 0)'
    );

    // 3. vsxcode check: non-git without --files, missing --files BEFORE --format, workspace escape
    const nonGitWs = path.join(tempRoot, 'non-git-ws');
    setupMacFixture(nonGitWs);
    const nonGitRes = runSync(launcherPath, ['check', '--workspace', nonGitWs, '--json'], { env: baseEnv });
    const nonGitJson = JSON.parse(nonGitRes.stdout);
    const missingFileRes = runSync(launcherPath, ['check', '--workspace', nonGitWs, '--format', '--files', 'Main/Missing.swift', '--json'], { env: baseEnv });
    const missingFileJson = JSON.parse(missingFileRes.stdout);
    const escapeFileRes = runSync(launcherPath, ['check', '--workspace', nonGitWs, '--files', '../outside.swift', '--json'], { env: baseEnv });
    report(
        nonGitRes.status === 2 && nonGitJson.code === 'NOT_A_GIT_REPO' && nonGitJson.diagnostics === null
            && missingFileRes.status === 2 && missingFileJson.code === 'FILE_NOT_FOUND' && missingFileJson.format === undefined && missingFileJson.diagnostics === null
            && escapeFileRes.status === 2 && JSON.parse(escapeFileRes.stdout).code === 'WORKSPACE_ESCAPE',
        'vsxcode check returns exit 2 for non-git dir, pre-phase FILE_NOT_FOUND (before --format), and WORKSPACE_ESCAPE'
    );

    // 4. Git discovery edge cases (clean tree, deleted tracked file, nested untracked dir with -uall) + cold/warm cache + --build
    const gitWs = path.join(tempRoot, 'git-ws');
    setupMacFixture(gitWs);
    runSync('git', ['init'], { cwd: gitWs, env: baseEnv });
    runSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitWs, env: baseEnv });
    runSync('git', ['config', 'user.name', 'Test'], { cwd: gitWs, env: baseEnv });
    runSync('git', ['add', '-A'], { cwd: gitWs, env: baseEnv });
    runSync('git', ['commit', '-m', 'init'], { cwd: gitWs, env: baseEnv });

    // Clean git tree -> exit 0, diagnostics: null, files: []
    const cleanTreeRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--json'], { env: baseEnv });
    const cleanTreeJson = JSON.parse(cleanTreeRes.stdout);
    report(
        cleanTreeRes.status === 0 && cleanTreeJson.ok === true
            && cleanTreeJson.files.length === 0 && cleanTreeJson.diagnostics === null
            && cleanTreeJson.warnings.some((w) => w.includes('No modified')),
        'vsxcode check on clean git tree skips diagnostics and exits 0'
    );

    // Cold headless check without --allow-cold-cache -> exit 2 COLD_MODULE_CACHE (never false-green 0!)
    const usesKitPath = path.join(gitWs, 'Main', 'UsesKit.swift');
    const origUsesKit = fs.readFileSync(usesKitPath, 'utf8');
    fs.writeFileSync(usesKitPath, origUsesKit + '\n// touch\n', 'utf8');
    // Also create a deleted tracked file + an untracked file in a brand-new nested directory
    const extraTracked = path.join(gitWs, 'Kit', 'TempTracked.swift');
    writeFile(extraTracked, 'struct TempTracked {}\n');
    runSync('git', ['add', 'Kit/TempTracked.swift'], { cwd: gitWs, env: baseEnv });
    runSync('git', ['commit', '-m', 'add temp'], { cwd: gitWs, env: baseEnv });
    fs.unlinkSync(extraTracked); // deleted tracked file -> must be filtered out!
    const nestedUntracked = path.join(gitWs, 'NewNestedDir', 'Sub', 'BrandNew.swift');
    writeFile(nestedUntracked, 'struct BrandNew {}\n');

    const coldRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--json'], { env: baseEnv });
    const coldJson = JSON.parse(coldRes.stdout);
    report(
        coldRes.status === 2 && coldJson.ok === false && coldJson.code === 'COLD_MODULE_CACHE'
            && coldJson.files.includes('Main/UsesKit.swift')
            && coldJson.files.includes('NewNestedDir/Sub/BrandNew.swift')
            && !coldJson.files.includes('Kit/TempTracked.swift'),
        'vsxcode check discovers nested untracked files (-uall), filters deleted files, and refuses false-green on cold cache (exit 2)',
        `files=[${coldJson.files.join(',')}] code=${coldJson.code}`
    );

    // Build once so Kit.framework is built in isolated DerivedData, then warm cache with --allow-cold-cache
    fs.rmSync(path.join(gitWs, 'NewNestedDir'), { recursive: true, force: true });
    fs.writeFileSync(usesKitPath, origUsesKit, 'utf8');
    const buildPassRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--build', '--json'], { env: baseEnv });
    const buildPassJson = JSON.parse(buildPassRes.stdout);
    report(
        buildPassRes.status === 0 && buildPassJson.ok === true
            && buildPassJson.build?.ok === true && buildPassJson.build.status === 'passed',
        'vsxcode check --build succeeds on clean git tree and records passed build',
        `status=${buildPassJson.build?.status} ms=${buildPassJson.build?.durationMs}`
    );

    // Warm module cache once with --allow-cold-cache
    fs.writeFileSync(usesKitPath, origUsesKit + '\n', 'utf8');
    const warmUpRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--allow-cold-cache', '--json'], { env: baseEnv });
    const warmUpJson = JSON.parse(warmUpRes.stdout);

    // Now run WITHOUT --allow-cold-cache on a broken Swift file -> warm exit 1!
    fs.writeFileSync(usesKitPath, origUsesKit.replace('-> String {', '-> String {\n        let bad: Int = "oops"\n'), 'utf8');
    const tWarm0 = Date.now();
    const brokenWarmRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--json'], { env: baseEnv });
    const warmElapsed = Date.now() - tWarm0;
    const brokenWarmJson = JSON.parse(brokenWarmRes.stdout);

    // Failing --build -> exit 1
    const buildFailRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--build', '--json'], { env: baseEnv });
    const buildFailJson = JSON.parse(buildFailRes.stdout);
    fs.writeFileSync(usesKitPath, origUsesKit, 'utf8');

    report(
        warmUpRes.status === 0 && warmUpJson.diagnostics?.cacheState === 'warmed'
            && brokenWarmRes.status === 1 && brokenWarmJson.ok === false
            && brokenWarmJson.diagnostics?.cacheState === 'warm'
            && buildFailRes.status === 1 && buildFailJson.build?.status === 'failed',
        'vsxcode check warms cache with --allow-cold-cache, catches warm type errors (exit 1), and reports failed --build (exit 1)',
        `warm=${warmElapsed}ms`
    );

    // Subdirectory --workspace with relative --files resolves relative to --workspace (not ancestor workspaceRoot)
    const subdirCheckRes = runSync(
        launcherPath,
        ['check', '--workspace', path.join(gitWs, 'Main'), '--files', 'UsesKit.swift', '--json'],
        { env: baseEnv }
    );
    const subdirCheckJson = JSON.parse(subdirCheckRes.stdout);
    report(
        subdirCheckRes.status === 0 && subdirCheckJson.ok === true
            && subdirCheckJson.files.length === 1
            && subdirCheckJson.files[0] === 'Main/UsesKit.swift',
        'vsxcode check resolves relative --files against subdirectory --workspace rather than ancestor workspace root',
        `files=[${subdirCheckJson.files?.join(',')}]`
    );

    // 5. --format & --lint (valid format in-place, lint findings exit 1, clean lint exit 0, syntax error untouched exit 1,
    //    invalid config JSON -> SWIFT_FORMAT_ERROR exit 2, missing binary via VSXCODE_SWIFT_FORMAT_PATH -> exit 2)
    const fmtFile = path.join(gitWs, 'Main', 'FormatTarget.swift');
    writeFile(fmtFile, 'public struct FormatTarget{let x=1}\n');
    const lintFailRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/FormatTarget.swift', '--lint', '--json'], { env: baseEnv });
    const lintFailJson = JSON.parse(lintFailRes.stdout);

    const fmtAndLintRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/FormatTarget.swift', '--format', '--lint', '--json'], { env: baseEnv });
    const fmtAndLintJson = JSON.parse(fmtAndLintRes.stdout);
    const formattedDisk = fs.readFileSync(fmtFile, 'utf8');

    // Syntax error file: --format leaves disk untouched and exits 1
    const syntaxFile = path.join(gitWs, 'Main', 'SyntaxBroken.swift');
    const syntaxOrig = 'struct Broken {\n';
    writeFile(syntaxFile, syntaxOrig);
    const fmtSyntaxRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/SyntaxBroken.swift', '--format', '--json'], { env: baseEnv });
    const fmtSyntaxJson = JSON.parse(fmtSyntaxRes.stdout);
    const syntaxAfter = fs.readFileSync(syntaxFile, 'utf8');

    // Missing swift-format binary via VSXCODE_SWIFT_FORMAT_PATH -> SWIFT_FORMAT_NOT_FOUND exit 2
    const missingBinRes = runSync(
        launcherPath,
        ['check', '--workspace', gitWs, '--files', 'Main/FormatTarget.swift', '--lint', '--json'],
        { env: { ...baseEnv, VSXCODE_SWIFT_FORMAT_PATH: path.join(tempRoot, 'no-such-swift-format') } }
    );

    // Invalid materialized config JSON -> SWIFT_FORMAT_ERROR exit 2 (never false-green 0!)
    const badCfgPath = await writeMaterializedFormatConfig(gitWs, '{ not valid json\n', formatDir);
    const badCfgLintRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/FormatTarget.swift', '--lint', '--json'], { env: baseEnv });
    const badCfgFmtRes = runSync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/FormatTarget.swift', '--format', '--json'], { env: baseEnv });
    fs.unlinkSync(badCfgPath);
    fs.unlinkSync(fmtFile);
    fs.unlinkSync(syntaxFile);

    report(
        lintFailRes.status === 1 && lintFailJson.lint?.warningCount > 0 && lintFailJson.lint.diagnostics[0].rule === 'Spacing'
            && fmtAndLintRes.status === 0 && fmtAndLintJson.format?.formattedFiles.includes('Main/FormatTarget.swift')
            && formattedDisk !== 'public struct FormatTarget{let x=1}\n'
            && fmtSyntaxRes.status === 1 && fmtSyntaxJson.format?.errors.length > 0 && syntaxAfter === syntaxOrig
            && missingBinRes.status === 2 && JSON.parse(missingBinRes.stdout).code === 'SWIFT_FORMAT_NOT_FOUND'
            && badCfgLintRes.status === 2 && JSON.parse(badCfgLintRes.stdout).code === 'SWIFT_FORMAT_ERROR'
            && badCfgFmtRes.status === 2 && JSON.parse(badCfgFmtRes.stdout).code === 'SWIFT_FORMAT_ERROR',
        'vsxcode check --format and --lint enforce style findings (exit 1), atomic in-place formatting, untouched syntax errors, missing binary (exit 2), and invalid config JSON (SWIFT_FORMAT_ERROR exit 2)',
        `lintWarns=${lintFailJson.lint?.warningCount} fmtChanged=${fmtAndLintJson.format?.formattedFiles.length}`
    );

    // 6. Unlocated diagnostics.warnings[] 'error: ' fails exit 1 (never false-green 0!) + SIGINT/SIGTERM cancellation over live socket
    let serverCancelObserved = false;
    let cancelServerMode = 'global-error'; // 'global-error' | 'hang-build'
    const mockWindowServer = await startWorkspaceSocketServer(
        gitWs,
        {
            callTool: async (name, _args, signal) => {
                if (name === 'status') {
                    return {
                        ok: true,
                        mode: 'window',
                        workspacePath: gitWs,
                        indexPath: '/tmp/idx',
                        moduleCacheWarm: true,
                        swiftFormatConfigPath: null
                    };
                }
                if (name === 'diagnostics' && cancelServerMode === 'global-error') {
                    return {
                        ok: true,
                        engine: 'swiftc-frontend',
                        cacheState: 'warm',
                        files: [{ path: 'Main/UsesKit.swift', target: 'VSXcodeCheckMain', unsavedBuffer: false, diagnostics: [] }],
                        staleDependents: [],
                        warnings: ["error: unknown argument: '-bogus-flag'"]
                    };
                }
                if (name === 'build' && cancelServerMode === 'hang-build') {
                    return new Promise((resolve) => {
                        const timer = setTimeout(() => resolve(toolError('INTERNAL_ERROR', 'timed out')), 15_000);
                        signal?.addEventListener('abort', () => {
                            clearTimeout(timer);
                            serverCancelObserved = true;
                            resolve(toolError('CANCELLED', 'Aborted via $/cancelRequest'));
                        }, { once: true });
                    });
                }
                return toolError('INTERNAL_ERROR', `unexpected tool ${name}`);
            },
            syncProject: async () => toolError('INTERNAL_ERROR', 'unused')
        },
        { socketsDir, extensionVersion: PKG_VERSION }
    );

    const globalErrRes = await runAsync(launcherPath, ['check', '--workspace', gitWs, '--files', 'Main/UsesKit.swift', '--json'], { env: baseEnv });
    const globalErrJson = JSON.parse(globalErrRes.stdout);
    report(
        globalErrRes.status === 1 && globalErrJson.ok === false && globalErrJson.mode === 'window',
        'vsxcode check fails exit 1 when diagnostics.warnings[] contains unlocated "error: " entry'
    );

    // SIGINT cancellation over live socket forwards $/cancelRequest to server-side AbortSignal
    cancelServerMode = 'hang-build';
    const hangChild = cp.spawn(launcherPath, ['check', '--workspace', gitWs, '--build', '--json'], {
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    await new Promise((r) => setTimeout(r, 250));
    hangChild.kill('SIGINT');
    const sigExit = await new Promise((resolve) => hangChild.on('close', (code, sig) => resolve({ code, sig })));
    await new Promise((r) => setTimeout(r, 100));
    report(
        serverCancelObserved === true && (sigExit.code === 130 || sigExit.sig === 'SIGINT'),
        'SIGINT on vsxcode check forwards $/cancelRequest over live socket and exits cleanly',
        `serverCancel=${serverCancelObserved} exit=${JSON.stringify(sigExit)}`
    );

    // 7. vsxcode mcp stdio round-trip: live window socket -> dispose -> seamless headless fallback + clean EOF exit
    const mcpChild = cp.spawn(launcherPath, ['mcp', '--workspace', gitWs], {
        env: baseEnv,
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let mcpBuf = '';
    const mcpPending = new Map();
    mcpChild.stdout.on('data', (chunk) => {
        mcpBuf += chunk.toString('utf8');
        let nl = mcpBuf.indexOf('\n');
        while (nl !== -1) {
            const line = mcpBuf.slice(0, nl).trim();
            mcpBuf = mcpBuf.slice(nl + 1);
            if (line) {
                const msg = JSON.parse(line);
                if (msg.id !== undefined && mcpPending.has(msg.id)) {
                    const res = mcpPending.get(msg.id);
                    mcpPending.delete(msg.id);
                    res(msg);
                }
            }
            nl = mcpBuf.indexOf('\n');
        }
    });
    const mcpReq = (id, method, params) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout ${method}`)), 10_000);
        mcpPending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });

    const initResp = await mcpReq(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const statusLiveResp = await mcpReq(2, 'tools/call', { name: 'status', arguments: {} });
    const statusLive = JSON.parse(statusLiveResp.result.content[0].text);

    // Dispose live socket -> next MCP tool call transparently falls back to headless!
    await mockWindowServer.dispose();
    const statusHeadlessResp = await mcpReq(3, 'tools/call', { name: 'status', arguments: {} });
    const statusHeadless = JSON.parse(statusHeadlessResp.result.content[0].text);

    mcpChild.stdin.end();
    const mcpExitCode = await new Promise((resolve) => mcpChild.on('close', resolve));
    report(
        initResp.result?.serverInfo?.version === PKG_VERSION
            && statusLive.ok === true && statusLive.mode === 'window'
            && statusHeadless.ok === true && statusHeadless.mode === 'headless'
            && mcpExitCode === 0,
        'vsxcode mcp routes over live socket (mode:"window"), falls back to headless on socket close, and exits 0 on EOF',
        `live=${statusLive.mode} headless=${statusHeadless.mode} exit=${mcpExitCode}`
    );

    // 8. SIGTERM on headless `vsxcode check --build` cancels cleanly and kills detached xcodebuild subprocess group
    const waitMarker = path.join(gitWs, '.wait-marker');
    fs.writeFileSync(waitMarker, 'hold\n', 'utf8');
    const headlessCancelChild = cp.spawn(launcherPath, ['check', '--workspace', gitWs, '--build', '--json'], {
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    await new Promise((r) => setTimeout(r, 1500));
    headlessCancelChild.kill('SIGTERM');
    const headlessSigExit = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            try { headlessCancelChild.kill('SIGKILL'); } catch { /* ignore */ }
            resolve({ code: -1, sig: 'TIMEOUT' });
        }, 10_000);
        headlessCancelChild.on('close', (code, sig) => {
            clearTimeout(timer);
            resolve({ code, sig });
        });
    });
    fs.rmSync(waitMarker, { force: true });
    report(
        headlessSigExit.code === 143 || headlessSigExit.sig === 'SIGTERM',
        'SIGTERM on headless vsxcode check --build cancels detached xcodebuild cleanly without hanging',
        JSON.stringify(headlessSigExit)
    );

    // 9. Audit regression checks:
    //    (a) --allow-cold-cache on a targetless file in a cold workspace does NOT falsely exit 2 COLD_MODULE_CACHE
    //    (b) macOS NFD workspace directory works cleanly with both --files and git discovery
    //    (c) git-discovered symlink pointing outside workspace is skipped (never formatted in-place)
    //    (d) >70 KB multi-byte UTF-8 file formatted via --format round-trips with zero \uFFFD corruption
    const nfdWs = path.join(tempRoot, 'Cafe\u0301-ws');
    setupMacFixture(nfdWs);
    const outsideTarget = path.join(tempRoot, 'outside-secret.swift');
    writeFile(outsideTarget, 'struct Outside{let a=1}\n');
    runSync('git', ['init'], { cwd: nfdWs, env: baseEnv });
    runSync('git', ['config', 'user.email', 'test@example.com'], { cwd: nfdWs, env: baseEnv });
    runSync('git', ['config', 'user.name', 'Test'], { cwd: nfdWs, env: baseEnv });
    runSync('git', ['add', '-A'], { cwd: nfdWs, env: baseEnv });
    runSync('git', ['commit', '-m', 'init'], { cwd: nfdWs, env: baseEnv });

    // Targetless Swift file with >70 KB of multi-byte UTF-8 characters (crossing 64 KB pipe chunks)
    const bigUtf8File = path.join(nfdWs, 'BigUtf8.swift');
    const emojiLine = 'let s = "🚀 café 日本語 — テスト"\n';
    const bigContent = 'struct BigUtf8{\n' + emojiLine.repeat(2600) + '}\n';
    writeFile(bigUtf8File, bigContent);
    fs.symlinkSync(outsideTarget, path.join(nfdWs, 'EscapeLink.swift'));

    const nfdGitRes = runSync(launcherPath, ['check', '--workspace', nfdWs, '--format', '--allow-cold-cache', '--json'], { env: baseEnv });
    const nfdGitJson = JSON.parse(nfdGitRes.stdout);
    const formattedBig = fs.readFileSync(bigUtf8File, 'utf8');
    const outsideAfter = fs.readFileSync(outsideTarget, 'utf8');
    const nfdExplicitRes = runSync(launcherPath, ['check', '--workspace', nfdWs, '--files', 'BigUtf8.swift', '--allow-cold-cache', '--json'], { env: baseEnv });
    const nfdExplicitJson = JSON.parse(nfdExplicitRes.stdout);

    report(
        nfdGitRes.status === 0 && nfdGitJson.ok === true
            && nfdGitJson.files.includes('BigUtf8.swift')
            && !nfdGitJson.files.includes('EscapeLink.swift')
            && outsideAfter === 'struct Outside{let a=1}\n'
            && formattedBig.includes('🚀 café 日本語 — テスト')
            && !formattedBig.includes('\uFFFD')
            && formattedBig.length > 70_000
            && nfdExplicitRes.status === 0 && nfdExplicitJson.ok === true
            && nfdExplicitJson.diagnostics?.files?.[0]?.target === null,
        'vsxcode check handles macOS NFD paths, --allow-cold-cache on targetless files, escaping git symlinks, and >70KB multi-byte UTF-8 formatting cleanly',
        `bytes=${formattedBig.length} files=[${nfdGitJson.files.join(',')}]`
    );
}

async function main() {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-agent-cli-')));
    try {
        const launcherPath = await checkLauncherShim(tempRoot);
        await checkCliParsers();
        await checkSyncAndCheckEndToEnd(tempRoot, launcherPath);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    if (failures > 0) {
        console.error(`\n${failures} CLI check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll agent CLI checks passed.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
