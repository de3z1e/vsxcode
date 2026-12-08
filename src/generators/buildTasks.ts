import type { BuildTaskConfig } from '../types/interfaces';
import { devBundleIdOverrideArgs } from '../utils/bundleId';
import { buildConfigurationOf, builtAppPath, DEFAULT_BUILD_CONFIGURATION, derivedDataPathForScheme, editorBuildDestination, getDestinationType, xcodebuildDestinationArgs } from '../utils/destination';
import { currentXcodeToolchain, revealSimulatorCommand } from '../utils/xcodeToolchain';
import type { XcodeToolchain } from '../utils/xcodeToolchain';

/** Tests build Debug whatever is selected, as Xcode's Test action does: Release turns off testability, which `@testable import` needs. */
const TEST_CONFIGURATION = DEFAULT_BUILD_CONFIGURATION;

/** xcodebuild's words for the user's tasks, every value one single-quoted word: names can hold spaces, quotes, `$` and backticks. */
function xcodebuildArgs(config: BuildTaskConfig, workspacePath: string, configuration: string, derivedDataPath?: string): string[] {
    return [
        'set -eo pipefail; xcodebuild',
        `-project ${shellQuoted(config.projectFile)}`,
        `-scheme ${shellQuoted(config.schemeName)}`,
        `-configuration ${shellQuoted(configuration)}`,
        ...xcodebuildDestinationArgs(config).map(shellQuoted),
        `-derivedDataPath ${shellQuoted(derivedDataPath ?? derivedDataPathForScheme(workspacePath, config.schemeName))}`,
        ...devBundleIdOverrideArgs(config),
    ];
}

// For physical devices, devicectl uses CoreDevice identifier (not hardware UDID)
function devicectlId(config: BuildTaskConfig): string {
    return config.deviceIdentifier || config.simulatorUdid || config.simulatorDevice;
}

/**
 * The built .app for the active destination and configuration as one zsh word: its absolute path single-quoted, so a
 * scheme, configuration or product name holding a quote, a backtick or `$` is text. Every command uses it as it is,
 * never inside quotes of its own, `/Info.plist` appended unquoted.
 */
export function appBundleShellWord(config: BuildTaskConfig, workspacePath: string, derivedDataPath?: string): string {
    return shellQuoted(builtAppPath(config, workspacePath, derivedDataPath));
}

/** Build & Run's install on a simulator, from VS Code: one /bin/sh line, every value single-quoted; boot and terminate may fail. */
export function simulatorInstallCommandLine(udid: string, bundleId: string, appPath: string): string {
    return [
        `xcrun simctl boot ${shellQuoted(udid)} 2>/dev/null || true`,
        `xcrun simctl terminate ${shellQuoted(udid)} ${shellQuoted(bundleId)} 2>/dev/null || true`,
        `xcrun simctl install ${shellQuoted(udid)} ${shellQuoted(appPath)}`,
    ].join(' && ');
}

/** `xcrun`'s arguments to remove an app from a simulator, for execFile: no shell. */
export function simctlUninstallArgs(udid: string, bundleId: string): string[] {
    return ['simctl', 'uninstall', udid, bundleId];
}

/** `xcrun`'s arguments to remove an app from a physical device, for execFile: no shell. */
export function devicectlUninstallArgs(deviceId: string, bundleId: string): string[] {
    return ['devicectl', 'device', 'uninstall', 'app', '--device', deviceId, bundleId];
}

/** `xcrun`'s arguments to stop an app on a simulator, for execFile: no shell. */
export function simctlTerminateArgs(udid: string, bundleId: string): string[] {
    return ['simctl', 'terminate', udid, bundleId];
}

/** One lldb command argument (measured, Xcode 27.2): inside double quotes only `\` and `"` need escaping; `$` and backticks are text. */
export function lldbQuoted(text: string): string {
    return `"${text.replace(/[\\"]/g, '\\$&')}"`;
}

export interface BuildCommandOptions {
    resultBundlePath?: string;
    derivedDataPath?: string;
}

export interface TestCommandOptions extends BuildCommandOptions {
    /** Optional `-resultStreamPath` file (must exist before launch and be paired with `resultBundlePath`). */
    resultStreamPath?: string;
}

export function buildCommandLine(config: BuildTaskConfig, workspacePath: string, options?: BuildCommandOptions): string {
    const parts = [
        ...xcodebuildArgs(config, workspacePath, buildConfigurationOf(config), options?.derivedDataPath),
        ...(options?.resultBundlePath !== undefined ? [`-resultBundlePath ${shellQuoted(options.resultBundlePath)}`] : []),
        'build 2>&1',
    ];
    // IconServices keys its icon cache on the .app wrapper's mod date, which incremental
    // xcodebuild never bumps — Dock/Finder otherwise serve a stale icon after asset edits.
    if (getDestinationType(config) === 'mac') {
        parts.push(`&& touch -c ${appBundleShellWord(config, workspacePath, options?.derivedDataPath)}`);
    }
    return parts.join(' ');
}

