// No vscode import: scripts/prepare-check.js runs this in plain Node.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { shellQuoted } from '../generators/buildTasks';
import { runBackgroundBuild } from './prepare';
import { leanArguments } from './xcodeArguments';
import type { DriverBlock, ModelTarget } from './xcodeArguments';

// Made only where the products folder holds no module: one made with errors allowed gives importers of the broken declaration false errors.

/** A target as these modules see it: what VSXcode serves for it, and where its products go. */
export interface StandInTarget {
    name: string;
    moduleName: string;
    sources: readonly string[];
    /**
     * Names of the targets it depends on by the build graph; one that is no target here is passed by. What it depends
     * on among the package targets is read off its sources' import lines.
     */
    dependencies: readonly string[];
    /** The arguments served for it, the sources among them. */
    compilerArguments: readonly string[];
    /** The folder under the products root it is built for: `Debug-iphonesimulator`, `Debug`, … */
    productsFolder: string;
    /** Whether the arguments are Xcode's own, read from a build, for the log. */
    fromXcode: boolean;
    /** A package's target, or one of another project: Xcode's lines are all that is known of it. */
    package?: boolean;
}

/** What a build's end knows of a target it tried: the name the model gives it, its module, and where it is built to. */
export interface TriedTarget {
    name: string;
    moduleName: string;
    productsFolder: string;
}

/** How an emit ended. Only exit 0 with a module file gave one. */
export interface EmitResult {
    exitCode: number | null;
    stopped: boolean;
    /** The first line of its output that names an error. */
    error?: string;
}

export interface StandInOptions {
    /** `<the editor's build folder>/VSXcode/Modules`. */
    modulesRoot: string;
    /** `<the editor's build folder>/Build/Products`. */
    productsRoot: string;
    /** Whether a module may be made now: the build output is current, no build runs, nothing of the user's is under way. */
    mayMake(): boolean;
    /** Resolves once the last build's lines are filed and, where they changed the record, served. */
    served(): Promise<void>;
    /** The compiler of the window's toolchain. */
    swiftc: string;
    /** The workspace folder: the emit's working directory. */
    cwd: string;
    /** What the emit runs in: the window's Xcode. */
    environment?: () => NodeJS.ProcessEnv | undefined;
    log(message: string): void;
    /** In place of running the compiler, for the check: makes the module at `modulePath`, or not. */
    emit?: (responseFile: string, modulePath: string, signal: AbortSignal) => Promise<EmitResult>;
    /** In place of the time an emit may take, for the check. */
    limitMs?: number;
}

export interface StandIns {
    /** The folder that goes first in the search paths of a target built for that products folder, there or not. */
    folderFor(productsFolder: string): string;
    /** The language support has started: what an earlier window left in these targets' folders is looked at once. */
    started(targets: readonly StandInTarget[]): void;
    /**
     * A build of the editor's begins: an emit under way is stopped, and its module not moved into place. Gives the
     * selection's number, which the build hands back at its end (`epoch`).
     */
    buildStarting(): number;
    /** The selection's number: `keepSchemes` counts it up. */
    readonly epoch: number;
    /**
     * A build of the editor's that was not stopped has ended. `tried` holds the targets it printed a driver block for.
     * One that failed before any compiler ran could not start: nothing is removed, and its scheme's builds compile
     * nothing from then on. After any other, the targets it tried and left without a module are its scheme's missing
     * ones from now on, none where it ended well, and every module of VSXcode's in their folders that no scheme left
     * missing is removed, in this step, unless some scheme's builds compile nothing.
     */
    buildEnded(build: { compiled: boolean; exitCode: number | null; tried: readonly TriedTarget[]; scheme?: string; epoch?: number }, targets: readonly StandInTarget[]): void;
    /**
     * Another scheme is selected: what the builds of every scheme but these left (missing targets, builds that
     * compile nothing) is forgotten, so that the new scheme's next build decides, as one build always did.
     */
    keepSchemes(schemes: ReadonlySet<string>): void;
    /**
     * Makes the modules the asked targets' dependencies need, dependencies first. `targets` is asked once the last
     * build's lines are served. Resolves with whether something was left because nothing could be made then. Never
     * rejects.
     */
    prepare(asked: readonly string[], targets: () => readonly StandInTarget[]): Promise<boolean>;
    /** Something of the user's begins: an emit under way is stopped; resolves once its process is gone. */
    yield(): Promise<void>;
    /**
     * Something of the user's ended: whether SourceKit-LSP is to be asked to prepare again, for what a look left unmade
     * (skipped, or its emit stopped by a build's start) and no look has made since. Answers true once for that.
     */
    userEnded(): boolean;
    /** Ends an emit under way and resolves once its process is gone; nothing is made afterwards. */
    stop(): Promise<void>;
}

