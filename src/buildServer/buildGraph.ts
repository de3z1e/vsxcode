// No vscode import: scripts/build-graph-check.js loads this in plain Node.
import * as fs from 'fs';
import * as path from 'path';

import type { BuildSettings, DestinationType, PlatformName } from '../types/interfaces';
import { getBuildSettingsForTarget, getProjectBuildSettings, mergeWithInherited, platformsSupported } from '../parsers/buildSettings';
import { readProject, resolvedPath, stringList, stringValue } from '../parsers/projectIndex';
import type { ProjectIndex, ProjectObject, ProjectReadError } from '../parsers/projectIndex';
import { isTestTarget } from '../parsers/targets';
import { swiftFlagModel } from '../generators/swiftSettings';
import { c99ExtIdentifier } from '../utils/c99Identifier';
import { productNameGuess } from '../utils/productName';
import { INHERITED, SettingScope, own, splitWords } from '../parsers/settingScope';

const DEFAULT_MODULE_NAME = '$(PRODUCT_NAME:c99extidentifier)';

/**
 * What a build server answers for an Xcode project, computed from the project file alone: each native target's module
 * name, Swift sources, dependencies and Swift compiler arguments for a destination. Every rule here is Xcode's own,
 * measured on Xcode 27.2 and held to it by `npm run test:build-graph`. What only Xcode knows is left out: Objective-C
 * and C arguments, bridging headers, `.xcconfig` contents, package targets, per-file platform filters.
 */
export interface BuildGraphInput {
    /** The project file's text, in either format. */
    contents: string;
    /** The folder holding the `.xcodeproj` bundle. */
    projectDir: string;
    /** The project's name, the bundle's without `.xcodeproj`: `$(PROJECT_NAME)`. A JS caller without one leaves it unknown. */
    projectName: string;
    /** The configuration whose settings apply: the selected one for the editor; a package-mode generation passes its own. */
    configurationName: string;
    /** Settings the build is given on xcodebuild's command line, above every level of the project file, for every target. */
    commandLineSettings?: Readonly<Record<string, string>>;
    destination: DestinationType;
    /** The selected Xcode's developer folder (`xcode-select -p`); SDK and toolchain paths derive from it. */
    developerDir: string;
    /** Xcode's products root, `<DerivedData>/Build/Products`; each target searches its own platform's folder under it. */
    productsRoot: string;
    moduleCachePath: string;
    /** The toolchain's Swift version; only the setting table's language-mode gate falls back to it. */
    toolchainSwiftVersion: string;
    /** The Mac's architecture as a triple spells it (`arm64`, `x86_64`), for targets compiled for macOS. */
    hostArchitecture: string;
    /** Sources VSXcode generates for a target, by target name: Core Data classes. */
    generatedSources?: ReadonlyMap<string, readonly string[]>;
    logger?: (message: string) => void;
}

export interface BuildGraphTarget {
    name: string;
    moduleName: string;
    productType: string;
    isTest: boolean;
    /** Absolute paths of the Swift files the compiler gets, sorted, so the list doesn't follow the project file's object ids. */
    sources: string[];
    /**
     * Names of the project's targets this one depends on: the ones it names, then the ones whose product it uses in a
     * Frameworks or copy-files phase, which Xcode builds before it without being told.
     */
    dependencies: string[];
    /** Product names of the Swift packages this one depends on. */
    packageProducts: string[];
    compilerArguments: string[];
    /** Absolute paths of the Core Data model bundles (`.xcdatamodeld`) Xcode compiles for the target, sorted. */
    dataModels: string[];
    /** What momc is told about the target besides its module name: the platform, its deployment version, the language version the project names. */
    platform: PlatformName;
    deploymentTarget: string;
    swiftLanguageVersion?: string;
    /** Absolute paths of the synchronized folders whose files the target gets: those it owns and those that list files for it. Sorted. */
    synchronizedFolders: string[];
}

// ── Platforms ────────────────────────────────────────────

interface Platform {
    /** The platform folder and SDK name under the developer folder. */
    sdkName: 'iPhoneSimulator' | 'iPhoneOS' | 'MacOSX';
    /** The platform by the name a deployment target is declared under. */
    family: PlatformName;
    deploymentSetting: 'IPHONEOS_DEPLOYMENT_TARGET' | 'MACOSX_DEPLOYMENT_TARGET';
    /** What Xcode appends to the configuration name for the products folder. */
    productsSuffix: string;
    /** The triple for a deployment version; the version is absent when not even the SDK names one. */
    triple(version: string, hostArchitecture: string): string;
}