/** One argument of a zsh command line, whatever it holds: a workspace's name can carry spaces, quotes, `$` and glob characters. */
export function shellQuoted(text: string): string {
    return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The two actions an editor build can run: the one that also builds what only tests use, and the Build button's. */
export type EditorBuildAction = 'build-for-testing' | 'build';

/**
 * The build VSXcode runs for the editor: the project as it is, unsigned, into the workspace's own build folder, one
 * shape for a simulator, a device and the Mac. It signs nothing and installs nothing, so it carries neither the
 * provisioning flag nor the Dev Bundle ID override of the user's commands. `VSXCODE_EDITOR_BUILD` reaches the
 * project's script phases, which may skip themselves by it; continuing after errors keeps a target that fails from
 * holding back the modules of the others. `skipPackageUpdates` takes the packages from the cache, for a second try
 * where they could not be fetched. Coverage and the sanitizers are off whatever the scheme says, so that two schemes
 * built into the one folder compile a target both build alike (a scheme that gathers coverage or runs a sanitizer
 * compiles it otherwise); the Build action refuses the coverage switch, which is for testing alone. The configuration
 * is the selection's, as for the user's Build; another one than Debug gets `editorConfigurationSettings` besides.
 */
export function editorBuildCommandLine(config: BuildTaskConfig, derivedData: string, action: EditorBuildAction, skipPackageUpdates: boolean = false): string {
    const configuration = buildConfigurationOf(config);
    return [
        'set -eo pipefail; xcodebuild',
        `-project ${shellQuoted(config.projectFile)}`,
        `-scheme ${shellQuoted(config.schemeName)}`,
        `-configuration ${shellQuoted(configuration)}`,
        `-destination ${shellQuoted(editorBuildDestination(config))}`,
        `-derivedDataPath ${shellQuoted(derivedData)}`,
        'CODE_SIGNING_ALLOWED=NO',
        'VSXCODE_EDITOR_BUILD=YES',
        '-IDEBuildingContinueBuildingAfterErrors=YES',
        ...(action === 'build-for-testing' ? ['-enableCodeCoverage NO'] : []),
        ...UNIFORM_SETTINGS,
        ...editorConfigurationSettings(configuration),
        ...(skipPackageUpdates ? ['-skipPackageUpdates'] : []),
        `${action} 2>&1`
    ].join(' ');
}

/** The sanitizers a scheme can turn on, off for every editor build (the `-enable…Sanitizer NO` switches leave them on). */
const UNIFORM_SETTINGS = ['ENABLE_ADDRESS_SANITIZER=NO', 'ENABLE_THREAD_SANITIZER=NO', 'ENABLE_UNDEFINED_BEHAVIOR_SANITIZER=NO'];

/**
 * What the editor's build adds for a configuration other than Debug, whose conditions it keeps so `#if DEBUG` reads as
 * that configuration compiles it: one architecture, unoptimized and file by file, as Xcode's index build does (quick,
 * and one driver line per target for the arguments reader), and testability for `@testable import`.
 */
export function editorConfigurationSettings(configuration: string): string[] {
    return configuration === DEFAULT_BUILD_CONFIGURATION ? [] : [
        'ONLY_ACTIVE_ARCH=YES', 'ENABLE_TESTABILITY=YES', 'SWIFT_OPTIMIZATION_LEVEL=-Onone', 'SWIFT_COMPILATION_MODE=singlefile'
    ];
}

/** Of those settings, the ones VSXcode's translation of the project file reads, for the build graph's command-line level. */
export function editorTranslatedSettings(configuration: string): Record<string, string> {
    return configuration === DEFAULT_BUILD_CONFIGURATION ? {} : { ENABLE_TESTABILITY: 'YES' };
}

/**
 * xcodebuild's own list of the targets a scheme lists for an action, as JSON on its standard output: in the editor's
 * folder, where the packages are resolved, and with its standard error sent away, since the runner hands on both
 * streams together and xcodebuild warns there. Nothing is built.
 */
export function editorListingCommandLine(projectFile: string, scheme: string, derivedData: string, action: EditorBuildAction, configuration: string = DEFAULT_BUILD_CONFIGURATION): string {
    return [
        'xcodebuild',
        `-project ${shellQuoted(projectFile)}`,
        `-scheme ${shellQuoted(scheme)}`,
        `-configuration ${shellQuoted(configuration)}`,
        `-derivedDataPath ${shellQuoted(derivedData)}`,
        '-showBuildSettings -json',
        `${action} 2>/dev/null`
    ].join(' ');
}

export function buildForTestingCommandLine(config: BuildTaskConfig, workspacePath: string, options?: BuildCommandOptions): string {
    return [
        ...xcodebuildArgs(config, workspacePath, TEST_CONFIGURATION, options?.derivedDataPath),
        ...(options?.resultBundlePath !== undefined ? [`-resultBundlePath ${shellQuoted(options.resultBundlePath)}`] : []),
        `build-for-testing -only-testing:${shellQuoted(config.targetName)} 2>&1`,
    ].join(' ');
}

// Resolve CFBundleIdentifier from the just-built Info.plist at runtime;
// pbxproj edits to PRODUCT_BUNDLE_IDENTIFIER take effect on the next build,
// so reading the cached config value would terminate/install/launch the
// previous bundle id and silently run stale code. `set -eo pipefail` (set
// by xcodebuildArgs for build tasks) aborts on plutil failure; for tasks
// that don't run xcodebuild first, callers prepend `set -eo pipefail;`.
const BUNDLE_ID_FROM_INFOPLIST = (app: string): string =>
    `BID=$(plutil -extract CFBundleIdentifier raw -o - ${app}/Info.plist)`;

const ASSERT_BID = `if [ -z "$BID" ]; then echo "ERROR: failed to read CFBundleIdentifier from Info.plist" >&2; exit 1; fi`;

export function buildInstallCommandLine(
    config: BuildTaskConfig,
    workspacePath: string,
    toolchain: XcodeToolchain = currentXcodeToolchain(),
    options?: BuildCommandOptions
): string {
    // macOS has no simulator/device install step — Build & Run (Cmd+R) launches
    // the .app directly under lldb-dap. Guard the Tasks-menu entry point.
    if (getDestinationType(config) === 'mac') {
        return `echo 'error: Build and Install is not used for macOS targets. Use Build & Run (Cmd+R) instead.' >&2; exit 1`;
    }
    const appPath = appBundleShellWord(config, workspacePath, options?.derivedDataPath);
    const resultBundleArg = options?.resultBundlePath !== undefined
        ? [`-resultBundlePath ${shellQuoted(options.resultBundlePath)}`]
        : [];

    if (getDestinationType(config) === 'device') {
        const devId = devicectlId(config);
        return [
            ...xcodebuildArgs(config, workspacePath, buildConfigurationOf(config), options?.derivedDataPath),
            ...resultBundleArg,
            'build 2>&1',
            `&& ${BUNDLE_ID_FROM_INFOPLIST(appPath)}`,
            `&& xcrun devicectl device install app --device ${shellQuoted(devId)} ${appPath}`,
            `&& xcrun devicectl device process launch --device ${shellQuoted(devId)} "$BID"`,
        ].join(' ');
    }

    const udid = config.simulatorUdid || config.simulatorDevice;
    return [
        ...xcodebuildArgs(config, workspacePath, buildConfigurationOf(config), options?.derivedDataPath),
        ...resultBundleArg,
        'build 2>&1',
        `&& ${BUNDLE_ID_FROM_INFOPLIST(appPath)}`,
        `&& { xcrun simctl boot ${shellQuoted(udid)} 2>/dev/null || true`,
        `; xcrun simctl terminate ${shellQuoted(udid)} "$BID" 2>/dev/null || true`,
        `; xcrun simctl install ${shellQuoted(udid)} ${appPath}`,
        `; ${revealSimulatorCommand(udid, toolchain)}; }`,
    ].join(' ');
}

// perl filter that prepends a locale-formatted timestamp ([2:26:21 PM]) to each line
const TIMESTAMP_LINES = `perl -pe 'BEGIN { $| = 1 } use POSIX qw(strftime); my $t = strftime("%l:%M:%S %p", localtime); $t =~ s/^\\s+//; $_ = "[" . $t . "] " . $_'`;

export function runAndDebugCommandLine(config: BuildTaskConfig, workspacePath: string): string {
    // macOS launches via lldb-dap directly, not this task.
    if (getDestinationType(config) === 'mac') {
        return `echo 'error: Run and Debug is not used for macOS targets. Use Build & Run (Cmd+R) instead.' >&2; exit 1`;
    }
    const appPath = appBundleShellWord(config, workspacePath);
    if (getDestinationType(config) === 'device') {
        const devId = devicectlId(config);
        return `set -eo pipefail; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun devicectl device process launch --device ${shellQuoted(devId)} --console "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    return `set -eo pipefail; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun simctl launch --console-pty --wait-for-debugger ${shellQuoted(udid)} "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
}

export function testCommandLine(
    config: BuildTaskConfig,
    workspacePath: string,
    toolchain: XcodeToolchain = currentXcodeToolchain(),
    options?: TestCommandOptions
): string {
    const args = [
        ...xcodebuildArgs(config, workspacePath, TEST_CONFIGURATION, options?.derivedDataPath),
        ...(options?.resultBundlePath !== undefined ? [`-resultBundlePath ${shellQuoted(options.resultBundlePath)}`] : []),
        ...(options?.resultStreamPath !== undefined ? [`-resultStreamPath ${shellQuoted(options.resultStreamPath)}`] : []),
        `test -only-testing:${shellQuoted(config.targetName)} 2>&1`,
    ];
    if (getDestinationType(config) === 'simulator') {
        const udid = config.simulatorUdid || config.simulatorDevice;
        args.unshift(`xcrun simctl boot ${shellQuoted(udid)} 2>/dev/null || true; ${revealSimulatorCommand(udid, toolchain)};`);
    }
    return args.join(' ');
}

/** What a Testing view run asks of xcodebuild: Run and Coverage `test`, Debug `build-for-testing` then `test-without-building`. */
export interface TestingViewRun {
    action: 'test' | 'build-for-testing' | 'test-without-building';
    /** xcodebuild's identifiers, as the tree gives them: a Swift Testing raw identifier keeps its backticks. */
    include: readonly string[];
    exclude: readonly string[];
    /** Coverage's bundle: removed first, in the same line, so the removal counts as part of the run. */
    coverageBundle?: string;
    /** The result stream's file, and the bundle a run names for it when Coverage names none. */
    resultStream?: { file: string; bundle?: string };
    /** Optional bundle for `build-for-testing` or non-stream test runs when neither `coverageBundle` nor `resultStream.bundle` is set. */
    resultBundlePath?: string;
    derivedDataPath?: string;
}

/**
 * The zsh line of a Testing view run, every value one single-quoted word: a raw identifier's backticks must reach
 * xcodebuild verbatim (measured: without them nothing runs). Debug boots the simulator itself, so only `test` does here.
 */
export function testingViewCommandLine(config: BuildTaskConfig, workspacePath: string, run: TestingViewRun, toolchain: XcodeToolchain = currentXcodeToolchain()): string {
    const standaloneBundle = run.coverageBundle === undefined && run.resultStream?.bundle === undefined
        ? run.resultBundlePath
        : undefined;
    const words = [
        'xcodebuild',
        '-project', shellQuoted(config.projectFile),
        '-scheme', shellQuoted(config.schemeName),
        '-configuration', shellQuoted(TEST_CONFIGURATION),
        ...xcodebuildDestinationArgs(config).map(shellQuoted),
        '-derivedDataPath', shellQuoted(run.derivedDataPath ?? derivedDataPathForScheme(workspacePath, config.schemeName)),
        // A test run installs the same host app, so it must resolve to the same bundle id a build does.
        ...devBundleIdOverrideArgs(config),
        ...(run.coverageBundle !== undefined ? ['-enableCodeCoverage', 'YES', '-resultBundlePath', shellQuoted(run.coverageBundle)] : []),
        ...(run.resultStream?.bundle !== undefined ? ['-resultBundlePath', shellQuoted(run.resultStream.bundle)] : []),
        ...(standaloneBundle !== undefined ? ['-resultBundlePath', shellQuoted(standaloneBundle)] : []),
        ...(run.resultStream !== undefined ? ['-resultStreamPath', shellQuoted(run.resultStream.file)] : []),
        run.action,
        ...run.include.map((id) => `-only-testing:${shellQuoted(id)}`),
        ...run.exclude.map((id) => `-skip-testing:${shellQuoted(id)}`),
        '2>&1',
    ];
    let line = words.join(' ');
    if (run.action === 'test' && getDestinationType(config) === 'simulator') {
        const udid = config.simulatorUdid || config.simulatorDevice;
        line = `xcrun simctl boot ${shellQuoted(udid)} 2>/dev/null || true; ${revealSimulatorCommand(udid, toolchain)}; ${line}`;
    }
    if (run.coverageBundle !== undefined) {
        line = `rm -rf ${shellQuoted(run.coverageBundle)}; ${line}`;
    }
    return line;
}

export function debugConsoleCommandLine(config: BuildTaskConfig, workspacePath: string): string {
    const appPath = appBundleShellWord(config, workspacePath);
    const devId = devicectlId(config);
    return `set -eo pipefail; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun devicectl device process launch --device ${shellQuoted(devId)} --console --start-stopped --terminate-existing "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
}
