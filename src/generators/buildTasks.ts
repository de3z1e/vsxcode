import * as path from 'path';

import type { BuildTaskConfig } from '../types/interfaces';
import { devBundleIdOverrideArgs } from '../utils/bundleId';
import { builtAppPath, derivedDataShellPathForScheme, editorBuildDestination, getDestinationType, productDirForDestination, xcodebuildDestinationFlags } from '../utils/destination';
import { currentXcodeToolchain, revealSimulatorCommand } from '../utils/xcodeToolchain';
import type { XcodeToolchain } from '../utils/xcodeToolchain';

function xcodebuildArgs(config: BuildTaskConfig, provisioning: boolean = true): string[] {
    const derivedData = derivedDataShellPathForScheme(config.schemeName);
    return [
        'set -eo pipefail; xcodebuild',
        `-project "${config.projectFile}"`,
        `-scheme "${config.schemeName}"`,
        '-configuration Debug',
        ...xcodebuildDestinationFlags(config, provisioning),
        `-derivedDataPath "${derivedData}"`,
        ...devBundleIdOverrideArgs(config),
    ];
}

// For physical devices, devicectl uses CoreDevice identifier (not hardware UDID)
function devicectlId(config: BuildTaskConfig): string {
    return config.deviceIdentifier || config.simulatorUdid || config.simulatorDevice;
}

// Shell-string path ($HOME-relative) to the built .app for the active destination.
function appBundleShellPath(config: BuildTaskConfig): string {
    const derivedData = derivedDataShellPathForScheme(config.schemeName);
    const productDir = productDirForDestination(getDestinationType(config));
    return `${derivedData}/Build/Products/${productDir}/${config.productName}.app`;
}

export function buildCommandLine(config: BuildTaskConfig): string {
    return buildLine(config, true);
}

