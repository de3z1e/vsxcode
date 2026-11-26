// No vscode import: scripts/xcode-arguments-check.js runs this in plain Node.
import * as crypto from 'crypto';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';

import type { BuildGraphTarget } from './buildGraph';

/** One Swift driver block of a build's output: the target Xcode compiled, for which architecture, with which command line. */
export interface DriverBlock {
    target: string;
    project: string;
    architecture: string;
    /** The command line as Xcode printed it, split: the compiler's path comes first. */
    commandLine: string[];
}

/** Splits a command line of Xcode's build output: at unescaped spaces, a backslash escaping the character after it. */
export function splitCommandLine(text: string): string[] {
    const parts: string[] = [];
    let current = '';
    let started = false;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (character === '\\' && index + 1 < text.length) {
            current += text[index + 1];
            index += 1;
            started = true;
        } else if (character === ' ') {
            if (started) {
                parts.push(current);
                current = '';
                started = false;
            }
        } else {
            current += character;
            started = true;
        }
    }
    if (started) {
        parts.push(current);
    }
    return parts;
}

// `SwiftDriver\ Compilation …` headers escape the space and are another task's: only the driver's own header matches.
const HEADER = /^SwiftDriver (.+) normal (\S+) com\.apple\.xcode\.tools\.swift\.compiler \(in target '(.+)' from project '(.+)'\)$/;
const DRIVER_LINE = /^\s+builtin-SwiftDriver -- (.*)$/;
const CD_LINE = /^\s+cd /;
const ERROR_LINE = /\berror: /;
const ERRORS_KEPT = 3;

export interface DriverReader {
    /** Takes output as it arrives, cut anywhere. */
    write(bytes: Buffer | string): void;
    /** The blocks read so far, in the order Xcode printed them. */
    readonly blocks: readonly DriverBlock[];
    /** The first lines of the output that name an error, three at most. */
    readonly errors: readonly string[];
}

/**
 * Reads the Swift driver's blocks out of a build's output: the header `SwiftDriver <name> normal <arch> … (in target
 * '<target>' from project '<project>')`, the `cd` line and the `builtin-SwiftDriver -- <swiftc> …` line. Xcode prints
 * a block only for a target it compiles, and prints the three lines together. Output arrives in pieces: a line is
 * looked at once its end has come, and a character cut between two pieces stays whole.
 */
export function createDriverReader(): DriverReader {
    const decoder = new StringDecoder('utf8');
    const blocks: DriverBlock[] = [];
    const errors: string[] = [];
    let rest = '';
    let header: { target: string; project: string; architecture: string } | undefined;

    const line = (text: string): void => {
        const driver = header ? DRIVER_LINE.exec(text) : null;
        if (header && driver) {
            blocks.push({ ...header, commandLine: splitCommandLine(driver[1]) });
            header = undefined;
            return;
        }
        if (header && CD_LINE.test(text)) {
            return;
        }
        const found = HEADER.exec(text);
        header = found ? { target: found[3], project: found[4], architecture: found[2] } : undefined;
        if (!found && errors.length < ERRORS_KEPT && ERROR_LINE.test(text)) {
            errors.push(text.trim());
        }
    };

    return {
        write(bytes: Buffer | string): void {
            rest += typeof bytes === 'string' ? bytes : decoder.write(bytes);
            let end = rest.indexOf('\n');
            while (end !== -1) {
                line(rest.slice(0, end).replace(/\r$/, ''));
                rest = rest.slice(end + 1);
                end = rest.indexOf('\n');
            }
        },
        blocks,
        errors
    };
}

/** What names or asks for build outputs, Xcode's own index store, and the explicit-module build with its caches. */
const DROPPED_WITH_VALUE: ReadonlySet<string> = new Set([
    '-output-file-map', '-emit-module-path', '-emit-objc-header-path', '-const-gather-protocols-list',
    '-dependency-scan-serialize-diagnostics-path', '-index-store-path',
    '-clang-build-session-file', '-clang-scanner-module-cache-path', '-sdk-module-cache-path', '-module-cache-path'
]);
const DROPPED: ReadonlySet<string> = new Set([
    '-c', '-incremental', '-enable-batch-mode', '-save-temps', '-no-color-diagnostics', '-disable-cmo',
    '-profile-generate', '-profile-coverage-mapping', '-emit-dependencies', '-emit-module', '-emit-objc-header',
    '-emit-const-values', '-experimental-emit-module-separately', '-serialize-diagnostics',
    '-explicit-module-build', '-validate-clang-modules-once'
]);
const PRODUCTS_FOLDER = /^(.*)\/Build\/Products\/([^/]+)$/;

