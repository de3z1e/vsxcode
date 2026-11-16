#!/usr/bin/env node
/**
 * Build commands check: which xcodebuild flags do VSXcode's build commands pass for a destination?
 *
 * A simulator or a device is named by `-destination "id=<udid>"` alone. `-sdk` is never passed: it becomes an
 * SDKROOT override on every target of the build, package macros included, and a macro built for the simulator
 * can't run on the Mac, so the app that uses it fails to build.
 *
 * Shape (no Xcode needed): the flag list of src/utils/destination.ts for a simulator, a device and My Mac, and
 * the four command lines of src/generators/buildTasks.ts built from it.
 *
 * Live (Xcode 27 or later with a simulator on the fixture's iOS version or later; skipped under an older Xcode,
 * which can't build the fixture): the SwiftUI fixture is built for a simulator with those flags, and the build
 * request Xcode records must carry no SDKROOT among its command-line overrides. A control build with
 * `-sdk iphonesimulator` put back must show the override, so the assertion is one that can fail.
 *
 * Usage: npm run test:build-commands
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURE = path.join(__dirname, 'fixtures', 'pbxproj', 'xcode27-swiftui.txt');
/** The fixture's project needs the iOS 27 SDK. */
const FIXTURE_MIN_XCODE_MAJOR = 27;

const { xcodebuildDestinationFlags } = require(path.join(OUT, 'utils/destination.js'));
const tasks = require(path.join(OUT, 'generators/buildTasks.js'));
const { currentXcodeToolchain } = require(path.join(OUT, 'utils/xcodeToolchain.js'));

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
const EXPECTED = {
    simulator: [`-destination "id=${SIMULATOR_UDID}"`],
    device: [`-destination "id=${DEVICE_UDID}"`, '-allowProvisioningUpdates'],
    'device (stored without a destination type)': [`-destination "id=${DEVICE_UDID}"`, '-allowProvisioningUpdates'],
    mac: [`-destination 'platform=macOS'`, '-allowProvisioningUpdates']
};
// Passed explicitly so this half never probes the selected Xcode, which two of the command lines otherwise do.
const NO_XCODE = { developerDir: '', appPath: null, version: null, simulatorUI: null };

function checkShape() {
    console.log('flags and command lines');
    for (const [name, config] of Object.entries(CONFIGS)) {
        const flags = xcodebuildDestinationFlags(config);
        report(sameList(flags, EXPECTED[name]), `${name}: ${EXPECTED[name].join(' ')}`, flags.join(' '));

        const lines = {
            'Build': tasks.buildCommandLine(config),
            'Build for Testing': tasks.buildForTestingCommandLine(config),
            'Test': tasks.testCommandLine(config, NO_XCODE)
        };
        // My Mac has no install step: that command line is an error message, not an xcodebuild call.
        if (name !== 'mac') {
            lines['Build and Install'] = tasks.buildInstallCommandLine(config, NO_XCODE);
        }
        for (const [task, line] of Object.entries(lines)) {
            report(line.includes(`xcodebuild `) && line.includes(flags.join(' ')) && !hasSdkFlag(line),
                `${name}: ${task} passes those flags and no -sdk`);
        }
    }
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

function compareVersions(left, right) {
    const a = String(left).split('.').map(Number);
    const b = String(right).split('.').map(Number);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
        const diff = (a[index] || 0) - (b[index] || 0);
        if (diff !== 0) { return diff; }
    }
    return 0;
}

/** An available iPhone simulator on the newest iOS runtime that is at least `minimum`; the runtime's own version decides, not its identifier. */
function pickSimulator(minimum) {
    const listing = JSON.parse(execFileSync('xcrun', ['simctl', 'list', '-j'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    const runtimes = (listing.runtimes || [])
        .filter((runtime) => runtime.isAvailable !== false && /^iOS\b/.test(runtime.name || '') && compareVersions(runtime.version, minimum) >= 0)
        .sort((left, right) => compareVersions(right.version, left.version));
    for (const runtime of runtimes) {
        const device = (listing.devices?.[runtime.identifier] || [])
            .find((entry) => entry.isAvailable !== false && /iPhone/.test(entry.name || ''));
        if (device) {
            return { udid: device.udid, name: device.name, version: runtime.version };
        }
    }
    return undefined;
}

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
        const build = (name, flags) => {
            const derivedData = path.join(tmp, `DerivedData-${name}`);
            const commandLine = [
                'xcodebuild', '-project "SwiftUISample.xcodeproj"', '-scheme "SwiftUISample"', '-configuration Debug',
                ...flags, `-derivedDataPath "${derivedData}"`, 'CODE_SIGNING_ALLOWED=NO', 'build 2>&1'
            ].join(' ');
            const result = spawnSync('/bin/zsh', ['-c', commandLine], { cwd: work, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
            fs.writeFileSync(path.join(tmp, `${name}.log`), result.stdout || '');
            return { status: result.status, derivedData, overrides: commandLineOverrides(derivedData) };
        };

        const flags = xcodebuildDestinationFlags({
            ...BASE, simulatorDevice: simulator.name, simulatorUdid: simulator.udid, destinationType: 'simulator'
        });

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

checkShape();
checkLive();

if (failures > 0) {
    console.log(`\n${failures} build command failure(s).`);
    process.exit(1);
}
console.log('\nBuild commands OK.');