const PLATFORMS: Record<DestinationType, Platform> = {
    simulator: {
        sdkName: 'iPhoneSimulator', family: 'iOS', deploymentSetting: 'IPHONEOS_DEPLOYMENT_TARGET', productsSuffix: '-iphonesimulator',
        triple: (version) => `arm64-apple-ios${version}-simulator`
    },
    device: {
        sdkName: 'iPhoneOS', family: 'iOS', deploymentSetting: 'IPHONEOS_DEPLOYMENT_TARGET', productsSuffix: '-iphoneos',
        triple: (version) => `arm64-apple-ios${version}`
    },
    mac: {
        sdkName: 'MacOSX', family: 'macOS', deploymentSetting: 'MACOSX_DEPLOYMENT_TARGET', productsSuffix: '',
        triple: (version, hostArchitecture) => `${hostArchitecture}-apple-macos${version}`
    }
};

/**
 * The platform Xcode compiles a target for: the destination's when the target supports it, else the target's own, a
 * Mac-only target for macOS under an iOS destination and an iOS-only one for a device under My Mac. A target for a
 * platform VSXcode doesn't know (watchOS, tvOS, visionOS) takes the destination's, as the generated package has it.
 */
function platformFor(destination: DestinationType, supported: { ios: boolean; mac: boolean }): DestinationType {
    const supportsDestination = destination === 'mac' ? supported.mac : supported.ios;
    if (supportsDestination || (!supported.ios && !supported.mac)) {
        return destination;
    }
    return destination === 'mac' ? 'device' : 'mac';
}

interface SDKSettings {
    /** The deployment version Xcode uses when the project names none. */
    defaultDeploymentTarget: string | undefined;
    /** The SDK's TEST_LIBRARY_SEARCH_PATHS and TEST_FRAMEWORK_SEARCH_PATHS, which Xcode gives a test target. */
    testLibraryPaths: string[];
    testFrameworkPaths: string[];
}

const sdkSettingsByFile = new Map<string, { mtimeMs: number; settings: SDKSettings }>();

/** What the SDK's `SDKSettings.json` says, re-read when the file changes (an Xcode update in place). */
function sdkSettings(sdkPath: string, platformDir: string): SDKSettings {
    const file = path.join(sdkPath, 'SDKSettings.json');
    let mtimeMs = -1;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* read below fails the same way */ }
    const cached = sdkSettingsByFile.get(file);
    if (cached && cached.mtimeMs === mtimeMs) {
        return cached.settings;
    }

    const settings: SDKSettings = { defaultDeploymentTarget: undefined, testLibraryPaths: [], testFrameworkPaths: [] };
    try {
        const json = JSON.parse(fs.readFileSync(file, 'utf8')) as { DefaultDeploymentTarget?: unknown; DefaultProperties?: Record<string, unknown> };
        settings.defaultDeploymentTarget = typeof json.DefaultDeploymentTarget === 'string' ? json.DefaultDeploymentTarget : undefined;
        const searchPaths = (key: string): string[] => {
            const value = json.DefaultProperties?.[key];
            return (typeof value === 'string' ? value.split(/\s+/) : [])
                .filter((entry) => entry.length > 0 && entry !== INHERITED)
                .map((entry) => entry.replace('$(PLATFORM_DIR)', platformDir).replace('$(SDKROOT)', sdkPath))
                .filter((entry) => !entry.includes('$('));
        };
        settings.testLibraryPaths = searchPaths('TEST_LIBRARY_SEARCH_PATHS');
        settings.testFrameworkPaths = searchPaths('TEST_FRAMEWORK_SEARCH_PATHS');
    } catch {
        // No readable SDK: the triple goes without a version and a test target without its search paths.
    }
    sdkSettingsByFile.set(file, { mtimeMs, settings });
    return settings;
}

// ── Sources ──────────────────────────────────────────────

/**
 * The extensions, lower-cased, of the folders Xcode shows as one item inside a synchronized folder, so nothing under
 * them is a source: the folder-like types of the build system's file-type specs (41 types on Xcode 27.2; a type that
 * is or is based on `wrapper` or `folder`), and three measured ones no spec lists. Matched without regard to case.
 * `npm run test:build-graph` reads the specs of the selected Xcode and fails when this list falls behind them.
 */