export interface LeanArguments {
    /** The line's arguments for SourceKit-LSP: no compiler path, no file list, no build outputs, no explicit-module build. */
    arguments: string[];
    /** The `@….SwiftFileList` the line named, as a path. */
    fileList?: string;
    /** The DerivedData and the products folder the line's `-I …/Build/Products/<folder>` names. */
    products?: { derivedData: string; folder: string };
}

/**
 * What SourceKit-LSP is to get of a driver line. Everything Xcode passes stays unless it is known to be about the
 * build's outputs or caches: an argument VSXcode doesn't know (a macro's plugin, a header map) is the reason to read
 * the line at all.
 */
export function leanArguments(commandLine: readonly string[]): LeanArguments {
    const kept: string[] = [];
    let fileList: string | undefined;
    let products: { derivedData: string; folder: string } | undefined;
    for (let index = 1; index < commandLine.length; index += 1) {
        const argument = commandLine[index];
        if (argument.startsWith('@') && argument.endsWith('.SwiftFileList')) {
            fileList = argument.slice(1);
            continue;
        }
        if (DROPPED_WITH_VALUE.has(argument)) {
            index += 1;
            continue;
        }
        if (DROPPED.has(argument) || /^-j\d+$/.test(argument)) {
            continue;
        }
        if (argument === '-I' && !products) {
            const found = PRODUCTS_FOLDER.exec(commandLine[index + 1] ?? '');
            if (found) {
                products = { derivedData: found[1], folder: found[2] };
            }
        }
        kept.push(argument);
    }
    return { arguments: kept, fileList, products };
}

/** The files a `.SwiftFileList` names, as Xcode spells them; none when it can't be read. */
export function readFileList(file: string): string[] {
    try {
        return fs.readFileSync(file, 'utf8').split('\n').filter((entry) => entry.length > 0).map((entry) => entry.replace(/\\(.)/g, '$1'));
    } catch {
        return [];
    }
}

// ── The record ───────────────────────────────────────────

export interface RecordedTarget {
    arguments: string[];
    /** The files of the line's file list, as Xcode spelled them. */
    files: string[];
    /** For a target of the workspace's project: what VSXcode translated for it when the build began, hashed. */
    fingerprint?: string;
}

/** Per products folder, per project, target and architecture: what Xcode last passed the Swift driver. */
export interface ArgumentsRecord {
    version: 1;
    folders: { [productsFolder: string]: { [key: string]: RecordedTarget } };
}

const RECORD_VERSION = 1;
const entryKey = (project: string, target: string, architecture: string): string => [project, target, architecture].join('\t');

export function emptyRecord(): ArgumentsRecord {
    return { version: RECORD_VERSION, folders: {} };
}

/** A DerivedData's record for one workspace: two workspaces can build into one DerivedData, and neither reads the other's lines. */
export function recordFile(derivedData: string, workspaceKey: string): string {
    return path.join(derivedData, 'VSXcode', `arguments-${workspaceKey}.json`);
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The record a file holds; an empty one when there is no file, or one this version didn't write. Only entries of the
 * form this module writes are taken: whatever else the file holds, the model is still computed.
 */
export function readRecord(file: string): ArgumentsRecord {
    const record = emptyRecord();
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!isObject(parsed) || parsed.version !== RECORD_VERSION || !isObject(parsed.folders)) {
            return record;
        }
        for (const [folder, entries] of Object.entries(parsed.folders)) {
            if (!isObject(entries)) {
                continue;
            }
            for (const [key, entry] of Object.entries(entries)) {
                if (isObject(entry) && isStrings(entry.arguments) && isStrings(entry.files) && (entry.fingerprint === undefined || typeof entry.fingerprint === 'string')) {
                    (record.folders[folder] ??= {})[key] = {
                        arguments: entry.arguments,
                        files: entry.files,
                        ...(entry.fingerprint === undefined ? {} : { fingerprint: entry.fingerprint })
                    };
                }
            }
        }
    } catch {
        // No record yet, or not one to read.
    }
    return record;
}

/** Written whole under another name, then renamed: a reader never finds half a record. */
export async function writeRecord(file: string, record: ArgumentsRecord): Promise<void> {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const partial = `${file}.${process.pid}.part`;
    try {
        await fsp.writeFile(partial, JSON.stringify(record));
        await fsp.rename(partial, file);
    } catch (error) {
        await fsp.rm(partial, { force: true }).catch(() => undefined);
        throw error;
    }
}

