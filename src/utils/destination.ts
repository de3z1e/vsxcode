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

/** Xcode's products root in a scheme's DerivedData tree: one folder per configuration and platform under it. */
export function productsRootForScheme(schemeName: string): string {
    return path.join(derivedDataPathForScheme(schemeName), 'Build', 'Products');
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
 * The file that says an editor build for a scheme and a kind of destination has compiled something or succeeded:
 * beside the build folder, so it holds for the next window and goes with the folder. Files in a products folder say
 * less: the Mac's also receives what an iOS build makes for the host, and a stopped build leaves files too.
 */
export function editorBuildStampPath(workspacePath: string, schemeName: string, destination: DestinationType): string {
    return path.join(indexPathForWorkspace(workspacePath), 'Built', `${encodeURIComponent(schemeName)}.${productDirForDestination(destination)}`);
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
 * The product subdirectory under `Build/Products` for a destination. macOS
 * builds have no SDK suffix; iOS device/simulator builds do.
 */
export function productDirForDestination(dest: DestinationType): string {
    switch (dest) {
        case 'device':
            return 'Debug-iphoneos';
        case 'simulator':
            return 'Debug-iphonesimulator';
        case 'mac':
            return 'Debug';
    }
}

/**
 * The destination tokens for an xcodebuild invocation. Never `-sdk`: it overrides SDKROOT on every target, package
 * macros included, and a macro built for the simulator can't run on the Mac. Without `provisioning` the flag that
 * lets xcodebuild talk to the developer site is left out, for a build the user did not start.
 */
export function xcodebuildDestinationFlags(config: BuildTaskConfig, provisioning: boolean = true): string[] {
    const dest = getDestinationType(config);
    const provisioningFlag = provisioning ? ['-allowProvisioningUpdates'] : [];
    if (dest === 'mac') {
        return [`-destination 'platform=macOS'`, ...provisioningFlag];
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    const flags = [`-destination "id=${udid}"`];
    if (dest === 'device') {
        flags.push(...provisioningFlag);
    }
    return flags;
}

/**
 * Absolute path to the built `.app` bundle in the extension's DerivedData.
 */
export function builtAppPath(config: BuildTaskConfig): string {
    const productDir = productDirForDestination(getDestinationType(config));
    return path.join(
        derivedDataPathForScheme(config.schemeName),
        'Build', 'Products', productDir, `${config.productName}.app`
    );
}
