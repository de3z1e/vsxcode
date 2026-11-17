// No vscode import: scripts/build-graph-check.js loads this in plain Node.
import * as fs from 'fs';
import * as path from 'path';

import type { BuildSettings, DestinationType, PlatformName } from '../types/interfaces';
import { parseListValue } from '../parsers/base';
import {
    getBuildSettingsForTarget, getProjectBuildSettings, mergeWithInherited, platformsSupported, settingsFromRaw
} from '../parsers/buildSettings';
import { readProject, resolvedPath, stringList, stringValue } from '../parsers/projectIndex';
import type { ProjectIndex, ProjectObject, ProjectReadError } from '../parsers/projectIndex';
import { isTestTarget } from '../parsers/targets';
import { swiftFlagModel } from '../generators/swiftSettings';
import { c99ExtIdentifier } from '../utils/c99Identifier';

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
    /** The configuration whose settings apply; every build and test command builds `Debug`. */
    configurationName: string;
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
    /** Names of the project's targets this one depends on. */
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

// ── Setting values ───────────────────────────────────────

const INHERITED = '$(inherited)';
const REFERENCE = /\$\(([^()]*)\)|\$\{([^{}]*)\}/g;
const WHOLE_REFERENCE = /^(?:\$\(([^():]+)\)|\$\{([^{}:]+)\})$/;

interface Evaluated {
    text: string;
    /** False when a name in the text is defined nowhere, which Xcode reads as empty. */
    complete: boolean;
}

function own<Value>(record: Readonly<Record<string, Value>> | undefined, key: string): Value | undefined {
    return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Whether a level's value is nothing but `$(inherited)`: the level then sets nothing of its own, also for a scalar. */
function inheritsOnly(value: string | string[] | undefined): boolean {
    const text = Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
    return text !== undefined && /^\s*(?:\$\(inherited\)|\$\{inherited\})\s*$/.test(text);
}

/**
 * A target's build settings as Xcode evaluates them: `$(NAME)` and `${NAME}` followed through the names Xcode sets
 * itself (`known`: `$(SDKROOT)` is the SDK's folder even where the project spells `auto`), then the target's settings,
 * then the project's, with the operator `c99extidentifier`. A setting that names itself asks for the level above,
 * which isn't modelled: it reads as defined nowhere. `inherited` is left in place, in the `$(…)` spelling, for the
 * list merge that follows; a value that is nothing else counts as not set at its level, so a scalar written that way
 * takes the project's value.
 */
class SettingScope {
    constructor(
        private readonly target: BuildSettings | null,
        private readonly project: BuildSettings | null,
        private readonly known: ReadonlyMap<string, string>
    ) {}

    /** A setting as the project file spells it: the target's when the target defines it, else the project's. */
    raw(key: string): string | string[] | undefined {
        for (const level of [this.target, this.project]) {
            const value = own(level?.raw, key);
            if (value !== undefined && !inheritsOnly(value)) {
                return value;
            }
        }
        return undefined;
    }

    /** A scalar setting evaluated; empty when no level defines it. A list is joined with spaces, as Xcode holds it. */
    value(key: string): string {
        const raw = this.raw(key);
        return raw === undefined ? '' : this.evaluate(Array.isArray(raw) ? raw.join(' ') : raw, [key]).text.trim();
    }

    isYes(key: string): boolean {
        return this.value(key).toUpperCase() === 'YES';
    }

    evaluate(text: string, seen: readonly string[] = []): Evaluated {
        let complete = true;
        const evaluated = text.replace(REFERENCE, (_match, round?: string, curly?: string) => {
            const [name, ...operators] = (round ?? curly ?? '').split(':');
            if (name === 'inherited') {
                return INHERITED;
            }
            const value = this.lookup(name, seen);
            if (!value || !value.complete || operators.some((operator) => operator !== 'c99extidentifier')) {
                complete = false;
                return value?.text ?? '';
            }
            return operators.reduce((result) => c99ExtIdentifier(result), value.text);
        });
        return { text: evaluated, complete };
    }

    /** One item of a list setting: the words of its value when it is exactly one reference, else the item evaluated. */
    listItem(item: string, seen: readonly string[] = []): { items: string[]; complete: boolean } {
        const whole = WHOLE_REFERENCE.exec(item.trim());
        const name = whole?.[1] ?? whole?.[2];
        if (name !== undefined && name !== 'inherited') {
            const value = this.lookup(name, seen);
            return { items: (value?.text ?? '').split(/\s+/).filter((word) => word.length > 0), complete: value?.complete ?? false };
        }
        const evaluated = this.evaluate(item, seen);
        return { items: [evaluated.text], complete: evaluated.complete };
    }

    /** The settings with every value evaluated, their typed fields rebuilt: what the shared flag computation gets. */
    evaluated(settings: BuildSettings | null): BuildSettings | null {
        if (!settings) {
            return null;
        }
        const raw: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(settings.raw)) {
            if (inheritsOnly(value)) {
                continue;
            }
            raw[key] = typeof value === 'string'
                ? this.evaluate(value, [key]).text
                : value.flatMap((item) => this.listItem(item, [key]).items);
        }
        return { ...settingsFromRaw(raw, settings.configurationName), targetId: settings.targetId };
    }

    private lookup(name: string, seen: readonly string[]): Evaluated | undefined {
        const known = this.known.get(name);
        if (known !== undefined) {
            return { text: known, complete: true };
        }
        if (seen.includes(name)) {
            return undefined;
        }
        const raw = this.raw(name);
        return raw === undefined ? undefined : this.evaluate(Array.isArray(raw) ? raw.join(' ') : raw, [...seen, name]);
    }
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

/** A list setting's items as the project file spells them, with `${inherited}` in the spelling the merge knows. */
function rawList(settings: BuildSettings | null, key: string): string[] | undefined {
    const raw = own(settings?.raw, key);
    return raw === undefined ? undefined : parseListValue(raw).map((item) => item.replace('${inherited}', INHERITED));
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
        const expanded = scope.listItem(entry.replace(/^"(.*)"$/, '$1'), ['HEADER_SEARCH_PATHS']);
        if (!expanded.complete) {
            logger?.(`[buildGraph] header search path "${entry}" names a setting the project file doesn't define; left out`);
            continue;
        }
        for (const item of expanded.items) {
            const text = item.replace(/^"(.*)"$/, '$1');
            if (text.length === 0) {
                continue;
            }
            if (text.endsWith('/**')) {
                folders.push(...expansion(path.resolve(projectDir, text.slice(0, -3))));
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

    return index.objectsOfIsa('PBXNativeTarget').map(({ id, object }) => {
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
            ['BUILT_PRODUCTS_DIR', products]
        ]));

        // The target's value wins even when it evaluates to nothing: then, as with no value at all, Xcode takes the SDK's.
        const deployment = scope.value(platform.deploymentSetting);
        const version = PLAIN_VERSION.test(deployment) ? deployment : sdk.defaultDeploymentTarget ?? '';

        const moduleExpression = scope.raw('PRODUCT_MODULE_NAME');
        const module = scope.evaluate(
            typeof moduleExpression === 'string' && moduleExpression.length > 0 ? moduleExpression : '$(PRODUCT_NAME:c99extidentifier)',
            ['PRODUCT_MODULE_NAME']
        );
        // A product name only Xcode could supply falls back to the target's own.
        const moduleName = module.complete && module.text.length > 0
            ? module.text
            : c99ExtIdentifier(stringValue(object.productName) || name);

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
}