/** A hash of what VSXcode translates for a target, without its sources: it changes when the project file says something else. */
export function translationFingerprint(target: BuildGraphTarget): string {
    const sources = new Set(target.sources);
    return crypto.createHash('sha1').update(JSON.stringify(target.compilerArguments.filter((argument) => !sources.has(argument)))).digest('hex');
}

/**
 * Files one block into the record of the DerivedData its line names: the lean arguments, the file list's files, and
 * the fingerprint handed in for a target of the workspace's project. Returns the record when the entry changed;
 * nothing when the line says what the record holds, names no products folder, or names one that isn't recorded.
 */
export function fileBlock(
    recordOf: (derivedData: string) => ArgumentsRecord | undefined,
    block: DriverBlock,
    fingerprint: string | undefined,
    files: (fileList: string) => string[] = readFileList
): ArgumentsRecord | undefined {
    const lean = leanArguments(block.commandLine);
    const record = lean.products && recordOf(lean.products.derivedData);
    if (!lean.products || !record) {
        return undefined;
    }
    const entry: RecordedTarget = { arguments: lean.arguments, files: lean.fileList ? files(lean.fileList) : [], ...(fingerprint === undefined ? {} : { fingerprint }) };
    const folder = (record.folders[lean.products.folder] ??= {});
    const key = entryKey(block.project, block.target, block.architecture);
    if (JSON.stringify(folder[key]) === JSON.stringify(entry)) {
        return undefined;
    }
    folder[key] = entry;
    return record;
}

// ── Using it ─────────────────────────────────────────────

/** A target of the build server's model: one of the build graph, or one read from Xcode's lines for a package. */
export type ModelTarget = BuildGraphTarget & {
    /** A package target whose files lie outside the workspace folder: SourceKit-LSP keeps it out of the project's own lists. */
    dependency?: boolean;
    /** A package target: the products folder its lines were taken from, the destination's or the Mac's. */
    productsFolder?: string;
};

export interface ApplyOptions {
    /** The workspace project's name as the lines give it: the project bundle's name without its extension. */
    projectName: string;
    /** `<the scheme's DerivedData>/Build/Products`. */
    productsRoot: string;
    /** The destination's products folder: package targets are taken from it first, then from the Mac's. */
    destinationFolder: string;
    /** The configuration's Mac products folder (`Debug`, `Release`, …), where Xcode builds macros and their libraries. */
    hostFolder: string;
    /** The Mac's own architecture: what runs on the host is compiled for both, and one is enough. */
    hostArchitecture: string;
    /** The workspace's own module cache, in place of Xcode's. */
    moduleCachePath: string;
    /** The workspace folder as the editor names it. */
    workspaceFolder: string;
}

/** The products folder VSXcode's own translation builds a target for (`Debug-iphonesimulator`, `Debug`, …). */
export function productsFolderOf(target: BuildGraphTarget, productsRoot: string): string | undefined {
    return translatedPlace(target, productsRoot)?.folder;
}

/** The products folder and the architecture VSXcode's own translation builds a target for. */
function translatedPlace(target: BuildGraphTarget, productsRoot: string): { folder: string; architecture: string } | undefined {
    const list = target.compilerArguments;
    const include = list.find((argument, index) => list[index - 1] === '-I' && path.dirname(argument) === productsRoot);
    const triple = list[list.indexOf('-target') + 1];
    return include && list.includes('-target') && triple ? { folder: path.basename(include), architecture: triple.split('-')[0] } : undefined;
}

/**
 * A recorded file as the editor names it. xcodebuild spells `/private/var` as `/var`, and SourceKit-LSP matches a
 * document to its target by the path alone: a file under the workspace folder is named under it as the editor does,
 * any other by its real path. Nothing for a file that is gone.
 */
function respelled(file: string, workspaceFolder: string, realWorkspace: string): string | undefined {
    let real: string;
    try {
        real = fs.realpathSync.native(file);
    } catch {
        return undefined;
    }
    return real === realWorkspace || real.startsWith(realWorkspace + path.sep) ? path.join(workspaceFolder, path.relative(realWorkspace, real)) : real;
}

/**
 * The package targets a record holds for a destination, each once: from the destination's products folder, and one
 * that folder doesn't hold from the Mac's; of two architectures the Mac's own. A target none of whose files exist is
 * left out. Looks at the disk, so a caller keeps the result while the record and the destination stay the same.
 */