export const OPAQUE_FOLDER_EXTENSIONS: ReadonlySet<string> = new Set([
    'aimodel', 'app', 'appex', 'artifactbundle', 'atlas', 'bundle', 'dext', 'docc', 'dsym', 'framework', 'htmld', 'icon',
    'iconset', 'imagecatalog', 'instrdst', 'kext', 'mdimporter', 'mlpackage', 'mpkg', 'nib', 'nib~', 'pkg', 'playground',
    'pluginkit', 'rkassets', 'rtfd', 'scnassets', 'scncache', 'storyboardc', 'systemextension', 'xcassets', 'xcclassmodel',
    'xcdatamodel', 'xcdatamodeld', 'xcframework', 'xcmappingmodel', 'xcode', 'xcodeproj', 'xcplaygroundpage', 'xcstickers',
    'xctarget', 'xcworkspace', 'xpc',
    'xctest', 'lproj', 'swiftpm'
]);

/** Folders Xcode leaves out of a synchronized folder by name; other hidden folders are entered. */
const SKIPPED_FOLDER_NAMES: ReadonlySet<string> = new Set(['.git', '.svn', '.hg', 'CVS']);

/** Whether Xcode treats a folder inside a synchronized folder as one item or skips it. A name without a stem (`.swiftpm`) has no extension. */
function isOneItem(name: string): boolean {
    const dot = name.lastIndexOf('.');
    return SKIPPED_FOLDER_NAMES.has(name) || (dot > 0 && OPAQUE_FOLDER_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()));
}

function isFile(file: string): boolean {
    try {
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

/** Whether the path is a folder, through links; a link that loops or can't be read is none. */
function isFolder(folder: string): boolean {
    try {
        return fs.statSync(folder).isDirectory();
    } catch {
        return false;
    }
}

/** What a synchronized folder holds for the compiler, relative to it: its `.swift` files and its Core Data model bundles. */
interface FolderListing {
    swift: string[];
    models: string[];
}

/**
 * The `.swift` files under a synchronized folder as Xcode lists them: hidden files and folders included, a linked file
 * too; nothing under a folder that is one item to Xcode or under a linked folder. A model bundle is such an item, and
 * is listed as one.
 */
function listFolder(folder: string, relative = '', found: FolderListing = { swift: [], models: [] }): FolderListing {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(path.join(folder, relative), { withFileTypes: true });
    } catch {
        return found;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            if (!isOneItem(entry.name)) {
                listFolder(folder, place, found);
            } else if (isDataModel(entry.name)) {
                found.models.push(place);
            }
        } else if (entry.name.endsWith('.swift') && (entry.isFile() || (entry.isSymbolicLink() && isFile(path.join(folder, place))))) {
            found.swift.push(place);
        }
    }
    return found;
}

/** A versioned Core Data model, which momc compiles and generates classes from. */
function isDataModel(name: string): boolean {
    return name.toLowerCase().endsWith('.xcdatamodeld');
}

/** The names a synchronized folder's exception sets list for a target: exclusions when the target owns the folder, inclusions when it doesn't. */
function exceptionNames(index: ProjectIndex, folder: ProjectObject, targetId: string): string[] {
    const names: string[] = [];
    for (const setId of stringList(folder.exceptions)) {
        const set = index.object(setId);
        if (set?.isa === 'PBXFileSystemSynchronizedBuildFileExceptionSet' && set.target === targetId) {
            names.push(...stringList(set.membershipExceptions));
        }
    }
    return names;
}

/** What Xcode compiles for a target, and the synchronized folders it comes from. */
interface TargetFiles {
    sources: string[];
    dataModels: string[];
    synchronizedFolders: string[];
}

/**
 * A target's Swift sources and model bundles as Xcode compiles them: those of its Sources phases, every one in the
 * synchronized folders it owns minus its exceptions, and those other targets' folders list for it. An exception names
 * a file or a bundle, which is one item: the name of a plain folder in a set changes nothing.
 */
