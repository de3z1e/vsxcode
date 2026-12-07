#!/usr/bin/env node
/**
 * Build commands check: which xcodebuild flags do VSXcode's build commands pass for a destination?
 *
 * A simulator or a device is named by `-destination 'id=<udid>'` alone, every value of a task line one single-quoted
 * word. `-sdk` is never passed: it becomes an SDKROOT override on every target of the build, package macros included,
 * and a macro built for the simulator can't run on the Mac, so the app that uses it fails to build.
 *
 * Shape (no Xcode needed): the destination words of src/utils/destination.ts for a simulator, a device and My Mac,
 * and the four command lines of src/generators/buildTasks.ts built from them. Then the build configuration: with none
 * stored, `Release`, `App Store` and a name holding a quote, `$` and a backtick, Build and Build and Install pass
 * `-configuration '<name>'` (Debug when none is stored) and every app path names `<name><platform suffix>`; Build for
 * Testing and Test pass Debug whatever is stored; any name the project defines is kept; the products folder the
 * editor's callers get is still Debug's. Then every task line, and the command lines that name the built app, run by a
 * real zsh with stand-in tools and a project, scheme, target, simulator and product name holding quotes, backticks and
 * `$(…)`: each tool gets each value as one literal word, and nothing else runs. The argv of the single xcrun commands
 * VS Code runs without a shell, lldb's quoting of a process name, and the list of a simulator's apps read without a
 * shell (stand-in xcrun), likewise.
 *
 * Live (Xcode 27 or later with a simulator on the fixture's iOS version or later; skipped under an older Xcode,
 * which can't build the fixture): the SwiftUI fixture is built for a simulator with those flags, and the build
 * request Xcode records must carry no SDKROOT among its command-line overrides. A control build with
 * `-sdk iphonesimulator` put back must show the override, so the assertion is one that can fail. Then a Release
 * build with the configuration words Build passes lands in `Release-iphonesimulator`, its dSYM beside the app, and a
 * name the project doesn't define builds the project's default configuration without a word, which is why VSXcode
 * never stores such a name. Then lldb reads each quoted process name back as the name, and an unquoted one with a space
 * fails to parse.
 *
 * Usage: npm run test:build-commands
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:build-commands` — Check the xcodebuild flags the build commands pass for a destination
// (`src/utils/destination.ts`, `src/generators/buildTasks.ts`): a simulator or a device is named by `-destination
// 'id=…'` alone, every word single-quoted, in each of the four command lines, with no `-sdk`; a device keeps
// `-allowProvisioningUpdates`; My Mac's words are unchanged. And the build configuration: Build and Build and Install
// pass the stored one (Debug when none is stored), a name holding a quote, `$` and a backtick included, and look for the
// app in its products folder; Build for Testing and Test pass Debug; any name the project defines is kept. The app's
// path is one single-quoted word (`appBundleShellWord`). Run by a real zsh with stand-in tools, every task line with a
// project, scheme, target and simulator name holding quotes, backticks and `$(touch MARKER)` hands each tool each value
// as one literal word, and nothing else runs; so do the lines naming the app with such a product name, and Build &
// Run's simulator install (`simulatorInstallCommandLine`, under /bin/sh) with such a udid and bundle id. The argv of the
// single xcrun commands run without a shell and `lldbQuoted` are pinned, and the list of a simulator's apps is read
// without a shell (stand-in xcrun). With Xcode's lldb, each quoted name is read back as the name, and an unquoted one
// with a space is refused. Then, under Xcode 27 or later, it builds the SwiftUI fixture for a simulator with those
// words and requires that the build request Xcode records overrides no `SDKROOT` (the override reaches package macro
// targets and breaks them on the simulator); a control build with `-sdk iphonesimulator` put back must show the
// override; a Release build lands in `Release-iphonesimulator` with its dSYM, and an unknown configuration name builds
// the project's default configuration. The first half needs no Xcode; the builds need a full Xcode 27 or later and a
// simulator on iOS 27 or later, and are reported as skipped under an older Xcode.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURE = path.join(__dirname, 'fixtures', 'pbxproj', 'xcode27-swiftui.txt');
/** The fixture's project needs the iOS 27 SDK. */
const FIXTURE_MIN_XCODE_MAJOR = 27;

const { builtAppPath, configurationForProject, decodeSchemeFolderName, derivedDataPathForScheme, derivedDataWorkspacePath, productDirForDestination, schemeFolderName, xcodebuildDestinationArgs } = require(path.join(OUT, 'utils/destination.js'));
const { workspaceKey } = require(path.join(OUT, 'utils/coreDataCodegen.js'));
const tasks = require(path.join(OUT, 'generators/buildTasks.js'));
const { currentXcodeToolchain } = require(path.join(OUT, 'utils/xcodeToolchain.js'));
const { compareVersions, pickSimulator } = require('./lib/xcodebuild.js');

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

const sameList = (left, right) => left.length === right.length && left.every((item, index) => item === right[index]);
const hasSdkFlag = (text) => /(^|\s)-sdk(\s|$)/.test(text);

// ── Shape ────────────────────────────────────────────────────────────────────────────