export function packageTargets(record: ArgumentsRecord, options: ApplyOptions): ModelTarget[] {
    let realWorkspace = options.workspaceFolder;
    try {
        realWorkspace = fs.realpathSync.native(options.workspaceFolder);
    } catch {
        // Named as given.
    }
    const chosen = new Map<string, { entry: RecordedTarget; folder: string }>();
    for (const folder of [options.destinationFolder, options.hostFolder]) {
        const inFolder = new Map<string, { architecture: string; entry: RecordedTarget }>();
        for (const [key, entry] of Object.entries(record.folders[folder] ?? {})) {
            const [project, target, architecture] = key.split('\t');
            if (project === options.projectName) {
                continue;
            }
            const name = `${project}/${target}`;
            const held = inFolder.get(name);
            if (!held || (held.architecture !== options.hostArchitecture && architecture === options.hostArchitecture)) {
                inFolder.set(name, { architecture, entry });
            }
        }
        for (const [name, { entry }] of inFolder) {
            if (!chosen.has(name)) {
                chosen.set(name, { entry, folder });
            }
        }
    }
    const targets: ModelTarget[] = [];
    for (const [name, { entry, folder }] of [...chosen].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
        const sources = entry.files.map((file) => respelled(file, options.workspaceFolder, realWorkspace)).filter((file): file is string => file !== undefined);
        if (sources.length === 0) {
            continue;
        }
        const moduleAt = entry.arguments.indexOf('-module-name');
        const triple = entry.arguments[entry.arguments.indexOf('-target') + 1] ?? '';
        targets.push({
            name,
            moduleName: moduleAt === -1 ? name.slice(name.indexOf('/') + 1) : entry.arguments[moduleAt + 1],
            productType: 'package',
            isTest: false,
            sources,
            dependencies: [],
            packageProducts: [],
            compilerArguments: [...entry.arguments, '-module-cache-path', options.moduleCachePath, ...sources],
            dataModels: [],
            platform: /-macos/.test(triple) ? 'macOS' : 'iOS',
            deploymentTarget: '',
            synchronizedFolders: [],
            productsFolder: folder,
            ...(sources.every((file) => file === options.workspaceFolder || file.startsWith(options.workspaceFolder + path.sep)) ? {} : { dependency: true })
        });
    }
    return targets;
}

/**
 * The model's targets: each target of the build graph with Xcode's arguments where the record holds them for the
 * target's own products folder and architecture and the project file still says what it said when they were recorded
 * (the fingerprint), else with VSXcode's translation; then the package targets. A target that gets Xcode's arguments
 * also gets the sources Xcode generates for it, after its own. A graph target that names a package product depends
 * on every package target, so a changed package file marks it out of date in SourceKit-LSP.
 * `fromXcode` counts the targets whose arguments are Xcode's: the graph's that got them, and the packages';
 * `recorded` names the graph's. `built` names the graph's targets the record holds lines for at all, also lines
 * that no longer fit the translation: a build has compiled those, which stays so while their arguments are put aside.
 * Looks at the disk for the generated sources alone, each time: one that is gone is left out by the next call.
 */
export function applyRecord(
    targets: readonly BuildGraphTarget[],
    record: ArgumentsRecord,
    packages: readonly ModelTarget[],
    options: ApplyOptions
): { targets: ModelTarget[]; fromXcode: number; recorded: Set<string>; built: Set<string> } {
    const packageNames = packages.map((target) => target.name);
    let fromXcode = packages.length;
    const recorded = new Set<string>();
    const built = new Set<string>();
    let intermediatesAt: string | null | undefined;
    const intermediates = (): string | undefined => {
        if (intermediatesAt === undefined) {
            intermediatesAt = realPath(path.join(path.dirname(options.productsRoot), 'Intermediates.noindex')) ?? null;
        }
        return intermediatesAt ?? undefined;
    };
    const applied = targets.map((target): ModelTarget => {
        const place = translatedPlace(target, options.productsRoot);
        const entry = place && record.folders[place.folder]?.[entryKey(options.projectName, target.name, place.architecture)];
        const withPackages = target.packageProducts.length > 0 && packageNames.length > 0
            ? { ...target, dependencies: [...target.dependencies, ...packageNames] }
            : target;
        if (entry) {
            built.add(target.name);
        }
        if (!entry || entry.fingerprint !== translationFingerprint(target)) {
            return withPackages;
        }
        fromXcode += 1;
        recorded.add(target.name);
        const sources = [...target.sources, ...generatedSources(entry, target.sources, intermediates)];
        return { ...withPackages, sources, compilerArguments: [...entry.arguments, '-module-cache-path', options.moduleCachePath, ...sources] };
    });
    return { targets: [...applied, ...packages], fromXcode, recorded, built };
}

function realPath(file: string): string | undefined {
    try {
        return fs.realpathSync.native(file);
    } catch {
        return undefined;
    }
}

