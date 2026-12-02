import * as os from 'os';
import * as path from 'path';
import type { BuildTaskConfig, DestinationType } from '../types/interfaces';
import { workspaceKey } from './coreDataCodegen';

const DERIVED_DATA_SEGMENTS = ['Library', 'Developer', 'VSCode', 'DerivedData'];
const INDEX_SEGMENTS = ['Library', 'Developer', 'VSCode', 'Index'];

/** Absolute path to the root holding one DerivedData tree per scheme. */
export function derivedDataBasePath(): string {
    return path.join(os.homedir(), ...DERIVED_DATA_SEGMENTS);
}

/** Absolute path to one scheme's DerivedData tree. */
export function derivedDataPathForScheme(schemeName: string): string {
    return path.join(derivedDataBasePath(), schemeName);
}

/** Where SourceKit-LSP keeps a workspace's index and module cache when VSXcode runs it: outside the workspace, keyed like the Core Data tree. */
export function indexPathForWorkspace(workspacePath: string): string {
    return path.join(os.homedir(), ...INDEX_SEGMENTS, workspaceKey(workspacePath));
}

/**
 * Where VSXcode builds for the editor: a DerivedData tree of the workspace's own inside its index folder, shared by
 * the workspace's schemes and destinations as Xcode shares its own. The user's builds never go there.
 */
export function editorDerivedDataPath(workspacePath: string): string {
    return path.join(indexPathForWorkspace(workspacePath), 'DerivedData');
}

/** Xcode's products root in the editor's DerivedData tree. */
export function editorProductsRoot(workspacePath: string): string {
    return path.join(editorDerivedDataPath(workspacePath), 'Build', 'Products');
}

/**
 * The file that says an editor build for a scheme, a kind of destination and a configuration has compiled something
 * or succeeded: beside the build folder, so it holds for the next window and goes with the folder. Files in a products
 * folder say less: the Mac's also receives what an iOS build makes for the host, and a stopped build leaves files too.
 * Both parts of the name are encoded, so a `/` in a scheme's or a configuration's name stays in the file's name.
 */
export function editorBuildStampPath(workspacePath: string, schemeName: string, destination: DestinationType, configuration: string = DEFAULT_BUILD_CONFIGURATION): string {
    return path.join(indexPathForWorkspace(workspacePath), 'Built',
        `${encodeURIComponent(schemeName)}.${encodeURIComponent(productDirForDestination(destination, configuration))}`);
}

/** Where a Mac build records the apps it registered with the system, one path a line. */
export function registeredAppsRecordPath(derivedData: string): string {
    return path.join(derivedData, 'Build', 'Intermediates.noindex', 'XCBuildData', 'registered-launchservices.txt');
}

/**
 * What an editor build names as its destination: the selected simulator, any iOS device (no phone has to be there,
 * and nothing is signed), or the Mac.
 */
export function editorBuildDestination(config: BuildTaskConfig): string {
    switch (getDestinationType(config)) {
        case 'device':
            return 'generic/platform=iOS';
        case 'mac':
            return 'platform=macOS';
        case 'simulator':
            return `id=${config.simulatorUdid || config.simulatorDevice}`;
    }
}

/** `$HOME/...` form of a scheme's DerivedData tree for shell command lines. */
export function derivedDataShellPathForScheme(schemeName: string): string {
    return `$HOME/${DERIVED_DATA_SEGMENTS.join('/')}/${schemeName}`;
}

/** The configuration a selection stored before the choice existed builds, and the one tests build. */
export const DEFAULT_BUILD_CONFIGURATION = 'Debug';

/** The configuration Build, Build & Run and the editor build for a selection: the stored one, else Debug. */
export function buildConfigurationOf(config: BuildTaskConfig): string {
    return config.buildConfiguration ?? DEFAULT_BUILD_CONFIGURATION;
}

/** The name reaches double-quoted shell text through the app's path, where these characters would act; spaces are safe. */
export function isOfferableConfigurationName(name: string): boolean {
    return name.length > 0 && !/["$`\\]/.test(name);
}

/**
 * `wanted` when the project defines it, else Debug, else its first; undefined when none can be picked. xcodebuild
 * silently builds the default configuration for an unknown name, and the app would be looked for in another folder.
 */
export function configurationForProject(wanted: string | undefined, names: readonly string[]): string | undefined {
    const offered = names.filter(isOfferableConfigurationName);
    if (wanted !== undefined && offered.includes(wanted)) {
        return wanted;
    }
    return offered.includes(DEFAULT_BUILD_CONFIGURATION) ? DEFAULT_BUILD_CONFIGURATION : offered[0];
}

/**
 * Resolve the destination type for a config. Prefers the explicit
 * `destinationType`; falls back to the legacy `isPhysicalDevice` boolean so
 * configs persisted before macOS support keep working with no migration.
 */
export function getDestinationType(config: BuildTaskConfig): DestinationType {
    if (config.destinationType) {
        return config.destinationType;
    }
    return config.isPhysicalDevice ? 'device' : 'simulator';
}

/**
 * The product subdirectory under `Build/Products`, as Xcode names it: `<configuration><platform suffix>`, no suffix
 * for macOS.
 */
export function productDirForDestination(dest: DestinationType, configuration: string = DEFAULT_BUILD_CONFIGURATION): string {
    switch (dest) {
        case 'device':
            return `${configuration}-iphoneos`;
        case 'simulator':
            return `${configuration}-iphonesimulator`;
        case 'mac':
            return configuration;
    }
}

/**
 * The destination tokens for an xcodebuild invocation. Never `-sdk`: it overrides SDKROOT on every target, package
 * macros included, and a macro built for the simulator can't run on the Mac.
 */
export function xcodebuildDestinationFlags(config: BuildTaskConfig): string[] {
    const dest = getDestinationType(config);
    if (dest === 'mac') {
        return [`-destination 'platform=macOS'`, '-allowProvisioningUpdates'];
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    const flags = [`-destination "id=${udid}"`];
    if (dest === 'device') {
        flags.push('-allowProvisioningUpdates');
    }
    return flags;
}

/** The same destination as plain words, each one argument, for a command line that quotes every word itself. */
export function xcodebuildDestinationArgs(config: BuildTaskConfig): string[] {
    const dest = getDestinationType(config);
    if (dest === 'mac') {
        return ['-destination', 'platform=macOS', '-allowProvisioningUpdates'];
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    return ['-destination', `id=${udid}`, ...(dest === 'device' ? ['-allowProvisioningUpdates'] : [])];
}

/** Where xcodebuild puts a test bundle by itself; a `/` in the scheme is `%2F` in the name so the bundle lies directly in `Logs/Test`. */
export function testResultBundlePath(schemeName: string, stamp: string): string {
    return path.join(derivedDataPathForScheme(schemeName), 'Logs', 'Test', `Test-${schemeName.replace(/\//g, '%2F')}-${stamp}.xcresult`);
}

/**
 * Absolute path to the built `.app` bundle in the extension's DerivedData, in the selected configuration's folder.
 */
export function builtAppPath(config: BuildTaskConfig): string {
    const productDir = productDirForDestination(getDestinationType(config), buildConfigurationOf(config));
    return path.join(
        derivedDataPathForScheme(config.schemeName),
        'Build', 'Products', productDir, `${config.productName}.app`
    );
}