function filesOf(
    index: ProjectIndex,
    projectDir: string,
    targetId: string,
    target: ProjectObject,
    listing: (folder: string) => FolderListing
): TargetFiles {
    const sources = new Set<string>();
    const dataModels = new Set<string>();
    const synchronizedFolders = new Set<string>();

    for (const phaseId of stringList(target.buildPhases)) {
        const phase = index.object(phaseId);
        if (phase?.isa !== 'PBXSourcesBuildPhase') {
            continue;
        }
        for (const buildFileId of stringList(phase.files)) {
            const referenceId = stringValue(index.object(buildFileId)?.fileRef);
            const reference = referenceId === undefined ? undefined : index.object(referenceId);
            if (referenceId === undefined || (reference?.isa !== 'PBXFileReference' && reference?.isa !== 'XCVersionGroup')) {
                continue;
            }
            const file = resolvedPath(index, referenceId, projectDir);
            if (reference.isa === 'XCVersionGroup') {
                if (file !== undefined && isDataModel(file)) {
                    dataModels.add(file);
                }
                continue;
            }
            // The type the project records decides, as it does for Xcode's build rules; the name only when none is recorded.
            const type = stringValue(reference.explicitFileType) ?? stringValue(reference.lastKnownFileType);
            if (file !== undefined && (type !== undefined ? type === 'sourcecode.swift' : file.endsWith('.swift'))) {
                sources.add(file);
            }
        }
    }

    const owned = new Set(stringList(target.fileSystemSynchronizedGroups));
    for (const { id, object } of index.objectsOfIsa('PBXFileSystemSynchronizedRootGroup')) {
        const folder = resolvedPath(index, id, projectDir);
        if (folder === undefined) {
            continue;
        }
        const names = exceptionNames(index, object, targetId);
        if (owned.has(id)) {
            synchronizedFolders.add(folder);
            // Xcode writes the names decomposed and the file system returns them as stored, so both sides are compared in one form.
            const excluded = new Set(names.map((name) => name.normalize('NFC')));
            const held = listing(folder);
            for (const relative of held.swift) {
                if (!excluded.has(relative.normalize('NFC'))) {
                    sources.add(path.join(folder, relative));
                }
            }
            for (const relative of held.models) {
                if (!excluded.has(relative.normalize('NFC'))) {
                    dataModels.add(path.join(folder, relative));
                }
            }
        } else if (names.length > 0) {
            synchronizedFolders.add(folder);
            for (const name of names) {
                const file = path.join(folder, name);
                if (name.endsWith('.swift') && isFile(file)) {
                    sources.add(file);
                } else if (isDataModel(name) && isFolder(file)) {
                    dataModels.add(file);
                }
            }
        }
    }

    return { sources: [...sources], dataModels: [...dataModels].sort(), synchronizedFolders: [...synchronizedFolders].sort() };
}

// ── Header search paths ──────────────────────────────────