/** One argument of a zsh command line, whatever it holds: a workspace's name can carry spaces, quotes, `$` and glob characters. */
function shellQuoted(text: string): string {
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
 * where they could not be fetched.
 */
export function editorBuildCommandLine(config: BuildTaskConfig, derivedData: string, action: EditorBuildAction, skipPackageUpdates: boolean = false): string {
    return [
        'set -eo pipefail; xcodebuild',
        `-project ${shellQuoted(config.projectFile)}`,
        `-scheme ${shellQuoted(config.schemeName)}`,
        '-configuration Debug',
        `-destination ${shellQuoted(editorBuildDestination(config))}`,
        `-derivedDataPath ${shellQuoted(derivedData)}`,
        'CODE_SIGNING_ALLOWED=NO',
        'VSXCODE_EDITOR_BUILD=YES',
        '-IDEBuildingContinueBuildingAfterErrors=YES',
        ...(skipPackageUpdates ? ['-skipPackageUpdates'] : []),
        `${action} 2>&1`
    ].join(' ');
}

function buildLine(config: BuildTaskConfig, provisioning: boolean): string {
    const parts = [
        ...xcodebuildArgs(config, provisioning),
        'build 2>&1',
    ];
    // IconServices keys its icon cache on the .app wrapper's mod date, which incremental
    // xcodebuild never bumps — Dock/Finder otherwise serve a stale icon after asset edits.
    if (getDestinationType(config) === 'mac') {
        parts.push(`&& touch -c "${appBundleShellPath(config)}"`);
    }
    return parts.join(' ');
}

export function buildForTestingCommandLine(config: BuildTaskConfig): string {
    return [
        ...xcodebuildArgs(config),
        `build-for-testing -only-testing:"${config.targetName}" 2>&1`,
    ].join(' ');
}

/**
 * The build VSXcode runs in the background so the editor finds other targets' modules: the Build button's own command
 * line, so the user's next Build finds the work done and redoes nothing. For My Mac and a physical device it goes
 * without -allowProvisioningUpdates, which a build nobody asked for must not pass: it signs with what is installed,
 * and measured, that leaves nothing for the user's Build with the flag. A test target has no background build
 * there: only the Build action is measured for those destinations.
 */
export function backgroundBuildCommandLine(config: BuildTaskConfig, testTarget: boolean): { commandLine: string; action: 'build' | 'build-for-testing' } | undefined {
    if (getDestinationType(config) !== 'simulator') {
        return testTarget ? undefined : { commandLine: buildLine(config, false), action: 'build' };
    }
    return testTarget
        ? { commandLine: buildForTestingCommandLine(config), action: 'build-for-testing' }
        : { commandLine: buildCommandLine(config), action: 'build' };
}

/** Where the selection's built app carries its signature once a build has signed it; nothing for a simulator. */
export function builtAppSignaturePath(config: BuildTaskConfig): string | undefined {
    const destination = getDestinationType(config);
    if (destination === 'mac') {
        return path.join(builtAppPath(config), 'Contents', '_CodeSignature', 'CodeResources');
    }
    return destination === 'device' ? path.join(builtAppPath(config), '_CodeSignature', 'CodeResources') : undefined;
}

export interface BackgroundBuildAnswer {
    allowed: boolean;
    /** Why not, in words for the log; they never read "background build", which the log keeps for builds that ran. */
    why?: string;
}

export interface BackgroundBuildQuestions {
    exists(file: string): boolean;
    /** Whether a device's development services are usable, asked by the id devicectl takes. */
    servicesUsable(deviceId: string): Promise<boolean>;
}

/**
 * Whether a build may run in the background for the selection now. For My Mac and a device, only once one of the
 * user's own builds has signed the app in the build folder (provisioning is then in place, and the user has been
 * through signing), which is looked at first and asks no device; and for a device only while its development
 * services are usable, since naming a phone without them waits a minute and fails.
 */
export async function backgroundBuildAllowed(config: BuildTaskConfig, questions: BackgroundBuildQuestions): Promise<BackgroundBuildAnswer> {
    const signature = builtAppSignaturePath(config);
    if (signature === undefined) {
        return { allowed: true };
    }
    const device = getDestinationType(config) === 'device';
    const where = device ? 'the selected device' : 'My Mac';
    if (!questions.exists(signature)) {
        return { allowed: false, why: `nothing is built in the background for ${where} yet: no build of yours has signed ${config.productName}.app in the build folder` };
    }
    if (device && !(await questions.servicesUsable(devicectlId(config)))) {
        return { allowed: false, why: `nothing is built in the background for ${where} now: its development services are not available (it is away, or was not unlocked since it came into reach)` };
    }
    return { allowed: true };
}

// Resolve CFBundleIdentifier from the just-built Info.plist at runtime;
// pbxproj edits to PRODUCT_BUNDLE_IDENTIFIER take effect on the next build,
// so reading the cached config value would terminate/install/launch the
// previous bundle id and silently run stale code. `set -eo pipefail` (set
// by xcodebuildArgs for build tasks) aborts on plutil failure; for tasks
// that don't run xcodebuild first, callers prepend `set -e;`.
const BUNDLE_ID_FROM_INFOPLIST = (appPath: string): string =>
    `BID=$(plutil -extract CFBundleIdentifier raw -o - "${appPath}/Info.plist")`;

const ASSERT_BID = `if [ -z "$BID" ]; then echo "ERROR: failed to read CFBundleIdentifier from Info.plist" >&2; exit 1; fi`;

export function buildInstallCommandLine(config: BuildTaskConfig, toolchain: XcodeToolchain = currentXcodeToolchain()): string {
    // macOS has no simulator/device install step — Build & Run (Cmd+R) launches
    // the .app directly under lldb-dap. Guard the Tasks-menu entry point.
    if (getDestinationType(config) === 'mac') {
        return `echo 'error: Build and Install is not used for macOS targets. Use Build & Run (Cmd+R) instead.' >&2; exit 1`;
    }
    const appPath = appBundleShellPath(config);

    if (getDestinationType(config) === 'device') {
        const devId = devicectlId(config);
        return [
            ...xcodebuildArgs(config),
            'build 2>&1',
            `&& ${BUNDLE_ID_FROM_INFOPLIST(appPath)}`,
            `&& xcrun devicectl device install app --device "${devId}" "${appPath}"`,
            `&& xcrun devicectl device process launch --device "${devId}" "$BID"`,
        ].join(' ');
    }

    const udid = config.simulatorUdid || config.simulatorDevice;
    return [
        ...xcodebuildArgs(config),
        'build 2>&1',
        `&& ${BUNDLE_ID_FROM_INFOPLIST(appPath)}`,
        `&& { xcrun simctl boot "${udid}" 2>/dev/null || true`,
        `; xcrun simctl terminate "${udid}" "$BID" 2>/dev/null || true`,
        `; xcrun simctl install "${udid}" "${appPath}"`,
        `; ${revealSimulatorCommand(udid, toolchain)}; }`,
    ].join(' ');
}

// perl filter that prepends a locale-formatted timestamp ([2:26:21 PM]) to each line
const TIMESTAMP_LINES = `perl -pe 'BEGIN { $| = 1 } use POSIX qw(strftime); my $t = strftime("%l:%M:%S %p", localtime); $t =~ s/^\\s+//; $_ = "[" . $t . "] " . $_'`;

export function runAndDebugCommandLine(config: BuildTaskConfig): string {
    // macOS launches via lldb-dap directly, not this task.
    if (getDestinationType(config) === 'mac') {
        return `echo 'error: Run and Debug is not used for macOS targets. Use Build & Run (Cmd+R) instead.' >&2; exit 1`;
    }
    const appPath = appBundleShellPath(config);
    if (getDestinationType(config) === 'device') {
        const devId = devicectlId(config);
        return `set -e; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun devicectl device process launch --device "${devId}" --console "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    return `set -e; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun simctl launch --console-pty --wait-for-debugger "${udid}" "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
}

export function testCommandLine(config: BuildTaskConfig, toolchain: XcodeToolchain = currentXcodeToolchain()): string {
    const args = [...xcodebuildArgs(config), `test -only-testing:"${config.targetName}" 2>&1`];
    if (getDestinationType(config) === 'simulator') {
        const udid = config.simulatorUdid || config.simulatorDevice;
        args.unshift(`xcrun simctl boot "${udid}" 2>/dev/null || true; ${revealSimulatorCommand(udid, toolchain)};`);
    }
    return args.join(' ');
}

export function debugConsoleCommandLine(config: BuildTaskConfig): string {
    const appPath = appBundleShellPath(config);
    const devId = devicectlId(config);
    return `set -e; ${BUNDLE_ID_FROM_INFOPLIST(appPath)}; ${ASSERT_BID}; xcrun devicectl device process launch --device "${devId}" --console --start-stopped --terminate-existing "$BID" 2>&1 | ${TIMESTAMP_LINES}`;
}