/** All function bodies skipped, errors allowed: a module of what does compile, in a fraction of a build's time. */
const TOLERANT = ['-Xfrontend', '-experimental-skip-all-function-bodies', '-Xfrontend', '-experimental-allow-module-with-compiler-errors'];
/**
 * One job for the whole module, which the driver runs in its own place: the emit is then one process, and a stop
 * reaches it. Without it the driver plans a job per source file after the module's own, each in a process group of its
 * own, and takes two to three times as long. Last among the arguments, so that it holds whatever the target's say.
 */
const WHOLE_MODULE = '-whole-module-optimization';
/**
 * What a stop sends the emit: the driver, where it does start jobs of its own, ends them only when it is interrupted.
 * Ended any other way it leaves them running, and they write their module into the staging folder after it is gone.
 */
const STOP_WITH: NodeJS.Signals = 'SIGINT';
/** In the staging folder: the temp folder the emit runs with, so that what the driver leaves there goes with it. */
const TEMP_FOLDER = 'tmp';
/** What a framework that mixes Swift and Objective-C is compiled with: its importers need the Objective-C module too. */
const OBJECTIVE_C_SIDE = '-import-underlying-module';
/**
 * An import line: what may stand before `import` (attributes, an access level), a kind after it, then the module's
 * name. Also after a `;`. A line commented out with `//` does not begin so.
 */
const IMPORT_LINE = /(?:^|;)[ \t]*(?:@[A-Za-z_]+(?:\([^)\n]*\))?[ \t]+)*(?:(?:public|package|internal|fileprivate|private)[ \t]+)?import[ \t]+(?:(?:struct|class|enum|protocol|typealias|func|let|var)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)/gm;
const STAGING = /^staging-(\d+)-/;
const LIMIT_MS = 5 * 60 * 1000;
const MODULE_SUFFIX = '.swiftmodule';
/** Beside a module: what it was made from. */
const MADE_FROM_SUFFIX = '.madefrom';

