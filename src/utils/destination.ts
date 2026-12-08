import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BuildTaskConfig, DestinationType } from '../types/interfaces';
import { workspaceKey } from './coreDataCodegen';

const DERIVED_DATA_SEGMENTS = ['Library', 'Developer', 'VSCode', 'DerivedData'];
const INDEX_SEGMENTS = ['Library', 'Developer', 'VSCode', 'Index'];
const LEGACY_DERIVED_DATA_DIRS = new Set(['Build', 'Logs', 'ModuleCache.noindex', 'SourcePackages', 'Index.noindex']);

/** Positive root-entry check so an unmarked 4.1.0 workspace dir (whose scheme folders sit one level deeper) is never classified as legacy. */
export async function isLegacyDerivedDataRoot(dirPath: string): Promise<boolean> {
    let entries;
    try {
        entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
        return false;
    }
    if (entries.some((entry) => entry.name === 'workspace.json')) {
        return false;
    }
    return entries.some((entry) =>
        (entry.isDirectory() && LEGACY_DERIVED_DATA_DIRS.has(entry.name))
        || (entry.isFile() && entry.name === 'info.plist')
    );
}

/** Absolute path to the root holding one DerivedData tree per workspace. */
export function derivedDataBasePath(): string {
    return path.join(os.homedir(), ...DERIVED_DATA_SEGMENTS);
}

/** Encodes scheme names into collision-free, traversal-safe single directory names under a workspace's DerivedData tree. */
export function schemeFolderName(schemeName: string): string {
    if (schemeName === '') { return '_'; }
    if (schemeName === '.') { return '%2E'; }
    if (schemeName === '..') { return '%2E%2E'; }
    return schemeName.replace(/%/g, '%25').replace(/\//g, '%2F');
}

/** Single-pass inverse of `schemeFolderName` for display labels. */
export function decodeSchemeFolderName(folderName: string): string {
    return folderName.replace(/%(25|2F|2E)/g, (_, hex: string) => {
        if (hex === '25') { return '%'; }
        if (hex === '2F') { return '/'; }
        return '.';
    });
}

/** Absolute path to one workspace's DerivedData root, keyed like the index and Core Data trees so parallel worktrees never collide. */
export function derivedDataWorkspacePath(workspacePath: string, baseOverride?: string): string {
    return path.join(baseOverride ?? derivedDataBasePath(), workspaceKey(workspacePath));
}

/** Absolute path to one scheme's DerivedData tree inside its workspace's isolated DerivedData root. */
export function derivedDataPathForScheme(workspacePath: string, schemeName: string, baseOverride?: string): string {
    return path.join(derivedDataWorkspacePath(workspacePath, baseOverride), schemeFolderName(schemeName));
}

/** Where SourceKit-LSP keeps a workspace's index and module cache when VSXcode runs it: outside the workspace, keyed like the Core Data tree. */
export function indexPathForWorkspace(workspacePath: string, baseOverride?: string): string {
    return path.join(baseOverride ?? path.join(os.homedir(), ...INDEX_SEGMENTS), workspaceKey(workspacePath));
}

/**
 * Where VSXcode builds for the editor: a DerivedData tree of the workspace's own inside its index folder, shared by
 * the workspace's schemes and destinations as Xcode shares its own. The user's builds never go there.
 */
export function editorDerivedDataPath(workspacePath: string, baseOverride?: string): string {
    return path.join(indexPathForWorkspace(workspacePath, baseOverride), 'DerivedData');
}

/** Xcode's products root in the editor's DerivedData tree. */
export function editorProductsRoot(workspacePath: string, baseOverride?: string): string {
    return path.join(editorDerivedDataPath(workspacePath, baseOverride), 'Build', 'Products');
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

/** The configuration a selection stored before the choice existed builds, and the one tests build. */
export const DEFAULT_BUILD_CONFIGURATION = 'Debug';

/** The configuration Build, Build & Run and the editor build for a selection: the stored one, else Debug. */
export function buildConfigurationOf(config: BuildTaskConfig): string {
    return config.buildConfiguration ?? DEFAULT_BUILD_CONFIGURATION;
}

/**
 * `wanted` when the project defines it, else Debug, else its first; undefined when it defines none. xcodebuild
 * silently builds the default configuration for an unknown name, and the app would be looked for in another folder.
 * Any name is offered: Xcode keeps it as text in the products folder's name, and every command passes it as text.
 */
export function configurationForProject(wanted: string | undefined, names: readonly string[]): string | undefined {
    const offered = names.filter((name) => name.length > 0);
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
 * The destination of an xcodebuild invocation as plain words, each one argument, for a command line that quotes every
 * word itself. Never `-sdk`: it overrides SDKROOT on every target, package macros included, and a macro built for the
 * simulator can't run on the Mac.
 */
export function xcodebuildDestinationArgs(config: BuildTaskConfig): string[] {
    const dest = getDestinationType(config);
    if (dest === 'mac') {
        return ['-destination', 'platform=macOS', '-allowProvisioningUpdates'];
    }
    const udid = config.simulatorUdid || config.simulatorDevice;
    return ['-destination', `id=${udid}`, ...(dest === 'device' ? ['-allowProvisioningUpdates'] : [])];
}

/** Where xcodebuild puts a test bundle by itself; a `/` in the scheme is `%2F` in the name so the bundle lies directly in `Logs/Test`. */
export function testResultBundlePath(workspacePath: string, schemeName: string, stamp: string): string {
    return path.join(derivedDataPathForScheme(workspacePath, schemeName), 'Logs', 'Test', `Test-${schemeFolderName(schemeName)}-${stamp}.xcresult`);
}

/**
 * Absolute path to the built `.app` bundle in the extension's DerivedData, in the selected configuration's folder.
 */
export function builtAppPath(config: BuildTaskConfig, workspacePath: string, derivedDataPath?: string): string {
    const productDir = productDirForDestination(getDestinationType(config), buildConfigurationOf(config));
    return path.join(
        derivedDataPath ?? derivedDataPathForScheme(workspacePath, config.schemeName),
        'Build', 'Products', productDir, `${config.productName}.app`
    );
}
