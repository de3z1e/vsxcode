// No vscode import: scripts/prepare-check.js runs this in plain Node.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { shellQuoted } from '../generators/buildTasks';
import { runBackgroundBuild } from './prepare';

// Made only where the products folder holds no module: one made with errors allowed gives importers of the broken declaration false errors.

/** A project target as these modules see it: what VSXcode serves for it, and where its products go. */
export interface StandInTarget {
    name: string;
    moduleName: string;
    sources: readonly string[];
    /** Names of the targets it depends on; one that is no project target here is passed by. */
    dependencies: readonly string[];
    /** The arguments served for it, the sources among them. */
    compilerArguments: readonly string[];
    /** The folder under the products root it is built for: `Debug-iphonesimulator`, `Debug`, … */
    productsFolder: string;
    /** Whether the arguments are Xcode's own, read from a build, for the log. */
    fromXcode: boolean;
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
    /** A build of the editor's begins: an emit under way is stopped, and its module not moved into place. */
    buildStarting(): void;
    /**
     * A build of the editor's that was not stopped has ended. `tried` names the project targets it printed a driver
     * block for. One that failed before any compiler ran could not start: nothing is removed, and builds compile
     * nothing from then on. After any other, the targets it tried and left without a module are the missing ones from
     * now on (none where it ended well with nothing to compile), and every other module of VSXcode's in their folders
     * is removed, in this step.
     */
    buildEnded(build: { compiled: boolean; exitCode: number | null; tried: ReadonlySet<string> }, targets: readonly StandInTarget[]): void;
    /**
     * Makes the modules the asked targets' dependencies need, dependencies first. `targets` is asked once the last
     * build's lines are served. Resolves with whether something was left because nothing could be made then. Never
     * rejects.
     */
    prepare(asked: readonly string[], targets: () => readonly StandInTarget[]): Promise<boolean>;
    /** Something of the user's begins: an emit under way is stopped; resolves once its process is gone. */
    yield(): Promise<void>;
    /** Something of the user's ended: whether SourceKit-LSP is to be asked to prepare again, for what a look left. */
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
 * One argument as a line of a compiler response file: a backslash before every character but letters, digits and
 * `/._-=:@+,`. In double quotes instead a single quote in a path is lost.
 */
export function responseFileArgument(argument: string): string {
    return argument.length === 0 ? '""' : argument.replace(/([^A-Za-z0-9/._\-=:@+,])/g, '\\$1');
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

export function createStandIns(options: StandInOptions): StandIns {
    const limitMs = options.limitMs ?? LIMIT_MS;
    /** Per products folder: the targets the last build in which a compiler ran tried and left without a module. */
    const missing = new Map<string, Set<string>>();
    /** Whether the last build that ended failed before any compiler ran: then no build says what is missing. */
    let compilesNothing = false;
    /** Emits that gave no module, by folder and target, with what they were made from: not run again while that holds. */
    const inVain = new Map<string, string>();
    let leftUnmade = false;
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

    /**
     * What a module is made from: the arguments, each source's time and size, and the bytes of its direct project
     * dependencies' modules (VSXcode's where there, else the products folder's). Taken before the emit, so a source
     * saved during it makes the next look make the module again.
     */
    const madeFrom = (target: StandInTarget, byName: ReadonlyMap<string, StandInTarget>, listings: Map<string, string[]>): string => {
        const hash = crypto.createHash('sha1').update(JSON.stringify(target.compilerArguments));
        for (const source of target.sources) {
            try {
                const { mtimeMs, size } = fs.statSync(source);
                hash.update(`\nsource ${mtimeMs} ${size}`);
            } catch {
                hash.update('\nsource gone');
            }
        }
        for (const name of [...target.dependencies].sort()) {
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

    const make = async (target: StandInTarget, from: string, reason: string): Promise<void> => {
        const folder = folderFor(target.productsFolder);
        let staging: string;
        try {
            fs.mkdirSync(folder, { recursive: true });
            // Named with the process that makes it, so another window's start never takes it for one left behind.
            staging = fs.mkdtempSync(path.join(options.modulesRoot, `staging-${process.pid}-`));
        } catch (error) {
            options.log(`[stand-in] no module for ${target.name}: ${(error as { message?: string }).message || String(error)}`);
            inVain.set(keyOf(target), from);
            return;
        }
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
                // Not remembered: the look after the build runs it.
                options.log(`[stand-in] the module for ${target.name} was not finished after ${took}: ${stopped ? 'the language support stopped' : 'a build started'}`);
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
    };

    const look = async (asked: readonly string[], targets: () => readonly StandInTarget[]): Promise<boolean> => {
        // From what the window holds: after a build that delivered its modules nothing is waited for or looked up.
        if (stopped || (!compilesNothing && ![...missing.values()].some((names) => names.size > 0))) {
            leftUnmade = false;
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
        // The targets the asked ones depend on, directly or through others, each once: a circle ends where it began.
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
            for (const dependency of target.dependencies) {
                walk(dependency);
            }
            order.push(target);
        };
        for (const name of asked) {
            for (const dependency of byName.get(name)?.dependencies ?? []) {
                walk(dependency);
            }
        }
        const listings = new Map<string, string[]>();
        let left = false;
        for (const target of order) {
            if (stopped) {
                break;
            }
            // A framework that mixes Swift and Objective-C: its importers fail on its Objective-C module either way.
            if (target.sources.length === 0 || target.compilerArguments.includes(OBJECTIVE_C_SIDE)) {
                continue;
            }
            const tried = missing.get(target.productsFolder)?.has(target.name) === true;
            if (!tried && !compilesNothing) {
                continue;
            }
            // Only where the products folder holds none, as it is now: a build that was stopped, or one that still
            // runs, has said nothing at an end, and may have delivered the target's own since.
            if (deliveredFiles(productsOf(target), target.moduleName, listings).length > 0) {
                if (fs.existsSync(moduleOf(target))) {
                    remove(target.productsFolder, target.moduleName, made(target.productsFolder).get(target.moduleName) ?? [], "the products folder holds Xcode's");
                }
                continue;
            }
            const from = madeFrom(target, byName, listings);
            if (isCurrent(target, from) || inVain.get(keyOf(target)) === from) {
                continue;
            }
            if (!options.mayMake()) {
                left = true;
                continue;
            }
            await make(target, from, tried ? 'the build tried the target and delivered no module' : 'builds compile nothing, and the products folder holds no module of it');
        }
        leftUnmade = left;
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
        buildStarting(): void {
            emitting?.controller.abort();
        },
        buildEnded(build: { compiled: boolean; exitCode: number | null; tried: ReadonlySet<string> }, targets: readonly StandInTarget[]): void {
            if (stopped) {
                return;
            }
            if (!build.compiled && build.exitCode !== 0) {
                // It could not start: it delivered nothing, and says nothing of what is missing.
                compilesNothing = true;
                return;
            }
            // One that ended well with nothing to compile tried nothing, and left no target without a module.
            compilesNothing = false;
            const listings = new Map<string, string[]>();
            const folders = new Set(targets.map((target) => target.productsFolder));
            // What a build for another destination left missing in a folder of its own is said anew by the first build
            // there, as at the start; kept, it would only hold every request off the answer from memory.
            for (const productsFolder of [...missing.keys()]) {
                if (!folders.has(productsFolder)) {
                    missing.delete(productsFolder);
                }
            }
            for (const productsFolder of folders) {
                const inFolder = targets.filter((target) => target.productsFolder === productsFolder);
                const now = new Set(inFolder
                    .filter((target) => build.tried.has(target.name) && deliveredFiles(productsOf(target), target.moduleName, listings).length === 0)
                    .map((target) => target.name));
                missing.set(productsFolder, now);
                const kept = new Set(inFolder.filter((target) => now.has(target.name)).map((target) => target.moduleName));
                for (const [moduleName, files] of made(productsFolder)) {
                    if (!kept.has(moduleName)) {
                        remove(productsFolder, moduleName, files, "the build delivered the target's own, or did not try the target");
                    }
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
            return leftUnmade && !stopped && options.mayMake();
        },
        stop(): Promise<void> {
            stopped = true;
            return yieldEmit();
        }
    };
}