function isRunning(processId: number): boolean {
    try {
        process.kill(processId, 0);
        return true;
    } catch (error) {
        // EPERM: it runs as someone else. Only "no such process" says it is gone.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * One argument as a line of a compiler response file: a backslash before each ASCII character but letters, digits and
 * `/._-=:@+,`, and before each separator and control character, all taken as whole code points; every other character
 * as it is. The reader goes by characters as Swift counts them, so a backslash before a combining mark would join it
 * and keep it from its letter (measured: a decomposed `Ü` then names no file). In double quotes instead a single quote
 * in a path is lost.
 */
export function responseFileArgument(argument: string): string {
    return argument.length === 0 ? '""' : argument.replace(/([^A-Za-z0-9/._\-=:@+,\u{80}-\u{10FFFF}]|[\p{Z}\p{Cc}])/gu, '\\$1');
}

function entriesOf(folder: string): string[] {
    try {
        return fs.readdirSync(folder);
    } catch {
        return [];
    }
}

/**
 * The module files Xcode's build left for a module in a products folder: in `<module>.swiftmodule` there (an app, a
 * library, a test bundle) or under `Modules` in one of its frameworks, whose folder is named after the product and
 * not the module. By path, so the link that `Modules` is in a Mac's framework is followed. A module's folder without
 * a module file, which a failed build leaves, holds none.
 */
function deliveredFiles(products: string, moduleName: string, listings: Map<string, string[]>): string[] {
    let entries = listings.get(products);
    if (!entries) {
        entries = entriesOf(products);
        listings.set(products, entries);
    }
    const places = [
        path.join(products, `${moduleName}${MODULE_SUFFIX}`),
        ...entries.filter((entry) => entry.endsWith('.framework')).map((entry) => path.join(products, entry, 'Modules', `${moduleName}${MODULE_SUFFIX}`))
    ];
    const files: string[] = [];
    for (const place of places) {
        let isFile = false;
        try {
            isFile = fs.statSync(place).isFile();
        } catch {
            continue;
        }
        if (isFile) {
            files.push(place);
        } else {
            files.push(...entriesOf(place).filter((entry) => entry.endsWith(MODULE_SUFFIX)).sort().map((entry) => path.join(place, entry)));
        }
    }
    return files;
}

function seconds(milliseconds: number): string {
    return `${(milliseconds / 1000).toFixed(1)} s`;
}

/**
 * The model's targets as they are served, and those of them modules are made for: each target of the build graph
 * (`folderOf` gives the products folder its translation builds it for) and each package target whose lines were taken
 * from the destination's products folder. These get the folder of VSXcode's modules first in their search paths,
 * there or not. What a package builds for the host under another destination is served as it is: nothing that is
 * type-checked for the destination imports it. A project target's dependencies name no package target here: what a
 * target depends on among those is read off its sources.
 */
export function withStandIns(
    targets: readonly ModelTarget[],
    options: {
        /** The names of the package targets among them. */
        packageNames: ReadonlySet<string>;
        folderOf(name: string): string | undefined;
        destinationFolder: string;
        /** The build graph's targets that are served with Xcode's own arguments. */
        fromXcode: ReadonlySet<string>;
        folderFor(productsFolder: string): string;
    }
): { targets: ModelTarget[]; standIns: StandInTarget[] } {
    const standIns: StandInTarget[] = [];
    const served = targets.map((target) => {
        const isPackage = options.packageNames.has(target.name);
        const productsFolder = isPackage ? (target.productsFolder === options.destinationFolder ? target.productsFolder : undefined) : options.folderOf(target.name);
        if (productsFolder === undefined) {
            return target;
        }
        const compilerArguments = ['-I', options.folderFor(productsFolder), ...target.compilerArguments];
        standIns.push({
            name: target.name,
            moduleName: target.moduleName,
            sources: target.sources,
            dependencies: isPackage ? [] : target.dependencies.filter((name) => !options.packageNames.has(name)),
            compilerArguments,
            productsFolder,
            fromXcode: isPackage || options.fromXcode.has(target.name),
            ...(isPackage ? { package: true } : {})
        });
        return { ...target, compilerArguments };
    });
    return { targets: served, standIns };
}

/**
 * What a build's end takes from the blocks it printed: the targets it tried. For a target modules are made for, the
 * module name and the folder are that target's. A package target this build is the first to compile is not among
 * them yet, since its lines are filed only after the build's end: its module name and its products folder are read
 * off its block, the values it will be filed under, and it counts only when that folder is the destination's.
 */
export function triedTargets(blocks: readonly DriverBlock[], projectName: string, held: readonly StandInTarget[], destinationFolder: string): TriedTarget[] {
    const byName = new Map(held.map((target) => [target.name, target]));
    const tried = new Map<string, TriedTarget>();
    for (const block of blocks) {
        const name = block.project === projectName ? block.target : `${block.project}/${block.target}`;
        if (tried.has(name)) {
            continue;
        }
        const known = byName.get(name);
        if (known) {
            tried.set(name, { name, moduleName: known.moduleName, productsFolder: known.productsFolder });
            continue;
        }
        const lean = leanArguments(block.commandLine);
        if (lean.products?.folder !== destinationFolder) {
            continue;
        }
        const at = lean.arguments.indexOf('-module-name');
        tried.set(name, { name, moduleName: at === -1 || at + 1 >= lean.arguments.length ? block.target : lean.arguments[at + 1], productsFolder: destinationFolder });
    }
    return [...tried.values()];
}

export function createStandIns(options: StandInOptions): StandIns {
    const limitMs = options.limitMs ?? LIMIT_MS;
    /**
     * Per scheme and products folder: the targets that scheme's last build in which a compiler ran tried and left
     * without a module, with their module names. Per scheme, so that a good build of one (the selected scheme, or one
     * built for the file in front) does not clear what a failed build of another left missing.
     */
    const missingBy = new Map<string, Map<string, Map<string, string>>>();
    /** The schemes whose last build that ended failed before any compiler ran: while one does, no build says what is missing. */
    const compilesNothingFor = new Set<string>();
    const isMissing = (productsFolder: string, name: string): boolean =>
        [...missingBy.values()].some((folders) => folders.get(productsFolder)?.has(name) === true);
    const anyMissing = (): boolean => [...missingBy.values()].some((folders) => [...folders.values()].some((names) => names.size > 0));
    const compilesNothing = (): boolean => compilesNothingFor.size > 0;
    /** Counted up when another scheme is selected: a build that started before says nothing at its end. */
    let epoch = 0;
    /** Emits that gave no module, by folder and target, with what they were made from: not run again while that holds. */
    const inVain = new Map<string, string>();
    /**
     * Targets a look left unmade, by folder and target: skipped because nothing could be made then, or their emit stopped
     * by a build's start. Each goes once a look makes it, finds it current or needing none, or gives it up.
     */
    const leftUnmade = new Set<string>();
    let stopped = false;
    let emitting: { controller: AbortController; done: Promise<void> } | undefined;
    let looks: Promise<unknown> = Promise.resolve();

    const folderFor = (productsFolder: string): string => path.join(options.modulesRoot, productsFolder);
    const productsOf = (target: StandInTarget): string => path.join(options.productsRoot, target.productsFolder);
    const moduleOf = (target: StandInTarget): string => path.join(folderFor(target.productsFolder), `${target.moduleName}${MODULE_SUFFIX}`);
    const madeFromOf = (target: StandInTarget): string => path.join(folderFor(target.productsFolder), `${target.moduleName}${MADE_FROM_SUFFIX}`);
    const keyOf = (target: StandInTarget): string => `${target.productsFolder}\t${target.name}`;

    /** The modules of VSXcode's in a folder, by module name, each with its files (the module and what lies beside it). */
    const made = (productsFolder: string): Map<string, string[]> => {
        const byModule = new Map<string, string[]>();
        for (const entry of entriesOf(folderFor(productsFolder))) {
            const name = entry.split('.')[0];
            byModule.set(name, [...(byModule.get(name) ?? []), entry]);
        }
        return byModule;
    };
    const remove = (productsFolder: string, moduleName: string, files: readonly string[], why: string): void => {
        for (const file of files) {
            try {
                fs.rmSync(path.join(folderFor(productsFolder), file), { force: true });
            } catch {
                // Looked at again by the next build's end.
            }
        }
        options.log(`[stand-in] removed the module made for ${moduleName} (${productsFolder}): ${why}`);
    };

    /** What each source file imports, remembered by the file's time and size. */
    const importsByFile = new Map<string, { mtimeMs: number; size: number; modules: readonly string[] }>();
    const importsOf = (file: string): readonly string[] => {
        try {
            const { mtimeMs, size } = fs.statSync(file);
            const held = importsByFile.get(file);
            if (held && held.mtimeMs === mtimeMs && held.size === size) {
                return held.modules;
            }
            const modules = [...new Set([...fs.readFileSync(file, 'utf8').matchAll(IMPORT_LINE)].map((match) => match[1]))];
            importsByFile.set(file, { mtimeMs, size, modules });
            return modules;
        } catch {
            return [];
        }
    };

    /**
     * What a module is made from: the arguments, each source's time and size, and the bytes of the modules of the
     * targets it depends on (VSXcode's where there, else the products folder's). Taken before the emit, so a source
     * saved during it makes the next look make the module again.
     */
    const madeFrom = (target: StandInTarget, dependencies: readonly string[], byName: ReadonlyMap<string, StandInTarget>, listings: Map<string, string[]>): string => {
        const hash = crypto.createHash('sha1').update(JSON.stringify(target.compilerArguments));
        for (const source of target.sources) {
            try {
                const { mtimeMs, size } = fs.statSync(source);
                hash.update(`\nsource ${mtimeMs} ${size}`);
            } catch {
                hash.update('\nsource gone');
            }
        }
        for (const name of [...dependencies].sort()) {
            const dependency = byName.get(name);
            if (!dependency || dependency.sources.length === 0) {
                continue;
            }
            const own = moduleOf(dependency);
            const files = fs.existsSync(own) ? [own] : deliveredFiles(productsOf(dependency), dependency.moduleName, listings);
            hash.update(`\nmodule ${name}`);
            for (const file of files) {
                try {
                    hash.update(fs.readFileSync(file));
                } catch {
                    hash.update('gone');
                }
            }
        }
        return hash.digest('hex');
    };

    /** A module in place that says it was made from just that. */
    const isCurrent = (target: StandInTarget, from: string): boolean => {
        try {
            return fs.existsSync(moduleOf(target)) && fs.readFileSync(madeFromOf(target), 'utf8') === from;
        } catch {
            return false;
        }
    };

    const emit = options.emit ?? ((responseFile: string, _modulePath: string, signal: AbortSignal): Promise<EmitResult> => {
        let output = '';
        const take = (bytes: Buffer): void => {
            if (output.length < 65536) {
                output += bytes.toString('utf8');
            }
        };
        const temp = path.join(path.dirname(responseFile), TEMP_FOLDER);
        fs.mkdirSync(temp, { recursive: true });
        const environment = { ...(options.environment?.() ?? process.env), TMPDIR: temp };
        return runBackgroundBuild(`${shellQuoted(options.swiftc)} ${shellQuoted(`@${responseFile}`)}`, options.cwd, signal, take, environment, STOP_WITH)
            .then((result) => ({ ...result, error: output.split('\n').find((line) => /\berror: /.test(line))?.trim() }));
    });

    /** Makes a target's module: made, stopped by a build's start or the end of the support, or none. */
    const make = async (target: StandInTarget, from: string, reason: string): Promise<'made' | 'stopped' | 'none'> => {
        const folder = folderFor(target.productsFolder);
        let staging: string;
        try {
            fs.mkdirSync(folder, { recursive: true });
            // Named with the process that makes it, so another window's start never takes it for one left behind.
            staging = fs.mkdtempSync(path.join(options.modulesRoot, `staging-${process.pid}-`));
        } catch (error) {
            options.log(`[stand-in] no module for ${target.name}: ${(error as { message?: string }).message || String(error)}`);
            inVain.set(keyOf(target), from);
            return 'none';
        }
        let outcome: 'made' | 'stopped' | 'none' = 'none';
        const modulePath = path.join(staging, `${target.moduleName}${MODULE_SUFFIX}`);
        const responseFile = path.join(staging, 'arguments.resp');
        const controller = new AbortController();
        let timedOut = false;
        let result: EmitResult = { exitCode: null, stopped: false };
        const startedAt = Date.now();
        options.log(`[stand-in] making a module for ${target.name} with ${target.fromXcode ? "Xcode's arguments" : 'the translated arguments'}: ${reason}`);
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, limitMs);
        const done = (async (): Promise<void> => {
            try {
                // In a file, one to a line: neither the number of sources nor their characters matter then.
                fs.writeFileSync(responseFile, `${['-emit-module', '-emit-module-path', modulePath, ...TOLERANT, ...target.compilerArguments, WHOLE_MODULE].map(responseFileArgument).join('\n')}\n`);
                result = await emit(responseFile, modulePath, controller.signal);
            } catch (error) {
                result = { exitCode: null, stopped: false, error: (error as { message?: string }).message || String(error) };
            }
        })();
        emitting = { controller, done };
        await done;
        clearTimeout(timer);
        emitting = undefined;
        const took = seconds(Date.now() - startedAt);
        try {
            if (timedOut) {
                inVain.set(keyOf(target), from);
                options.log(`[stand-in] no module for ${target.name}: the emit was stopped after ${took}`);
            } else if (controller.signal.aborted || stopped) {
                // Not remembered: the look after the build runs it, and after a build of the user's SourceKit-LSP is asked again.
                options.log(`[stand-in] the module for ${target.name} was not finished after ${took}: ${stopped ? 'the language support stopped' : 'a build started'}`);
                outcome = 'stopped';
            } else if (result.exitCode === 0 && fs.existsSync(modulePath)) {
                fs.rmSync(responseFile, { force: true });
                // What the module in place was made from goes before anything is moved, and what this one was made from
                // is written when it is in place: whatever ends this in between, the module then there is made again.
                fs.rmSync(madeFromOf(target), { force: true });
                // What the compiler wrote of the module, not the emit's own files: what lies beside the module first,
                // the module after it, since it is read as soon as it is there.
                const parts = entriesOf(staging).filter((entry) => entry.startsWith(`${target.moduleName}.`))
                    .sort((left, right) => Number(left.endsWith(MODULE_SUFFIX)) - Number(right.endsWith(MODULE_SUFFIX)));
                for (const part of parts) {
                    fs.renameSync(path.join(staging, part), path.join(folder, part));
                }
                fs.writeFileSync(madeFromOf(target), from);
                inVain.delete(keyOf(target));
                options.log(`[stand-in] made a module for ${target.name} in ${took}`);
                outcome = 'made';
            } else {
                inVain.set(keyOf(target), from);
                options.log(`[stand-in] no module for ${target.name}: the compiler ended with exit ${result.exitCode ?? 'unknown'} after ${took}${result.error ? `: ${result.error}` : ''}`);
            }
        } catch (error) {
            options.log(`[stand-in] the module for ${target.name} could not be put in place: ${(error as { message?: string }).message || String(error)}`);
        } finally {
            try {
                fs.rmSync(staging, { recursive: true, force: true });
            } catch {
                // Left for the start of a later window, which removes the staging folders of processes that are gone.
            }
        }
        return outcome;
    };

    const look = async (asked: readonly string[], targets: () => readonly StandInTarget[]): Promise<boolean> => {
        // From what the window holds: after a build that delivered its modules nothing is waited for or looked up.
        if (stopped || (!compilesNothing() && !anyMissing())) {
            leftUnmade.clear();
            return false;
        }
        try {
            await options.served();
        } catch {
            // The look goes on with what is served.
        }
        if (stopped) {
            return false;
        }
        const byName = new Map(targets().map((target) => [target.name, target]));
        // A package target by the folder it is built to and its module: an import is followed within the importer's own folder.
        const packages = new Map<string, StandInTarget>();
        for (const target of byName.values()) {
            if (target.package) {
                packages.set(`${target.productsFolder}\t${target.moduleName}`, target);
            }
        }
        /** What a target depends on: the build graph's targets, and the package targets its sources import. */
        const depends = new Map<string, readonly string[]>();
        const dependenciesOf = (target: StandInTarget): readonly string[] => {
            let names = depends.get(target.name);
            if (!names) {
                const imported = new Set<string>();
                if (packages.size > 0) {
                    for (const source of target.sources) {
                        for (const moduleName of importsOf(source)) {
                            const found = packages.get(`${target.productsFolder}\t${moduleName}`);
                            if (found && found.name !== target.name) {
                                imported.add(found.name);
                            }
                        }
                    }
                }
                names = [...target.dependencies, ...[...imported].sort()];
                depends.set(target.name, names);
            }
            return names;
        };
        const listings = new Map<string, string[]>();
        const needs = (target: StandInTarget): boolean => {
            // A framework that mixes Swift and Objective-C: its importers fail on its Objective-C module either way.
            if (target.sources.length === 0 || target.compilerArguments.includes(OBJECTIVE_C_SIDE)) {
                return false;
            }
            if (!isMissing(target.productsFolder, target.name) && !compilesNothing()) {
                return false;
            }
            // Only where the products folder holds none, as it is now: a build that was stopped, or one that still
            // runs, has said nothing at an end, and may have delivered the target's own since.
            if (deliveredFiles(productsOf(target), target.moduleName, listings).length > 0) {
                if (fs.existsSync(moduleOf(target))) {
                    remove(target.productsFolder, target.moduleName, made(target.productsFolder).get(target.moduleName) ?? [], "the products folder holds Xcode's");
                }
                return false;
            }
            return true;
        };
        // The targets the asked ones depend on, directly or through others, that need a module, each once and after
        // what it depends on: a circle ends where it began. The build graph's dependencies are followed in any case.
        // What a target imports is read only where it is asked for or needs a module: behind a module Xcode delivered,
        // nothing it imports is missing.
        const order: StandInTarget[] = [];
        const met = new Set<string>();
        const walk = (name: string): void => {
            if (met.has(name)) {
                return;
            }
            met.add(name);
            const target = byName.get(name);
            if (!target) {
                return;
            }
            const needed = needs(target);
            if (!needed) {
                leftUnmade.delete(keyOf(target));
            }
            for (const dependency of needed ? dependenciesOf(target) : target.dependencies) {
                walk(dependency);
            }
            if (needed) {
                order.push(target);
            }
        };
        for (const name of asked) {
            const target = byName.get(name);
            for (const dependency of target ? dependenciesOf(target) : []) {
                walk(dependency);
            }
        }
        let left = false;
        for (const target of order) {
            if (stopped) {
                break;
            }
            const key = keyOf(target);
            const from = madeFrom(target, dependenciesOf(target), byName, listings);
            if (isCurrent(target, from) || inVain.get(key) === from) {
                leftUnmade.delete(key);
                continue;
            }
            if (!options.mayMake()) {
                left = true;
                leftUnmade.add(key);
                continue;
            }
            const outcome = await make(target, from, isMissing(target.productsFolder, target.name)
                ? 'the build tried the target and delivered no module'
                : 'builds compile nothing, and the products folder holds no module of it');
            if (outcome === 'stopped') {
                leftUnmade.add(key);
            } else {
                leftUnmade.delete(key);
            }
        }
        return left;
    };

    const yieldEmit = (): Promise<void> => {
        const current = emitting;
        if (!current) {
            return Promise.resolve();
        }
        current.controller.abort();
        return current.done;
    };

    return {
        folderFor,
        started(targets: readonly StandInTarget[]): void {
            // Staging folders of hosts that are gone; a live process's, another window's, stays.
            for (const entry of entriesOf(options.modulesRoot)) {
                const owner = STAGING.exec(entry);
                if (owner && !isRunning(Number(owner[1]))) {
                    try {
                        fs.rmSync(path.join(options.modulesRoot, entry), { recursive: true, force: true });
                    } catch {
                        // Tried again at the next start: a folder left behind never keeps the language support from starting.
                    }
                }
            }
            const listings = new Map<string, string[]>();
            for (const productsFolder of new Set(targets.map((target) => target.productsFolder))) {
                const byModule = new Map(targets.filter((target) => target.productsFolder === productsFolder).map((target) => [target.moduleName, target]));
                for (const [moduleName, files] of made(productsFolder)) {
                    const target = byModule.get(moduleName);
                    if (!target) {
                        remove(productsFolder, moduleName, files, 'no target has that module');
                    } else if (deliveredFiles(productsOf(target), moduleName, listings).length > 0) {
                        remove(productsFolder, moduleName, files, "the products folder holds Xcode's");
                    }
                }
            }
        },
        buildStarting(): number {
            emitting?.controller.abort();
            return epoch;
        },
        get epoch(): number {
            return epoch;
        },
        buildEnded(build: { compiled: boolean; exitCode: number | null; tried: readonly TriedTarget[]; scheme?: string; epoch?: number }, targets: readonly StandInTarget[]): void {
            if (stopped) {
                return;
            }
            if (build.epoch !== undefined && build.epoch !== epoch) {
                // It started before another scheme was selected: what it says is of a scheme forgotten since.
                return;
            }
            const scheme = build.scheme ?? '';
            if (!build.compiled && build.exitCode !== 0) {
                // It could not start: it delivered nothing, and says nothing of what is missing.
                if (!compilesNothingFor.has(scheme)) {
                    compilesNothingFor.add(scheme);
                    options.log(`[stand-in] the builds of ${scheme || 'the selected scheme'} compile nothing: a module is made where the products folder holds none of a target`);
                }
                return;
            }
            if (compilesNothingFor.delete(scheme)) {
                options.log(`[stand-in] the builds of ${scheme || 'the selected scheme'} compile again`);
            }
            const listings = new Map<string, string[]>();
            const folders = new Set([...targets.map((target) => target.productsFolder), ...build.tried.map((target) => target.productsFolder)]);
            let own = missingBy.get(scheme);
            if (!own) {
                own = new Map();
                missingBy.set(scheme, own);
            }
            // What a build for another destination left missing in a folder of its own is said anew by the first build
            // there, as at the start; kept, it would only hold every request off the answer from memory.
            for (const productsFolder of [...own.keys()]) {
                if (!folders.has(productsFolder)) {
                    own.delete(productsFolder);
                }
            }
            for (const productsFolder of folders) {
                // Only a build that failed leaves a target without a module. One that ended well compiled all it tried:
                // a target it left no module of where VSXcode looks is of a kind that delivers none there, as a
                // package's executable target and a macro's own are.
                const now = build.exitCode === 0 ? [] : build.tried.filter((target) => target.productsFolder === productsFolder
                    && deliveredFiles(path.join(options.productsRoot, productsFolder), target.moduleName, listings).length === 0);
                own.set(productsFolder, new Map(now.map((target) => [target.name, target.moduleName])));
                if (compilesNothing()) {
                    // Some scheme's builds compile nothing: a module made for that stays, also where this build's
                    // target is not missing.
                    continue;
                }
                // A module goes only where no scheme's build left its target missing.
                const kept = new Set([...missingBy.values()].flatMap((byFolder) => [...(byFolder.get(productsFolder)?.values() ?? [])]));
                for (const [moduleName, files] of made(productsFolder)) {
                    if (!kept.has(moduleName)) {
                        remove(productsFolder, moduleName, files, "the build delivered the target's own, or did not try the target");
                    }
                }
            }
        },
        keepSchemes(schemes: ReadonlySet<string>): void {
            epoch += 1;
            for (const scheme of [...missingBy.keys()]) {
                if (!schemes.has(scheme)) {
                    missingBy.delete(scheme);
                }
            }
            for (const scheme of [...compilesNothingFor]) {
                if (!schemes.has(scheme)) {
                    compilesNothingFor.delete(scheme);
                }
            }
        },
        prepare(asked: readonly string[], targets: () => readonly StandInTarget[]): Promise<boolean> {
            // One look after another, so one emit at a time.
            const result = looks.then(() => look(asked, targets)).then(undefined, (error) => {
                options.log(`[stand-in] a look failed: ${(error as { message?: string }).message || String(error)}`);
                return false;
            });
            looks = result;
            return result;
        },
        yield: yieldEmit,
        userEnded(): boolean {
            if (leftUnmade.size === 0 || stopped || !options.mayMake()) {
                return false;
            }
            // Asked once: a target no later look walks is not asked for at every end of the user's builds.
            leftUnmade.clear();
            return true;
        },
        stop(): Promise<void> {
            stopped = true;
            return yieldEmit();
        }
    };
}