/** What a path under a build folder's intermediates holds, as xcodebuild and the disk both spell it. */
const INTERMEDIATES = `${path.sep}Build${path.sep}Intermediates.noindex${path.sep}`;
/** Where Xcode puts the classes it generates from a Core Data model. */
const CORE_DATA_GENERATED = `${path.sep}DerivedSources${path.sep}CoreDataGenerated${path.sep}`;

/**
 * The Swift sources Xcode generates for a target (catalog symbols), which only its file list names, by real path.
 * Not Core Data's classes: the target's sources hold VSXcode's own, so both sets would declare each class twice.
 */
function generatedSources(entry: RecordedTarget, held: readonly string[], intermediates: () => string | undefined): string[] {
    const found: string[] = [];
    for (const file of entry.files) {
        if (!file.includes(INTERMEDIATES) || file.includes(CORE_DATA_GENERATED)) {
            continue;
        }
        const base = intermediates();
        const real = base === undefined ? undefined : realPath(file);
        if (base !== undefined && real !== undefined && real.startsWith(base + path.sep) && !real.includes(CORE_DATA_GENERATED)
            && !held.includes(real) && !found.includes(real)) {
            found.push(real);
        }
    }
    return found;
}

/** Drops the package entries none of whose files exist any more; returns whether any went. */
export function pruneRecord(record: ArgumentsRecord, projectName: string): boolean {
    let pruned = false;
    for (const folder of Object.values(record.folders)) {
        for (const [key, entry] of Object.entries(folder)) {
            if (key.split('\t')[0] !== projectName && entry.files.length > 0 && !entry.files.some((file) => fs.existsSync(file))) {
                delete folder[key];
                pruned = true;
            }
        }
    }
    return pruned;
}

// ── The store ────────────────────────────────────────────

export interface ArgumentsStore {
    /** The record of a DerivedData under VSXcode's own, read on first use; nothing for any other folder. */
    record(derivedData: string): ArgumentsRecord | undefined;
    /**
     * Files the blocks of a build that has ended and writes the records they changed. Resolves with whether any
     * changed. Once stopped it files and writes nothing.
     */
    file(blocks: readonly DriverBlock[], fingerprints: ReadonlyMap<string, string>, projectName: string): Promise<boolean>;
    /** Nothing is filed or written from now on; resolves once a write under way has ended. */
    stop(): Promise<void>;
}

/**
 * The records of one start of the language support, per DerivedData. A line belongs to the DerivedData its products
 * folder names; one outside VSXcode's DerivedData is not VSXcode's to record.
 */
export function createArgumentsStore(derivedDataBase: string, workspaceKey: string, log: (message: string) => void): ArgumentsStore {
    // By real path: xcodebuild spells a folder under `/private/var` as `/var`, and both name the same DerivedData.
    const real = (folder: string): string => {
        try {
            return fs.realpathSync.native(folder);
        } catch {
            return folder;
        }
    };
    const records = new Map<string, ArgumentsRecord>();
    const files = new Map<ArgumentsRecord, string>();
    let stopped = false;
    let writing: Promise<void> = Promise.resolve();

    const record = (derivedData: string): ArgumentsRecord | undefined => {
        const folder = real(derivedData);
        // Asked each time: neither folder need be there when the support starts.
        if (path.dirname(folder) !== real(derivedDataBase)) {
            return undefined;
        }
        let held = records.get(folder);
        if (!held) {
            const file = recordFile(folder, workspaceKey);
            held = readRecord(file);
            records.set(folder, held);
            files.set(held, file);
        }
        return held;
    };

    return {
        record,
        file(blocks: readonly DriverBlock[], fingerprints: ReadonlyMap<string, string>, projectName: string): Promise<boolean> {
            if (stopped) {
                return Promise.resolve(false);
            }
            const changed = new Set<ArgumentsRecord>();
            for (const block of blocks) {
                const where = fileBlock(record, block, block.project === projectName ? fingerprints.get(block.target) : undefined);
                if (where) {
                    changed.add(where);
                }
            }
            if (changed.size === 0) {
                return Promise.resolve(false);
            }
            for (const held of changed) {
                pruneRecord(held, projectName);
            }
            // One write after another, so the stop has one promise to wait for.
            const written = writing.then(async () => {
                for (const held of changed) {
                    const file = files.get(held);
                    if (stopped || !file) {
                        return;
                    }
                    try {
                        await writeRecord(file, held);
                    } catch (error) {
                        log(`[language] Xcode's arguments were not kept in ${file}: ${(error as { message?: string }).message || String(error)}`);
                    }
                }
            });
            writing = written;
            return written.then(() => true);
        },
        stop(): Promise<void> {
            stopped = true;
            return writing;
        }
    };
}