function escapeForRegExp(text: string): string {
    return text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

/** Xcode's default EXCLUDED_RECURSIVE_SEARCH_PATH_SUBDIRECTORIES (CoreBuildSystem.xcspec, Xcode 27.2), each pattern with `*` as its one wildcard. */
const EXCLUDED_RECURSIVE_SUBDIRECTORIES = '*.nib *.lproj *.framework *.gch *.xcode* *.xcassets *.icon (*) .DS_Store CVS .svn .git .hg *.pbproj *.pbxproj'
    .split(' ')
    .map((pattern) => new RegExp('^' + pattern.split('*').map(escapeForRegExp).join('.*') + '$'));

/** How many folders Xcode takes from one recursive search path, the path's own folder included. */
const RECURSIVE_SEARCH_PATH_LIMIT = 1024;

/** A folder and those under it as Xcode expands `<folder>/**`: level by level in name order, links followed, exclusions left out. */
function foldersUnder(folder: string): string[] {
    const found: string[] = [];
    const visited = new Set<string>();
    let level = [folder];
    while (level.length > 0) {
        const next: string[] = [];
        for (const current of level) {
            if (found.length >= RECURSIVE_SEARCH_PATH_LIMIT) {
                return found;
            }
            let real: string;
            try {
                real = fs.realpathSync(current);
            } catch {
                // Xcode lists the path's own folder even where it is missing (`Missing/**` gives `-IMissing`), and walks nothing.
                if (current === folder) {
                    found.push(current);
                }
                continue;
            }
            if (visited.has(real)) {
                continue;
            }
            visited.add(real);
            found.push(current);
            let entries: fs.Dirent[] = [];
            try {
                entries = fs.readdirSync(current, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
                const child = path.join(current, entry.name);
                if ((entry.isDirectory() || (entry.isSymbolicLink() && isFolder(child)))
                    && !EXCLUDED_RECURSIVE_SUBDIRECTORIES.some((pattern) => pattern.test(entry.name))) {
                    next.push(child);
                }
            }
        }
        level = next;
    }
    return found;
}

/** A list setting's words as the project file spells them (each array element split too), `${inherited}` spelled as the merge knows it. */
function rawList(settings: BuildSettings | null, key: string): string[] | undefined {
    const raw = own(settings?.raw, key);
    return raw === undefined
        ? undefined
        : (typeof raw === 'string' ? [raw] : raw).flatMap(splitWords).map((word) => word.replace('${inherited}', INHERITED));
}

/** The folder a recursive search path walks (`**` the project's folder, `dir/**` and `dir/**\/` the folder), else undefined. */
function recursiveBase(text: string): string | undefined {
    const spelled = text.endsWith('/**/') ? text.slice(0, -1) : text;
    if (spelled === '**') {
        return '.';
    }
    return spelled.endsWith('/**') ? spelled.slice(0, -3) || '/' : undefined;
}

/**
 * HEADER_SEARCH_PATHS as absolute folders, the project's first under `$(inherited)`. An entry with a reference defined
 * nowhere is left out: Xcode expands the reference to nothing, which names another folder than the project means.
 */
function headerSearchPaths(
    scope: SettingScope,
    target: BuildSettings | null,
    project: BuildSettings | null,
    projectDir: string,
    expansion: (folder: string) => readonly string[],
    logger: ((message: string) => void) | undefined
): string[] {
    const folders: string[] = [];
    const entries = mergeWithInherited(rawList(project, 'HEADER_SEARCH_PATHS'), rawList(target, 'HEADER_SEARCH_PATHS'))
        .filter((entry) => !entry.includes(INHERITED));
    for (const entry of entries) {
        const expanded = scope.expandWord(entry, ['HEADER_SEARCH_PATHS']);
        if (!expanded.complete) {
            logger?.(`[buildGraph] header search path "${entry}" names a setting the project file doesn't define; left out`);
            continue;
        }
        for (const text of expanded.items) {
            if (text.length === 0) {
                continue;
            }
            const base = recursiveBase(text);
            if (base !== undefined) {
                folders.push(...expansion(path.resolve(projectDir, base)));
            } else {
                folders.push(path.resolve(projectDir, text));
            }
        }
    }
    return folders;
}

// ── The graph ────────────────────────────────────────────

const PLAIN_VERSION = /^\d+(\.\d+){0,2}$/;

/** Whether one of the target's build phases holds a Swift package product. */
function holdsPackageProduct(index: ProjectIndex, target: ProjectObject): boolean {
    return stringList(target.buildPhases).some((phaseId) =>
        stringList(index.object(phaseId)?.files).some((buildFileId) => index.object(buildFileId)?.productRef !== undefined));
}

/** Names in code-point order, which no project format's own order of objects decides. */
function byCodePoint(left: string, right: string): number {
    const first = Array.from(left);
    const second = Array.from(right);
    for (let at = 0; at < first.length && at < second.length; at += 1) {
        const difference = (first[at].codePointAt(0) ?? 0) - (second[at].codePointAt(0) ?? 0);
        if (difference !== 0) {
            return difference;
        }
    }
    return first.length - second.length;
}

/**
 * Appends the targets whose product a Frameworks or copy-files phase holds, which Xcode builds first unasked; an edge
 * closing a circle is logged and left out, targets taken by name so both project formats keep the same edges.
 */
function addUsedTargets(
    index: ProjectIndex,
    natives: ReadonlyArray<{ id: string; object: ProjectObject }>,
    targets: BuildGraphTarget[],
    logger: ((message: string) => void) | undefined
): void {
    const byProduct = new Map<string, string>();
    natives.forEach(({ object }, at) => {
        const product = stringValue(object.productReference);
        if (product !== undefined) {
            byProduct.set(product, targets[at].name);
        }
    });
    const byName = new Map(targets.map((target) => [target.name, target]));
    const reaches = (from: string, to: string): boolean => {
        const seen = new Set<string>();
        const open = [from];
        while (open.length > 0) {
            const name = open.pop() as string;
            if (name === to) {
                return true;
            }
            if (!seen.has(name)) {
                seen.add(name);
                open.push(...(byName.get(name)?.dependencies ?? []));
            }
        }
        return false;
    };
    const inNameOrder = natives.map(({ object }, at) => ({ object, target: targets[at] }))
        .sort((left, right) => byCodePoint(left.target.name, right.target.name));
    for (const { object, target } of inNameOrder) {
        for (const phaseId of stringList(object.buildPhases)) {
            const phase = index.object(phaseId);
            if (phase?.isa !== 'PBXFrameworksBuildPhase' && phase?.isa !== 'PBXCopyFilesBuildPhase') {
                continue;
            }
            for (const buildFileId of stringList(phase.files)) {
                const used = byProduct.get(stringValue(index.object(buildFileId)?.fileRef) ?? '');
                if (used === undefined || used === target.name || target.dependencies.includes(used)) {
                    continue;
                }
                if (reaches(used, target.name)) {
                    logger?.(`[buildGraph] ${target.name} uses the product of ${used}, which depends on ${target.name}: that dependency is left out`);
                    continue;
                }
                target.dependencies.push(used);
            }
        }
    }
}

/** The target that hosts a test bundle: `TestTargetID` in the project's target attributes. */
function hostOf(index: ProjectIndex, targetId: string): ProjectObject | undefined {
    const attributes = index.project?.attributes as { TargetAttributes?: Record<string, { TestTargetID?: unknown } | undefined> } | undefined;
    return index.object(own(attributes?.TargetAttributes, targetId)?.TestTargetID);
}

/** Each native target of the project with what a build server answers for it; the read error when the project file can't be read. */
export function buildGraph(input: BuildGraphInput): BuildGraphTarget[] | ProjectReadError {
    const index = readProject(input.contents);
    if (typeof index === 'string') {
        return index;
    }

    const projectSettings = getProjectBuildSettings(input.contents, input.configurationName);
    const toolchainDir = path.join(input.developerDir, 'Toolchains', 'XcodeDefault.xctoolchain');
    const listings = new Map<string, FolderListing>();
    const listing = (folder: string): FolderListing => {
        let held = listings.get(folder);
        if (!held) {
            held = listFolder(folder);
            listings.set(folder, held);
        }
        return held;
    };
    // Targets often share one recursive header search path: each folder is walked once per graph.
    const expansions = new Map<string, string[]>();
    const expansion = (folder: string): readonly string[] => {
        let folders = expansions.get(folder);
        if (!folders) {
            folders = foldersUnder(folder);
            expansions.set(folder, folders);
        }
        return folders;
    };

    const natives = index.objectsOfIsa('PBXNativeTarget');
    const targets = natives.map(({ id, object }): BuildGraphTarget => {
        const name = stringValue(object.name) ?? '';
        const productType = stringValue(object.productType) ?? '';
        const listId = stringValue(object.buildConfigurationList);
        const targetSettings = listId === undefined ? null : getBuildSettingsForTarget(input.contents, listId, input.configurationName);

        const platform = PLATFORMS[platformFor(input.destination, platformsSupported(targetSettings, projectSettings))];
        const platformDir = path.join(input.developerDir, 'Platforms', `${platform.sdkName}.platform`);
        const sdkPath = path.join(platformDir, 'Developer', 'SDKs', `${platform.sdkName}.sdk`);
        const products = path.join(input.productsRoot, `${input.configurationName}${platform.productsSuffix}`);
        const sdk = sdkSettings(sdkPath, platformDir);

        const scope = new SettingScope(targetSettings, projectSettings, new Map([
            ['TARGET_NAME', name],
            ['SRCROOT', input.projectDir],
            ['PROJECT_DIR', input.projectDir],
            ['SDKROOT', sdkPath],
            ['BUILT_PRODUCTS_DIR', products],
            ['CONFIGURATION', input.configurationName],
            ...(input.projectName === undefined ? [] : [['PROJECT_NAME', input.projectName] as [string, string]])
        ]), input.commandLineSettings);

        // The target's value wins even when it evaluates to nothing: then, as with no value at all, Xcode takes the SDK's.
        const deployment = scope.value(platform.deploymentSetting);
        const version = PLAIN_VERSION.test(deployment) ? deployment : sdk.defaultDeploymentTarget ?? '';

        // PRODUCT_MODULE_NAME's Xcode default, also what its `$(inherited)` is below the project (measured).
        const moduleExpression = scope.raw('PRODUCT_MODULE_NAME');
        const module = typeof moduleExpression === 'string' && moduleExpression.length > 0
            ? scope.scalar('PRODUCT_MODULE_NAME', DEFAULT_MODULE_NAME)
            : scope.evaluate(DEFAULT_MODULE_NAME, ['PRODUCT_MODULE_NAME']);
        // A product name only Xcode could supply falls back to the guess's identifier, never to a reference.
        const moduleName = module.complete && module.text.length > 0
            ? module.text
            : c99ExtIdentifier(productNameGuess({ name, productName: stringValue(object.productName) }));

        const files = filesOf(index, input.projectDir, id, object, listing);
        const sources = [...new Set([...files.sources, ...(input.generatedSources?.get(name) ?? [])])].sort();

        const flags = swiftFlagModel({
            projectSettings: scope.evaluated(projectSettings),
            targetSettings: scope.evaluated(targetSettings),
            fallbackSwiftVersion: input.toolchainSwiftVersion,
            logger: input.logger
        });

        const compilerArguments = ['-module-name', moduleName, ...sources];
        compilerArguments.push(...flags.conditions.map((condition) => `-D${condition}`), ...flags.otherFlags, ...flags.tableFlags.flat());
        if (flags.languageVersion) {
            compilerArguments.push('-swift-version', flags.languageVersion);
        }
        // ENABLE_TESTABILITY forces the Swift setting on; the Swift setting alone is enough.
        if (scope.isYes('ENABLE_TESTABILITY') || scope.isYes('SWIFT_ENABLE_TESTABILITY')) {
            compilerArguments.push('-enable-testing');
        }
        // Xcode counts its inputs; this counts what the compiler gets here, which means the same: a lone file that
        // isn't main.swift is library code, and so are two files without a main.swift.
        if (scope.isYes('SWIFT_LIBRARIES_ONLY') || (sources.length === 1 && path.basename(sources[0]) !== 'main.swift')) {
            compilerArguments.push('-parse-as-library');
        }
        compilerArguments.push('-sdk', sdkPath, '-target', platform.triple(version, input.hostArchitecture));

        const isTest = isTestTarget(productType);
        const testing = isTest || scope.isYes('ENABLE_TESTING_SEARCH_PATHS');
        if (testing) {
            compilerArguments.push('-plugin-path', path.join(toolchainDir, 'usr', 'lib', 'swift', 'host', 'plugins', 'testing'));
        }
        compilerArguments.push('-I', products);
        if (testing) {
            compilerArguments.push(...sdk.testLibraryPaths.flatMap((folder) => ['-Isystem', folder]));
        }
        // Where a package product built as a framework lands: searched by a target with one in a build phase, and by the test bundle it hosts.
        const host = hostOf(index, id);
        if (holdsPackageProduct(index, object) || (host !== undefined && holdsPackageProduct(index, host))) {
            compilerArguments.push('-F', path.join(products, 'PackageFrameworks'));
        }
        compilerArguments.push('-F', products);
        if (testing) {
            compilerArguments.push(...sdk.testFrameworkPaths.flatMap((folder) => ['-F', folder]));
        }
        // Xcode always searches the products' include folder ahead of the project's header search paths.
        compilerArguments.push('-Xcc', `-I${path.join(products, 'include')}`);
        for (const folder of headerSearchPaths(scope, targetSettings, projectSettings, input.projectDir, expansion, input.logger)) {
            compilerArguments.push('-Xcc', `-I${folder}`);
        }
        compilerArguments.push('-module-cache-path', input.moduleCachePath);

        const dependencies: string[] = [];
        for (const dependencyId of stringList(object.dependencies)) {
            const dependency = index.object(index.object(dependencyId)?.target);
            const dependencyName = dependency?.isa === 'PBXNativeTarget' ? stringValue(dependency.name) : undefined;
            if (dependencyName !== undefined) {
                dependencies.push(dependencyName);
            }
        }
        const packageProducts = stringList(object.packageProductDependencies)
            .map((dependencyId) => stringValue(index.object(dependencyId)?.productName))
            .filter((productName): productName is string => productName !== undefined);

        return {
            name, moduleName, productType, isTest, sources, dependencies, packageProducts, compilerArguments,
            dataModels: files.dataModels,
            platform: platform.family,
            deploymentTarget: version,
            ...(flags.languageVersion ? { swiftLanguageVersion: flags.languageVersion } : {}),
            synchronizedFolders: files.synchronizedFolders
        };
    });
    addUsedTargets(index, natives, targets, input.logger);
    return targets;
}