const SIMULATOR_UDID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const DEVICE_UDID = '00000000-0000000000000000';
const BASE = { projectFile: 'MyApp.xcodeproj', schemeName: 'MyApp', targetName: 'MyApp', productName: 'MyApp' };
const CONFIGS = {
    simulator: { ...BASE, simulatorDevice: 'iPhone', simulatorUdid: SIMULATOR_UDID, destinationType: 'simulator' },
    device: {
        ...BASE, simulatorDevice: 'My iPhone', simulatorUdid: DEVICE_UDID,
        deviceIdentifier: '11111111-2222-3333-4444-555555555555', isPhysicalDevice: true, destinationType: 'device'
    },
    // A configuration stored before destinations had a type: only the boolean says it is a device.
    'device (stored without a destination type)': {
        ...BASE, simulatorDevice: 'My iPhone', simulatorUdid: DEVICE_UDID, isPhysicalDevice: true
    },
    mac: { ...BASE, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' }
};
// The destination as the task lines spell it: every word single-quoted.
const EXPECTED = {
    simulator: ["'-destination'", `'id=${SIMULATOR_UDID}'`],
    device: ["'-destination'", `'id=${DEVICE_UDID}'`, "'-allowProvisioningUpdates'"],
    'device (stored without a destination type)': ["'-destination'", `'id=${DEVICE_UDID}'`, "'-allowProvisioningUpdates'"],
    mac: ["'-destination'", "'platform=macOS'", "'-allowProvisioningUpdates'"]
};
// Passed explicitly so this half never probes the selected Xcode, which two of the command lines otherwise do.
const NO_XCODE = { developerDir: '', appPath: null, version: null, simulatorUI: null };

const WORKSPACE = '/tmp/vsxcode-check-workspace';
const HOSTILE_WORKSPACE = `/tmp/My 'App' \`mkdir WS_TICKED\` $(mkdir WS_SUB)`;

function checkShape() {
    console.log('flags and command lines');
    for (const [name, config] of Object.entries(CONFIGS)) {
        const flags = xcodebuildDestinationArgs(config).map(tasks.shellQuoted);
        report(sameList(flags, EXPECTED[name]), `${name}: ${EXPECTED[name].join(' ')}`, flags.join(' '));

        const lines = {
            'Build': tasks.buildCommandLine(config, WORKSPACE),
            'Build for Testing': tasks.buildForTestingCommandLine(config, WORKSPACE),
            'Test': tasks.testCommandLine(config, WORKSPACE, NO_XCODE)
        };
        // My Mac has no install step: that command line is an error message, not an xcodebuild call.
        if (name !== 'mac') {
            lines['Build and Install'] = tasks.buildInstallCommandLine(config, WORKSPACE, NO_XCODE);
        }
        for (const [task, line] of Object.entries(lines)) {
            report(line.includes(`xcodebuild `) && line.includes(flags.join(' ')) && !hasSdkFlag(line),
                `${name}: ${task} passes those flags and no -sdk`);
        }
    }
    const wsA = derivedDataPathForScheme('/tmp/worktree-a', 'My/App');
    const wsB = derivedDataPathForScheme('/tmp/worktree-b', 'My/App');
    report(wsA !== wsB && path.dirname(wsA) === derivedDataWorkspacePath('/tmp/worktree-a') && path.basename(wsA) === schemeFolderName('My/App') && path.basename(wsA) === 'My%2FApp',
        'DerivedData is keyed by workspace and scheme folder, with `/` encoded as %2F', `${wsA} vs ${wsB}`);
    const wsRoot = derivedDataWorkspacePath('/tmp/worktree-a');
    const trickySchemes = ['.', '..', '%2E', '%2E%2E', 'Foo/Bar', 'Foo%2FBar', 'Foo%25Bar', '100% Real/App', 'My/App'];
    const encodedSchemes = trickySchemes.map((s) => schemeFolderName(s));
    const uniqueEncoded = new Set(encodedSchemes);
    const allSafe = trickySchemes.every((s, idx) => {
        const enc = encodedSchemes[idx];
        const full = derivedDataPathForScheme('/tmp/worktree-a', s);
        return enc !== '' && enc !== '.' && enc !== '..' && !enc.includes('/')
            && path.dirname(full) === wsRoot
            && decodeSchemeFolderName(enc) === s;
    });
    const emptyFolder = schemeFolderName('');
    const emptyFull = derivedDataPathForScheme('/tmp/worktree-a', '');
    report(
        uniqueEncoded.size === trickySchemes.length && allSafe
            && emptyFolder === '_' && path.dirname(emptyFull) === wsRoot,
        'schemeFolderName is collision-free, traversal-safe (`.`, `..`, `%`, `/`, empty), and round-trips via decodeSchemeFolderName',
        JSON.stringify(trickySchemes.map((s, idx) => `${s}->${encodedSchemes[idx]}->${decodeSchemeFolderName(encodedSchemes[idx])}`))
    );
}

/** What zsh (`-f`, this process's HOME) makes of one word: `print -r --` prints it as the command would receive it. */
function zshValue(word, env = process.env) {
    const printed = spawnSync('/bin/zsh', ['-f', '-c', `print -r -- ${word}`], { encoding: 'utf8', env });
    return printed.status === 0 ? printed.stdout.replace(/\n$/, '') : `exit ${printed.status}: ${(printed.stderr || '').trim()}`;
}

/** The configuration words of a command line, as zsh would pass them: `-configuration 'App Store'` gives `App Store`. */
function configurationOf(line) {
    const found = /-configuration '((?:[^']|'\\'')*)'/.exec(line);
    return found ? found[1].replace(/'\\''/g, "'") : undefined;
}

const SUFFIX = { simulator: '-iphonesimulator', device: '-iphoneos', 'device (stored without a destination type)': '-iphoneos', mac: '' };

function checkConfigurations() {
    console.log('build configuration');
    for (const [name, base] of Object.entries(CONFIGS)) {
        for (const stored of [undefined, 'Release', 'App Store', 'Beta "q" $X `y`']) {
            const config = stored === undefined ? base : { ...base, buildConfiguration: stored };
            const expected = stored ?? 'Debug';
            const label = `${name}, ${stored === undefined ? 'nothing stored' : stored}`;
            const folder = `Build/Products/${expected}${SUFFIX[name]}/MyApp.app`;
            // The app as the user's command lines name it: its absolute path, one single-quoted word.
            const word = tasks.shellQuoted(builtAppPath(config, WORKSPACE));
            const build = tasks.buildCommandLine(config, WORKSPACE);
            report(configurationOf(build) === expected, `${label}: Build builds ${expected}`, configurationOf(build));
            report(configurationOf(tasks.buildForTestingCommandLine(config, WORKSPACE)) === 'Debug' && configurationOf(tasks.testCommandLine(config, WORKSPACE, NO_XCODE)) === 'Debug',
                `${label}: Build for Testing and Test build Debug`);
            report(builtAppPath(config, WORKSPACE).endsWith(`/${folder}`), `${label}: the app is looked for in ${expected}${SUFFIX[name]}`, builtAppPath(config, WORKSPACE));
            report(tasks.appBundleShellWord(config, WORKSPACE) === word && zshValue(word) === builtAppPath(config, WORKSPACE),
                `${label}: the command lines' word for the app is that app`, `${tasks.appBundleShellWord(config, WORKSPACE)} → ${zshValue(tasks.appBundleShellWord(config, WORKSPACE))}`);
            if (name === 'mac') {
                report(build.includes(`touch -c ${word}`), `${label}: Build touches that app`);
                continue;
            }
            const install = tasks.buildInstallCommandLine(config, WORKSPACE, NO_XCODE);
            report(configurationOf(install) === expected && install.includes(` ${word}`), `${label}: Build and Install builds ${expected} and installs from its folder`);
            report(tasks.runAndDebugCommandLine(config, WORKSPACE).includes(` ${word}/Info.plist`), `${label}: Run and Debug reads the bundle id of that app`);
            if (name !== 'simulator') {
                report(tasks.debugConsoleCommandLine(config, WORKSPACE).includes(` ${word}/Info.plist`), `${label}: the device console reads the bundle id of that app`);
            }
        }
    }
    report(productDirForDestination('simulator') === 'Debug-iphonesimulator' && productDirForDestination('device') === 'Debug-iphoneos' && productDirForDestination('mac') === 'Debug',
        "the products folder the editor's callers ask for is still Debug's");
    // Xcode keeps any configuration name as text in the products folder (measured with Xcode 27.2), so none is refused.
    const kept = configurationForProject('Beta "q"', ['Debug', 'Beta "q"']);
    const unknown = configurationForProject('Nope', ['Release', 'Debug']);
    const first = configurationForProject(undefined, ['Release', 'Beta $X']);
    report(kept === 'Beta "q"' && unknown === 'Debug' && first === 'Release',
        'a name the project defines is kept whatever it holds; one it lacks gives Debug, else its first', `${kept} / ${unknown} / ${first}`);
}

/**
 * A temp folder for running command lines against stand-in tools: `bin` (put first on PATH) holds the stand-ins asked
 * for, each logging its argv as one JSON line; the lines run in the empty `cwd`, with HOME set to `home`. A stand-in's
 * body may be given in `bodies`, as a function of `log(tool)`, the command that logs.
 */
function standInShell(prefix, tools, bodies = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    const bin = path.join(root, 'bin');
    const cwd = path.join(root, 'cwd');
    const home = path.join(root, 'home');
    for (const folder of [bin, cwd, home]) { fs.mkdirSync(folder); }
    const record = path.join(root, 'calls.jsonl');
    const recorder = path.join(root, 'record.js');
    fs.writeFileSync(recorder, `require('fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
    fs.writeFileSync(record, '');
    const quoted = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
    const log = (tool) => `${quoted(process.execPath)} ${quoted(recorder)} ${tool} "$@"`;
    const defaults = {
        xcodebuild: () => `exec ${log('xcodebuild')}`,
        xcrun: () => `exec ${log('xcrun')}`,
        touch: () => `exec ${log('touch')}`,
        plutil: () => `${log('plutil')}\necho com.example.app`,
        perl: () => 'cat'
    };
    for (const tool of tools) {
        fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${(bodies[tool] || defaults[tool])(log)}\n`, { mode: 0o755 });
    }
    const calls = () => fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text));
    return {
        bin, cwd, home, calls,
        run(shell, args, line) {
            fs.writeFileSync(record, '');
            const ran = spawnSync(shell, [...args, line], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, ZDOTDIR: home } });
            return { status: ran.status, calls: calls(), stderr: (ran.stderr || '').trim() };
        },
        /** What appeared in `cwd`, removed. */
        clean() {
            const made = fs.readdirSync(cwd);
            for (const entry of made) { fs.rmSync(path.join(cwd, entry), { recursive: true, force: true }); }
            return made;
        },
        remove() { fs.rmSync(root, { recursive: true, force: true }); }
    };
}

/**
 * The user's command lines that name the built app, run by a real zsh (`-f`) in an empty folder with a product name
 * holding a quote, a backtick and `$(…)` (each a real `mkdir` there, were it run): stand-ins for xcodebuild, plutil (it
 * prints a bundle id), xcrun, touch and perl on PATH log their arguments, and each tool must get the app's literal
 * absolute path, `…/<name>.app` and `…/<name>.app/Info.plist`, the folder staying empty, while HOME is another folder.
 * Build & Run's simulator install (`simulatorInstallCommandLine`, which VS Code runs through /bin/sh), with a udid and
 * a bundle id that hold `$(…)` too, likewise.
 */
function checkComposedLines() {
    console.log('the app path in the command lines, through the shell');
    const shell = standInShell('vsxcode-build-commands-lines-', ['xcodebuild', 'xcrun', 'touch', 'plutil', 'perl']);
    try {
        const name = `My 'App' \`mkdir TICKED\` $(mkdir SUBSTITUTED)`;
        const hostile = (config) => ({ ...config, productName: name });
        const appOf = (config) => builtAppPath(hostile(config), HOSTILE_WORKSPACE);
        const plist = (config) => ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${appOf(config)}/Info.plist`];
        const cases = [
            ['Build, the Mac', tasks.buildCommandLine(hostile(CONFIGS.mac), HOSTILE_WORKSPACE), [['touch', '-c', appOf(CONFIGS.mac)]]],
            ['Build and Install, a simulator', tasks.buildInstallCommandLine(hostile(CONFIGS.simulator), HOSTILE_WORKSPACE, NO_XCODE),
                [plist(CONFIGS.simulator), ['xcrun', 'simctl', 'install', SIMULATOR_UDID, appOf(CONFIGS.simulator)]]],
            ['Build and Install, a device', tasks.buildInstallCommandLine(hostile(CONFIGS.device), HOSTILE_WORKSPACE, NO_XCODE),
                [plist(CONFIGS.device), ['xcrun', 'devicectl', 'device', 'install', 'app', '--device', CONFIGS.device.deviceIdentifier, appOf(CONFIGS.device)]]],
            ['Run and Debug, a simulator', tasks.runAndDebugCommandLine(hostile(CONFIGS.simulator), HOSTILE_WORKSPACE), [plist(CONFIGS.simulator)]],
            ['Run and Debug, a device', tasks.runAndDebugCommandLine(hostile(CONFIGS.device), HOSTILE_WORKSPACE), [plist(CONFIGS.device)]],
            ['the device console', tasks.debugConsoleCommandLine(hostile(CONFIGS.device), HOSTILE_WORKSPACE), [plist(CONFIGS.device)]]
        ];
        const check = (label, ran, wanted) => {
            const missing = wanted.filter((call) => !ran.calls.some((got) => JSON.stringify(got) === JSON.stringify(call)));
            const made = shell.clean();
            report(missing.length === 0 && made.length === 0, `${label}: each tool gets the app's literal path, and nothing else runs`,
                missing.length || made.length
                    ? `missing ${JSON.stringify(missing)}; made ${JSON.stringify(made)}; got ${JSON.stringify(ran.calls).slice(0, 300)}${ran.stderr ? `; ${ran.stderr.split('\n')[0]}` : ''}`
                    : undefined);
        };
        const environment = { ...process.env, HOME: shell.home, PATH: `${shell.bin}:${process.env.PATH}` };
        for (const [dir, config] of [['Debug-iphonesimulator', CONFIGS.simulator], ['Debug-iphoneos', CONFIGS.device], ['Debug', CONFIGS.mac]]) {
            const printed = spawnSync('/bin/zsh', ['-f', '-c', `print -r -- ${tasks.appBundleShellWord(hostile(config), HOSTILE_WORKSPACE)}`], { cwd: shell.cwd, encoding: 'utf8', env: environment });
            const made = shell.clean();
            report(printed.stdout === `${appOf(config)}\n` && made.length === 0, `the word for ${dir}'s app is its literal path, and nothing runs`,
                printed.stdout === `${appOf(config)}\n` && made.length === 0 ? undefined : `printed ${JSON.stringify(printed.stdout)}; made ${JSON.stringify(made)}`);
        }
        for (const [label, line, wanted] of cases) {
            check(label, shell.run('/bin/zsh', ['-f', '-c'], line), wanted);
        }
        const absolute = path.join(shell.cwd, '..', 'Debug Products', `${name}.app`);
        const udid = 'iPhone $(mkdir SUBSTITUTED_UDID)';
        const bundleId = 'com.example.$(mkdir SUBSTITUTED_ID)';
        check("Build & Run's simulator install", shell.run('/bin/sh', ['-c'], tasks.simulatorInstallCommandLine(udid, bundleId, absolute)),
            [['xcrun', 'simctl', 'boot', udid], ['xcrun', 'simctl', 'terminate', udid, bundleId], ['xcrun', 'simctl', 'install', udid, absolute]]);
    } finally {
        shell.remove();
    }
}

/**
 * Every task line with a project, scheme, target and simulator name holding quotes, backticks and `$(touch MARKER)`,
 * run by a real zsh (`-f`) in an empty folder: stand-ins for xcodebuild, xcrun and plutil (which prints a bundle id)
 * log their argv, while `touch` and `perl` are the system's, so a substitution that runs leaves MARKER. Each line's
 * calls must be these, word for word, and no file may appear.
 */
function checkTaskLines() {
    console.log('every value of the task lines, through the shell');
    const shell = standInShell('vsxcode-build-commands-tasks-', ['xcodebuild', 'xcrun', 'plutil']);
    try {
        const project = "My App's.xcodeproj";
        const scheme = 'My $(touch MARKER) "q" `x`';
        const target = 'Kit`s';
        // A selection stored before udids were kept names its simulator instead.
        const simulatorName = 'iPhone $(touch MARKER)';
        const device = CONFIGS.device.deviceIdentifier;
        const base = { projectFile: project, schemeName: scheme, targetName: target, productName: 'MyApp' };
        const configs = {
            simulator: { ...base, simulatorDevice: simulatorName, simulatorUdid: '', destinationType: 'simulator' },
            device: { ...base, simulatorDevice: 'My iPhone', simulatorUdid: DEVICE_UDID, deviceIdentifier: device, isPhysicalDevice: true, destinationType: 'device' },
            mac: { ...base, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' }
        };
        const destination = {
            simulator: ['-destination', `id=${simulatorName}`],
            device: ['-destination', `id=${DEVICE_UDID}`, '-allowProvisioningUpdates'],
            mac: ['-destination', 'platform=macOS', '-allowProvisioningUpdates']
        };
        const xcodebuild = (kind, ...action) => ['xcodebuild', '-project', project, '-scheme', scheme, '-configuration', 'Debug',
            ...destination[kind], '-derivedDataPath', derivedDataPathForScheme(HOSTILE_WORKSPACE, scheme), ...action];
        const app = (kind) => builtAppPath(configs[kind], HOSTILE_WORKSPACE);
        const plist = (kind) => ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${app(kind)}/Info.plist`];
        const cases = [
            ['Build, a simulator', tasks.buildCommandLine(configs.simulator, HOSTILE_WORKSPACE), [xcodebuild('simulator', 'build')]],
            ['Build, a device', tasks.buildCommandLine(configs.device, HOSTILE_WORKSPACE), [xcodebuild('device', 'build')]],
            ['Build, the Mac', tasks.buildCommandLine(configs.mac, HOSTILE_WORKSPACE), [xcodebuild('mac', 'build')]],
            ['Build and Install, a simulator', tasks.buildInstallCommandLine(configs.simulator, HOSTILE_WORKSPACE, NO_XCODE), [
                xcodebuild('simulator', 'build'), plist('simulator'),
                ['xcrun', 'simctl', 'boot', simulatorName], ['xcrun', 'simctl', 'terminate', simulatorName, 'com.example.app'],
                ['xcrun', 'simctl', 'install', simulatorName, app('simulator')]]],
            ['Build and Install, a device', tasks.buildInstallCommandLine(configs.device, HOSTILE_WORKSPACE, NO_XCODE), [
                xcodebuild('device', 'build'), plist('device'),
                ['xcrun', 'devicectl', 'device', 'install', 'app', '--device', device, app('device')],
                ['xcrun', 'devicectl', 'device', 'process', 'launch', '--device', device, 'com.example.app']]],
            ['Run and Debug, a simulator', tasks.runAndDebugCommandLine(configs.simulator, HOSTILE_WORKSPACE), [
                plist('simulator'), ['xcrun', 'simctl', 'launch', '--console-pty', '--wait-for-debugger', simulatorName, 'com.example.app']]],
            ['Run and Debug, a device', tasks.runAndDebugCommandLine(configs.device, HOSTILE_WORKSPACE), [
                plist('device'), ['xcrun', 'devicectl', 'device', 'process', 'launch', '--device', device, '--console', 'com.example.app']]],
            ['the device console', tasks.debugConsoleCommandLine(configs.device, HOSTILE_WORKSPACE), [
                plist('device'), ['xcrun', 'devicectl', 'device', 'process', 'launch', '--device', device, '--console', '--start-stopped', '--terminate-existing', 'com.example.app']]],
            ['Build for Testing, a simulator', tasks.buildForTestingCommandLine(configs.simulator, HOSTILE_WORKSPACE), [xcodebuild('simulator', 'build-for-testing', `-only-testing:${target}`)]],
            ['Test, a simulator', tasks.testCommandLine(configs.simulator, HOSTILE_WORKSPACE, NO_XCODE), [
                ['xcrun', 'simctl', 'boot', simulatorName], xcodebuild('simulator', 'test', `-only-testing:${target}`)]],
            ['Test, a device', tasks.testCommandLine(configs.device, HOSTILE_WORKSPACE, NO_XCODE), [xcodebuild('device', 'test', `-only-testing:${target}`)]],
            // Optional transient resultBundlePath / resultStreamPath with hostile characters stay literal single-quoted words.
            ['Build with resultBundlePath', tasks.buildCommandLine(configs.simulator, HOSTILE_WORKSPACE, { resultBundlePath: '/tmp/vsxcode $(touch MARKER) \'q\'/build.xcresult' }), [
                xcodebuild('simulator', '-resultBundlePath', '/tmp/vsxcode $(touch MARKER) \'q\'/build.xcresult', 'build')]],
            ['Build for Testing with resultBundlePath', tasks.buildForTestingCommandLine(configs.simulator, HOSTILE_WORKSPACE, { resultBundlePath: '/tmp/bft `x`/build.xcresult' }), [
                xcodebuild('simulator', '-resultBundlePath', '/tmp/bft `x`/build.xcresult', 'build-for-testing', `-only-testing:${target}`)]],
            ['Build and Install (simulator) with resultBundlePath', tasks.buildInstallCommandLine(configs.simulator, HOSTILE_WORKSPACE, NO_XCODE, { resultBundlePath: '/tmp/bi $(touch MARKER)/build.xcresult' }), [
                xcodebuild('simulator', '-resultBundlePath', '/tmp/bi $(touch MARKER)/build.xcresult', 'build'), plist('simulator'),
                ['xcrun', 'simctl', 'boot', simulatorName], ['xcrun', 'simctl', 'terminate', simulatorName, 'com.example.app'],
                ['xcrun', 'simctl', 'install', simulatorName, app('simulator')]]],
            ['Test with resultBundlePath and resultStreamPath', tasks.testCommandLine(configs.device, HOSTILE_WORKSPACE, NO_XCODE, {
                resultBundlePath: '/tmp/t $(touch MARKER)/build.xcresult',
                resultStreamPath: '/tmp/t $(touch MARKER)/results.stream'
            }), [xcodebuild('device', '-resultBundlePath', '/tmp/t $(touch MARKER)/build.xcresult', '-resultStreamPath', '/tmp/t $(touch MARKER)/results.stream', 'test', `-only-testing:${target}`)]],
            ['Testing view build-for-testing with resultBundlePath', tasks.testingViewCommandLine(configs.mac, HOSTILE_WORKSPACE, {
                action: 'build-for-testing', include: [target], exclude: [], resultBundlePath: '/tmp/tv `x`/build.xcresult'
            }, NO_XCODE), [xcodebuild('mac', '-resultBundlePath', '/tmp/tv `x`/build.xcresult', 'build-for-testing', `-only-testing:${target}`)]]
        ];
        for (const [label, line, wanted] of cases) {
            const ran = shell.run('/bin/zsh', ['-f', '-c'], line);
            const made = shell.clean();
            const same = JSON.stringify(ran.calls) === JSON.stringify(wanted);
            report(same && made.length === 0, `${label}: each tool gets each value as one word, and nothing else runs`,
                same && made.length === 0 ? undefined : `got ${JSON.stringify(ran.calls).slice(0, 400)}; made ${JSON.stringify(made)}${ran.stderr ? `; ${ran.stderr.split('\n')[0]}` : ''}`);
        }
        // Console launch commands use `set -eo pipefail` so a failing `xcrun` is not masked to exit 0 by the perl pipe.
        fs.writeFileSync(path.join(shell.bin, 'xcrun'), '#!/bin/sh\necho "launch error" >&2\nexit 42\n', { mode: 0o755 });
        for (const [label, line] of [
            ['Run and Debug (simulator) pipefail', tasks.runAndDebugCommandLine(configs.simulator, HOSTILE_WORKSPACE)],
            ['Run and Debug (device) pipefail', tasks.runAndDebugCommandLine(configs.device, HOSTILE_WORKSPACE)],
            ['Device console pipefail', tasks.debugConsoleCommandLine(configs.device, HOSTILE_WORKSPACE)]
        ]) {
            const res = spawnSync('/bin/zsh', ['-f', '-c', line], {
                cwd: shell.cwd,
                encoding: 'utf8',
                env: { ...process.env, HOME: shell.home, PATH: `${shell.bin}:${process.env.PATH}` }
            });
            report(res.status === 42, `${label}: propagates non-zero xcrun exit past perl timestamp pipe`, `exit ${res.status}`);
        }
    } finally {
        shell.remove();
    }
}

/** The argv of the single xcrun commands VS Code runs without a shell, and lldb's quoting of a process name. */
function checkHelpers() {
    console.log("the single xcrun commands' arguments, and lldb's quoting");
    const id = 'com.example.$(touch MARKER)';
    const device = CONFIGS.device.deviceIdentifier;
    report(sameList(tasks.simctlUninstallArgs(SIMULATOR_UDID, id), ['simctl', 'uninstall', SIMULATOR_UDID, id])
        && sameList(tasks.devicectlUninstallArgs(device, id), ['devicectl', 'device', 'uninstall', 'app', '--device', device, id])
        && sameList(tasks.simctlTerminateArgs(SIMULATOR_UDID, id), ['simctl', 'terminate', SIMULATOR_UDID, id]),
    'the uninstall and terminate commands take each value as one argument, as it is');
    const pairs = [['My App', '"My App"'], ['My "App"', '"My \\"App\\""'], ['My \\App', '"My \\\\App"'], ['My `App` $HOME', '"My `App` $HOME"']];
    const wrong = pairs.filter(([name, want]) => tasks.lldbQuoted(name) !== want);
    report(wrong.length === 0, 'lldbQuoted: the name in double quotes, a backslash and a quote escaped, a space, `$` and a backtick kept',
        wrong.length ? wrong.map(([name]) => `${name} → ${tasks.lldbQuoted(name)}`).join('; ') : undefined);
}

/**
 * The installed apps of a simulator, read without a shell: with stand-ins for xcrun (which prints an old-style plist of
 * one app of the user's and one of the system's) and xcodebuild (the first-launch check) first on PATH and the process
 * in an empty folder, a simulator name holding `$(touch MARKER)` reaches xcrun as one argument, and nothing runs.
 */
async function checkListApps() {
    console.log("a simulator's apps, read without a shell");
    const plist = '{\n    "com.example.app" = {\n        ApplicationType = User;\n        CFBundleIdentifier = "com.example.app";\n        CFBundleName = MyApp;\n    };\n'
        + '    "com.apple.mobilesafari" = {\n        ApplicationType = System;\n        CFBundleIdentifier = "com.apple.mobilesafari";\n    };\n}\n';
    const shell = standInShell('vsxcode-build-commands-listapps-', ['xcrun', 'xcodebuild'], {
        xcrun: (log) => `${log('xcrun')}\ncat <<'PLIST'\n${plist}PLIST`
    });
    const { listInstalledSimulatorApps } = require(path.join(OUT, 'utils/bundleId.js'));
    const name = 'iPhone $(touch MARKER)';
    const saved = { path: process.env.PATH, cwd: process.cwd() };
    let apps = [];
    try {
        process.env.PATH = `${shell.bin}:${saved.path}`;
        process.chdir(shell.cwd);
        apps = await listInstalledSimulatorApps(name);
    } finally {
        process.env.PATH = saved.path;
        process.chdir(saved.cwd);
    }
    try {
        const listed = shell.calls().find((call) => call[0] === 'xcrun');
        const made = shell.clean();
        report(JSON.stringify(listed) === JSON.stringify(['xcrun', 'simctl', 'listapps', name]) && made.length === 0
            && apps.length === 1 && apps[0].bundleId === 'com.example.app',
        "xcrun gets the simulator's name as one argument, nothing else runs, and the user's app is read",
        `xcrun ${JSON.stringify(listed)}; made ${JSON.stringify(made)}; apps ${JSON.stringify(apps.map((app) => app.bundleId))}`);
    } finally {
        shell.remove();
    }
}

/**
 * lldb's reading of a process name as `lldbQuoted` spells it (measured with Xcode 27.2's lldb): `process attach` names
 * the name it looked for, and `device process attach` gets past its options to the missing device. One lldb run per
 * command: `--batch` stops at the first failing one. Control: an unquoted name with a space is refused.
 */
function checkLldb() {
    console.log("lldb's reading of a quoted process name");
    if (spawnSync('xcrun', ['-f', 'lldb'], { encoding: 'utf8' }).status !== 0) {
        console.log('  SKIP  no lldb: a full Xcode is needed');
        return;
    }
    const ask = (command) => {
        const ran = spawnSync('xcrun', ['lldb', '--batch', '--no-lldbinit', '-o', command], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 120000 });
        return `${ran.stdout || ''}${ran.stderr || ''}`;
    };
    for (const name of ['My App', 'My "App"', 'My \\App', 'My `App` $HOME']) {
        const quoted = tasks.lldbQuoted(name);
        const attach = ask(`process attach --name ${quoted}`);
        const device = ask(`device process attach --name ${quoted} --include-existing`);
        report(attach.split('\n').some((line) => line.endsWith(`could not find a process named ${name}`)) && device.includes('no device selected'),
            `${JSON.stringify(name)}: lldb reads ${quoted} as the name`, `${attach.split('\n').find((line) => /error/.test(line)) || attach.trim().slice(0, 120)} | ${device.trim().split('\n').pop()}`);
    }
    const unquoted = ask('device process attach --name My App --include-existing');
    report(unquoted.includes("doesn't take any arguments"), 'control: an unquoted name with a space is refused', unquoted.trim().split('\n').pop());
}

// ── Live ─────────────────────────────────────────────────────────────────────────────

const APP_SOURCE = `import SwiftUI

@main
struct SwiftUISampleApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
`;
const VIEW_SOURCE = `import SwiftUI

struct ContentView: View {
    var body: some View {
        Text("Hello")
    }
}
`;

/** The command-line overrides of the newest build request in a DerivedData folder; undefined when no request was recorded. */
function commandLineOverrides(derivedData) {
    const root = path.join(derivedData, 'Build', 'Intermediates.noindex', 'XCBuildData');
    let requests = [];
    try {
        requests = fs.readdirSync(root)
            .filter((name) => name.endsWith('.xcbuilddata'))
            .map((name) => path.join(root, name, 'build-request.json'))
            .filter((file) => fs.existsSync(file));
    } catch {
        return undefined;
    }
    if (requests.length === 0) { return undefined; }
    requests.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
    const request = JSON.parse(fs.readFileSync(requests[0], 'utf8'));
    return request?.parameters?.overrides?.commandLine?.table ?? {};
}

function checkLive() {
    console.log('simulator build of the SwiftUI fixture');
    const xcode = currentXcodeToolchain();
    if (!xcode.version || xcode.version.major < FIXTURE_MIN_XCODE_MAJOR) {
        const found = xcode.version ? `Xcode ${xcode.version.major}.${xcode.version.minor}` : 'no readable Xcode version';
        console.log(`  SKIP  the fixture needs Xcode ${FIXTURE_MIN_XCODE_MAJOR} or later; selected: ${found}`);
        return;
    }

    const fixture = fs.readFileSync(FIXTURE, 'utf8');
    const minimum = [...fixture.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([0-9.]+);/g)].map((match) => match[1])
        .sort(compareVersions).pop();
    const simulator = minimum ? pickSimulator(minimum) : undefined;
    report(simulator !== undefined, `an available iPhone simulator runs iOS ${minimum} or later`,
        simulator ? `${simulator.name}, iOS ${simulator.version}` : 'none found; install one in Xcode and run again');
    if (!simulator) { return; }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-build-commands-'));
    const before = failures;
    try {
        const work = path.join(tmp, 'SwiftUISample');
        fs.mkdirSync(path.join(work, 'SwiftUISample.xcodeproj'), { recursive: true });
        fs.mkdirSync(path.join(work, 'SwiftUISample'), { recursive: true });
        fs.writeFileSync(path.join(work, 'SwiftUISample.xcodeproj', 'project.pbxproj'), fixture);
        fs.writeFileSync(path.join(work, 'SwiftUISample', 'SwiftUISampleApp.swift'), APP_SOURCE);
        fs.writeFileSync(path.join(work, 'SwiftUISample', 'ContentView.swift'), VIEW_SOURCE);

        // The shape xcodebuildArgs gives the tasks, with a DerivedData of its own and signing off (the fixture's team is a placeholder).
        const build = (name, flags, configurationWords = "-configuration 'Debug'") => {
            const derivedData = path.join(tmp, `DerivedData-${name}`);
            const commandLine = [
                'xcodebuild', '-project "SwiftUISample.xcodeproj"', '-scheme "SwiftUISample"', configurationWords,
                ...flags, `-derivedDataPath "${derivedData}"`, 'CODE_SIGNING_ALLOWED=NO', 'build 2>&1'
            ].join(' ');
            const result = spawnSync('/bin/zsh', ['-c', commandLine], { cwd: work, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
            fs.writeFileSync(path.join(tmp, `${name}.log`), result.stdout || '');
            return { status: result.status, derivedData, overrides: commandLineOverrides(derivedData) };
        };

        const flags = xcodebuildDestinationArgs({
            ...BASE, simulatorDevice: simulator.name, simulatorUdid: simulator.udid, destinationType: 'simulator'
        }).map(tasks.shellQuoted);

        const own = build('destination-only', flags);
        report(own.status === 0, 'the build succeeds with the flags VSXcode passes', `exit ${own.status}`);
        report(fs.existsSync(path.join(own.derivedData, 'Build', 'Products', 'Debug-iphonesimulator')),
            'its products are in Debug-iphonesimulator');
        report(own.overrides !== undefined, 'Xcode recorded a build request');
        report(own.overrides !== undefined && !('SDKROOT' in own.overrides), 'the build request overrides no SDKROOT',
            own.overrides ? `overrides: ${Object.keys(own.overrides).join(', ') || 'none'}` : undefined);

        const control = build('with-sdk', ['-sdk iphonesimulator', ...flags]);
        report(control.overrides !== undefined && 'SDKROOT' in control.overrides,
            'control: with -sdk put back, the build request does override SDKROOT',
            control.overrides ? `SDKROOT = ${control.overrides.SDKROOT}` : `exit ${control.status}, no build request`);

        // The configuration words exactly as Build passes them for a stored Release.
        const releaseLine = tasks.buildCommandLine({ ...BASE, simulatorDevice: simulator.name, simulatorUdid: simulator.udid, destinationType: 'simulator', buildConfiguration: 'Release' }, work);
        const releaseWords = /-configuration '[^']*'/.exec(releaseLine)[0];
        const release = build('release', flags, releaseWords);
        const releaseProducts = path.join(release.derivedData, 'Build', 'Products', 'Release-iphonesimulator');
        report(release.status === 0 && fs.existsSync(path.join(releaseProducts, 'SwiftUISample.app')) && fs.existsSync(path.join(releaseProducts, 'SwiftUISample.app.dSYM')),
            `with ${releaseWords} the build succeeds into Release-iphonesimulator, its dSYM beside the app`, `exit ${release.status}`);
        // xcodebuild takes a name it doesn't know for the project's default configuration (the fixture's is Release).
        const unknown = build('unknown', flags, "-configuration 'Nope'");
        const unknownProducts = fs.existsSync(path.join(unknown.derivedData, 'Build', 'Products')) ? fs.readdirSync(path.join(unknown.derivedData, 'Build', 'Products')) : [];
        report(unknown.status === 0 && unknownProducts.includes('Release-iphonesimulator') && !unknownProducts.includes('Nope-iphonesimulator'),
            "an unknown name builds the project's default configuration, which is why only a name the project defines is stored",
            `exit ${unknown.status}, products: ${unknownProducts.join(', ') || 'none'}`);
    } catch (error) {
        // Something threw before the checks finished: say where the logs are instead of leaving the folder unnamed.
        console.log(`        work folder kept in ${tmp}`);
        throw error;
    }

    if (failures > before) {
        console.log(`        logs kept in ${tmp}`);
    } else {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

/** Live check: two linked git worktrees of the same scheme pinning distinct package versions build concurrently under a temp HOME without colliding. */
async function checkConcurrentWorktrees() {
    console.log('concurrent git worktrees');
    const xcode = currentXcodeToolchain();
    if (!xcode.version || xcode.version.major < FIXTURE_MIN_XCODE_MAJOR) {
        const found = xcode.version ? `Xcode ${xcode.version.major}.${xcode.version.minor}` : 'no readable Xcode version';
        console.log(`  SKIP  needs Xcode ${FIXTURE_MIN_XCODE_MAJOR} or later; selected: ${found}`);
        return;
    }
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-worktrees-')));
    const before = failures;
    try {
        const fakeHome = path.join(tmp, 'home');
        fs.mkdirSync(fakeHome, { recursive: true });
        const pkgDir = path.join(tmp, 'TinyPkg');
        fs.mkdirSync(path.join(pkgDir, 'Sources', 'TinyPkg'), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'Package.swift'), [
            '// swift-tools-version: 5.9',
            'import PackageDescription',
            'let package = Package(',
            '    name: "TinyPkg",',
            '    products: [.library(name: "TinyPkg", targets: ["TinyPkg"])],',
            '    targets: [.target(name: "TinyPkg")]',
            ')',
            ''
        ].join('\n'));
        fs.writeFileSync(path.join(pkgDir, 'Sources', 'TinyPkg', 'Tiny.swift'), 'public let tinyVersion = 1\n');
        const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
        execFileSync('git', ['init', '-q'], { cwd: pkgDir, env: gitEnv });
        execFileSync('git', ['add', '.'], { cwd: pkgDir, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'v1'], { cwd: pkgDir, env: gitEnv });
        execFileSync('git', ['tag', '1.0.0'], { cwd: pkgDir, env: gitEnv });
        fs.writeFileSync(path.join(pkgDir, 'Sources', 'TinyPkg', 'Tiny.swift'), 'public let tinyVersion = 2\n');
        execFileSync('git', ['add', '.'], { cwd: pkgDir, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'v2'], { cwd: pkgDir, env: gitEnv });
        execFileSync('git', ['tag', '2.0.0'], { cwd: pkgDir, env: gitEnv });

        const makeXcproj = (ver) => JSON.stringify({
            'default-configuration': 'Release',
            configurations: ['Debug', 'Release'],
            localizations: { development: 'en', supported: ['Base'] },
            packages: [{ kind: 'remote', repository: `file://${pkgDir}`, version: { version: ver } }],
            files: [
                { kind: 'folder', path: 'Sources', 'target-membership': ['WorktreeApp'] },
                { kind: 'group', name: 'Products', children: [
                    { path: '<PRODUCTS>/WorktreeApp.framework', id: 'AA00000000000000000000A1', type: 'wrapper.framework', index: false }
                ] }
            ],
            targets: [{
                name: 'WorktreeApp',
                id: 'AA00000000000000000000B1',
                product: 'Products/WorktreeApp.framework',
                'product-type': 'framework',
                dependencies: [{ kind: 'package', package: 'TinyPkg', 'product-name': 'TinyPkg' }],
                'build-phases': ['compile-sources', 'frameworks'],
                'package-product-members': [{ package: 'TinyPkg', 'product-name': 'TinyPkg', 'build-phase': { 'build-phase': 'frameworks' } }],
                'build-settings': {
                    DEFINES_MODULE: 'YES',
                    GENERATE_INFOPLIST_FILE: 'YES',
                    PRODUCT_BUNDLE_IDENTIFIER: 'com.example.worktreeapp',
                    PRODUCT_NAME: '$(TARGET_NAME)',
                    SWIFT_VERSION: '5.0'
                }
            }],
            'build-settings': { MACOSX_DEPLOYMENT_TARGET: '14.0', SDKROOT: 'macosx', SUPPORTED_PLATFORMS: 'macosx' },
            'last-upgrade': '27.0',
            'last-swift-update': '27.0'
        }, null, 2);

        const mainRepo = path.join(tmp, 'MainRepo');
        fs.mkdirSync(path.join(mainRepo, 'WorktreeApp.xcodeproj'), { recursive: true });
        fs.mkdirSync(path.join(mainRepo, 'Sources'), { recursive: true });
        fs.writeFileSync(path.join(mainRepo, 'WorktreeApp.xcodeproj', 'project.xcproj'), makeXcproj('1.0.0'));
        fs.writeFileSync(path.join(mainRepo, 'Sources', 'Check.swift'), 'import TinyPkg\npublic func check() -> Int { tinyVersion }\n');
        execFileSync('git', ['init', '-q'], { cwd: mainRepo, env: gitEnv });
        execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo, env: gitEnv });

        const worktree = path.join(tmp, 'Worktree2');
        execFileSync('git', ['worktree', 'add', '-q', '-b', 'v2', worktree], { cwd: mainRepo, env: gitEnv });
        fs.writeFileSync(path.join(worktree, 'WorktreeApp.xcodeproj', 'project.xcproj'), makeXcproj('2.0.0'));

        const ddMain = path.join(fakeHome, 'Library', 'Developer', 'VSCode', 'DerivedData', workspaceKey(mainRepo), 'WorktreeApp');
        const ddWt = path.join(fakeHome, 'Library', 'Developer', 'VSCode', 'DerivedData', workspaceKey(worktree), 'WorktreeApp');
        const runBuild = (cwd, derivedData) => new Promise((resolve) => {
            const proc = spawn('xcodebuild', [
                '-project', 'WorktreeApp.xcodeproj', '-scheme', 'WorktreeApp', '-configuration', 'Debug',
                '-destination', 'platform=macOS', '-derivedDataPath', derivedData, 'CODE_SIGNING_ALLOWED=NO', 'build'
            ], { cwd, env: { ...process.env, HOME: fakeHome } });
            let out = '';
            proc.stdout.on('data', (chunk) => { out += chunk; });
            proc.stderr.on('data', (chunk) => { out += chunk; });
            proc.on('close', (code) => resolve({ code, tail: out.split('\n').slice(-10).join('\n') }));
        });

        const [first, second] = await Promise.all([runBuild(mainRepo, ddMain), runBuild(worktree, ddWt)]);
        const c1 = path.join(ddMain, 'SourcePackages', 'checkouts', 'TinyPkg', 'Sources', 'TinyPkg', 'Tiny.swift');
        const c2 = path.join(ddWt, 'SourcePackages', 'checkouts', 'TinyPkg', 'Sources', 'TinyPkg', 'Tiny.swift');
        const v1 = fs.existsSync(c1) ? fs.readFileSync(c1, 'utf8').trim() : 'missing';
        const v2 = fs.existsSync(c2) ? fs.readFileSync(c2, 'utf8').trim() : 'missing';
        report(first.code === 0 && second.code === 0 && v1.includes('= 1') && v2.includes('= 2')
            && fs.existsSync(path.join(ddMain, 'Build', 'Products', 'Debug', 'WorktreeApp.framework'))
            && fs.existsSync(path.join(ddWt, 'Build', 'Products', 'Debug', 'WorktreeApp.framework')),
            'two linked git worktrees of the same scheme build concurrently into separate workspace DerivedData trees with distinct package versions',
            `main exit ${first.code} (${v1}), worktree exit ${second.code} (${v2})`);
    } finally {
        if (failures > before) {
            console.log(`        worktrees kept in ${tmp}`);
        } else {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
}

(async () => {
    checkShape();
    checkConfigurations();
    checkComposedLines();
    checkTaskLines();
    checkHelpers();
    await checkListApps();
    checkLldb();
    checkLive();
    await checkConcurrentWorktrees();

    if (failures > 0) {
        console.log(`\n${failures} build command failure(s).`);
        process.exit(1);
    }
    console.log('\nBuild commands OK.');
})();
