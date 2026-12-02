// No vscode import: scripts/prepare-check.js runs this in plain Node.
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import type { EditorBuildAction } from '../generators/buildTasks';

export interface BackgroundBuildResult {
    /** The exit code; null when a signal ended the build or it could not be started. */
    exitCode: number | null;
    /** Whether it ended because it was stopped. */
    stopped: boolean;
}

/** How long a stopped build gets after SIGTERM before SIGKILL, as a stopped task does. */
const KILL_AFTER_MS = 500;
/**
 * How long after a build's end a change still counts as made while it ran: the editor's file watcher reports a write
 * about 150 ms late (91 to 154 ms measured, alone, in a burst and under load), so a short build can end first.
 */
const LATE_REPORT_MS = 1000;
/**
 * How long after a Mac build's end its apps are taken out of the system's registry once more. The build registers
 * its app as its last step, and the system can finish that after the build has exited: taken out in that moment, the
 * app was named by the system afterwards in one of three runs, and never when it was taken out two seconds or more
 * after the exit.
 */
const REGISTERED_LATE_MS = 3000;

/**
 * How long the first build waits at most for the stored selection to be checked: a listing of the simulators takes
 * 0.1 to 0.3 s, and one that never answers must not keep the editor from ever building.
 */
const SELECTION_CHECK_LIMIT_MS = 10000;

/**
 * Runs a build's command line in a process group of its own, with no zsh startup files (`/bin/zsh -f -c`): a
 * `~/.zshenv` could print into a listing's JSON or override the window's `DEVELOPER_DIR`. What it prints goes to `onOutput` as it arrives, and is dropped without one. Aborting the signal stops it as a task is
 * stopped: SIGTERM to the group, SIGKILL half a second later. Resolves only once the process is gone, so whoever
 * stopped it may start a build of their own. `environment` is what the build runs in, the host's own without it.
 * `stopWith` is the signal a stop sends first, for a program that ends what it started only when it is interrupted.
 */
export function runBackgroundBuild(
    commandLine: string,
    cwd: string,
    signal: AbortSignal,
    onOutput?: (bytes: Buffer) => void,
    environment?: NodeJS.ProcessEnv,
    stopWith: NodeJS.Signals = 'SIGTERM'
): Promise<BackgroundBuildResult> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve({ exitCode: null, stopped: true });
            return;
        }
        const child = spawn('/bin/zsh', ['-f', '-c', commandLine], { cwd, env: environment ?? process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        // Read in any case: an unread pipe would stall the build once it is full.
        const take = (bytes: Buffer): void => {
            try {
                onOutput?.(bytes);
            } catch {
                // What reads the output never stops the build.
            }
        };
        child.stdout?.on('data', take);
        child.stderr?.on('data', take);

        let stopped = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const signalGroup = (name: NodeJS.Signals): void => {
            if (child.pid) {
                try { process.kill(-child.pid, name); } catch { /* already gone */ }
            }
        };
        const stop = (): void => {
            stopped = true;
            signalGroup(stopWith);
            killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_AFTER_MS);
        };
        const finish = (exitCode: number | null): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (killTimer) {
                clearTimeout(killTimer);
            }
            signal.removeEventListener('abort', stop);
            resolve({ exitCode, stopped });
        };
        signal.addEventListener('abort', stop, { once: true });
        // `close` comes once the process has exited and its output has ended.
        child.on('close', (code) => finish(code));
        child.on('error', () => finish(null));
    });
}

/**
 * How a build ended: whether it was stopped, and of its last try (a build can have two more, below) the exit code,
 * whether a compiler ran in it, and whether xcodebuild refused the scheme there.
 */
export interface BuildOutcome {
    stopped: boolean;
    exitCode: number | null;
    compiled: boolean;
    /** The last try printed one of xcodebuild's refusals (`REFUSALS`). */
    refused: boolean;
}

/** What reads one build's output. */
export interface BuildOutput {
    write(bytes: Buffer): void;
    /** A second try of the build begins: what is read from here on is that try's alone. */
    nextTry?(): void;
    /**
     * The build has ended, and how. Gives the first lines of its last try's output that named an error, and how many
     * driver lines it printed. What it does in this step is done before open files are asked to look again.
     */
    ended(outcome: BuildOutcome): { errors: readonly string[]; driverLines: number };
}

/** The build to run for the editor now. */
export interface BackgroundBuild {
    /**
     * The command line that builds for testing. It also tells this build from one for another selection: another
     * project, scheme or destination gives another line.
     */
    commandLine: string;
    /** The command line for an action, with or without updating the packages first. */
    commandLineFor(action: EditorBuildAction, skipPackageUpdates: boolean): string;
    /** The scheme: one that could not be built for testing keeps the Build button's action. */
    scheme: string;
    /** The file that says such a build has compiled something or succeeded, for this scheme and kind of destination. */
    stamp: string;
    /** For the Mac: where the build records the apps it registered with the system. */
    registeredApps?: string;
    /** What the log line of its start says beyond why: the scheme it is for, where that is not the selected one. */
    describe?: string;
}

export interface PrepareOptions {
    /** The build for the stored selection; nothing when there is none to run (no selection). */
    build(): BackgroundBuild | undefined;
    /** The build's working directory: the workspace folder. */
    cwd: string;
    /** Whether a build or a test run of the user's is under way right now. */
    busy(): boolean;
    /** Whether Xcode is set up; no build can run before that. */
    firstLaunchComplete(): Promise<boolean>;
    /** A build no request waited for ended: open files are to look at the output again. */
    lookAgain(): void;
    log(message: string): void;
    /** Asked when a build starts, with the build it is for: reads what that build prints. */
    output?: (command: BackgroundBuild) => BuildOutput;
    /** What the build runs in: the Xcode the window's language server came from. The host's own environment without it. */
    environment?: () => NodeJS.ProcessEnv | undefined;
    /** In place of `runBackgroundBuild`, for the check. */
    run?: (commandLine: string, cwd: string, signal: AbortSignal, onOutput?: (bytes: Buffer) => void, environment?: NodeJS.ProcessEnv) => Promise<BackgroundBuildResult>;
    /** In place of the stamp files on disk, for the check. */
    stamps?: { has(file: string): boolean; leave(file: string): void };
    /** In place of taking a Mac build's apps out of the system's registry, for the check. */
    unregister?: (recordFile: string) => Promise<void>;
    /** In place of the time a late report gets, for the check. */
    lateReportMs?: number;
    /** In place of the time after which a Mac build's apps are taken out of the registry once more, for the check. */
    registeredLateMs?: number;
    /**
     * The owner's word that the stored selection has been checked against what exists: no build starts before it, or
     * before the limit below has passed. Absent where there is nothing to check.
     */
    selectionChecked?: () => Promise<void>;
    /** In place of the time the first build waits for that word at most, for the check. */
    selectionCheckLimitMs?: number;
}

export interface Prepare {
    /**
     * What one prepare request of SourceKit-LSP waits for. Answered at once while the output is current, when there
     * is no build to run, and when an earlier build has left its stamp: an owed build then brings the output up to
     * date beside the reply, after which open files look again. Without a stamp the request waits for a build that
     * runs to its end, also across a build of the user's that comes in between, and is answered when that build has
     * ended, whatever its outcome. For a build that compiled nothing it waits once in a window: after it, a request
     * for the same command is answered at once and the build is tried again beside the reply. Never rejects.
     */
    prepare(): Promise<void>;
    /** How many prepare requests there have been. */
    readonly requests: number;
    /**
     * Whether the build output is current and no build of the editor's runs: nothing the next build would change is
     * in sight. Not so before a window's first build has ended.
     */
    readonly current: boolean;
    /** Whether a build of the editor's is under way, its process started or about to be. */
    readonly building: boolean;
    /**
     * Something a build reads changed. `watched` says the editor's file watcher reported it: such a report comes
     * about 150 ms after the write, and a write can be the build's own. A change that is not watched (another translation)
     * is never taken for a build's doing.
     */
    changed(watched?: boolean): void;
    /** A build or test run of the user's is about to start: a running build is stopped, and the promise resolves once its process is gone. */
    userStarting(): Promise<void>;
    /** It ended: a build that is owed may follow. */
    userEnded(): void;
    /** Looks whether a build is owed now that nothing of the user's may be under way. */
    settle(): void;
    /**
     * Whether the output is current for a command, which need not be the one a build would run now: its last completed
     * build started after the last change counted, and no build of it runs.
     */
    currentFor(commandLine: string): boolean;
    /** Stops a running build; resolves once its process is gone. Requests are answered at once from then on. */
    dispose(): Promise<void>;
}

interface Running {
    /** Whether no request started it: open files look again when it ends. */
    owed: boolean;
    /** The selection it builds for: its build's command line for testing. */
    key: string;
    controller: AbortController;
    /** Why it was stopped, for the log. */
    stopReason?: string;
    /** Resolves when the build has ended and the coordinator's state says so. Never rejects. */
    done: Promise<void>;
}

const diskStamps = {
    has(file: string): boolean {
        try {
            return fs.statSync(file).isFile();
        } catch {
            return false;
        }
    },
    leave(file: string): void {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${new Date().toISOString()}\n`);
    }
};

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/**
 * Takes the apps a Mac build registered with the system out of its registry again: the paths are read from the
 * build's own record, one a line. Every Mac build registers its app, and the system may open the copy registered
 * last; the editor's unsigned copy must not be that one. Never rejects.
 */
export async function unregisterApps(recordFile: string): Promise<void> {
    let text: string;
    try {
        text = await fs.promises.readFile(recordFile, 'utf8');
    } catch {
        // No record: the build registered nothing.
        return;
    }
    for (const app of text.split('\n').filter((line) => line.trim() !== '')) {
        await new Promise<void>((resolve) => {
            const child = spawn(LSREGISTER, ['-u', app], { stdio: 'ignore' });
            child.on('close', () => resolve());
            child.on('error', () => resolve());
        });
    }
}

/**
 * What xcodebuild prints when it refuses a scheme for an action before building anything. A scheme that names
 * something to run but is not set up for the action gets "Failed to build project … with scheme …" (it "is not
 * configured for testing", or its tests' host is not found). One that holds nothing at all for the action has no
 * destination for it either, and gets "Unable to find a destination matching the provided destination specifier".
 * A simulator that is no longer there reads otherwise, "Unable to find a device matching …", and is no refusal of
 * the scheme: the other action would wait xcodebuild's minute for it again.
 */
export const REFUSED_SCHEME = /^xcodebuild: error: (?:Failed to build project .* with scheme |Unable to find a destination matching the provided destination specifier)/;
/** xcodebuild's lines for a scheme it refuses before building: those above, not configured for the action, no such scheme. */
export const REFUSALS: readonly RegExp[] = [
    /^xcodebuild: error: Scheme .* is not currently configured for the .* action/,
    /^xcodebuild: error: The (?:project|workspace) named .* does not contain a scheme named /,
    REFUSED_SCHEME
];
/** A line that says a compiler ran. */
const COMPILED = /^(SwiftDriver|SwiftEmitModule|SwiftCompile|CompileC) /;

/** Reads one try of a build for what the coordinator decides by, and whether xcodebuild refused the scheme. */
function watchOutput(): { write(bytes: Buffer): void; end(): void; compiled: boolean; refusedScheme: boolean; refused: boolean } {
    let rest = '';
    const look = (line: string): void => {
        if (!seen.compiled && COMPILED.test(line)) {
            seen.compiled = true;
            return;
        }
        if (!seen.refusedScheme && REFUSED_SCHEME.test(line)) {
            seen.refusedScheme = true;
        }
        if (!seen.refused && REFUSALS.some((refusal) => refusal.test(line.trim()))) {
            seen.refused = true;
        }
    };
    const seen = {
        compiled: false,
        refusedScheme: false,
        refused: false,
        write(bytes: Buffer): void {
            // The patterns are ASCII at a line's start, so a character cut in two changes nothing.
            const lines = (rest + bytes.toString('latin1')).split('\n');
            rest = lines.pop() ?? '';
            for (const line of lines) {
                look(line);
            }
        },
        /** The try has ended: a last line without its end counts too. */
        end(): void {
            if (rest.length > 0) {
                look(rest);
                rest = '';
            }
        }
    };
    return seen;
}

const seconds = (milliseconds: number): string => `${(milliseconds / 1000).toFixed(1)} s`;
/** How often one request looks again before it is answered as it is: each look answers or waits for something to end. */
const MAX_TURNS = 20;

/**
 * Decides when VSXcode builds for the editor and what a prepare request waits for. The build output is current
 * while no change has been counted since the last completed build started and a build would now run that build's
 * command. A build starts for a prepare request, or
 * once when a build of the user's ends with the output not current; never beside a build or test run of the user's.
 */
export function createPrepare(options: PrepareOptions): Prepare {
    const run = options.run ?? runBackgroundBuild;
    const stamps = options.stamps ?? diskStamps;
    const unregister = options.unregister ?? unregisterApps;
    const lateReportMs = options.lateReportMs ?? LATE_REPORT_MS;
    const registeredLateMs = options.registeredLateMs ?? REGISTERED_LATE_MS;
    const selectionCheckLimitMs = options.selectionCheckLimitMs ?? SELECTION_CHECK_LIMIT_MS;

    let changes = 0;
    /**
     * For each command that completed a build, the count of changes its output is as new as. The output is current
     * for the command a build would run now when that command's count is the count of changes: going from one command
     * to another and back with nothing changed builds nothing (two schemes, the selected one and one for the file in front).
     */
    const builtAt = new Map<string, number>();
    /** The command of the last build that completed: a follow-up build is one of the same command. */
    let lastCompleted: string | undefined;
    /** Whether, since the last build started, a change came that no build can have made: one while none ran, or one not watched. */
    let changedOutside = false;
    /** The last build that completed: when, whether it was a follow-up, and its command. A change reported just after it is its own. */
    let lastEnded: { at: number; followUp: boolean; command: string } | undefined;
    let running: Running | undefined;
    let requests = 0;
    let disposed = false;
    /** The schemes that could not be built for testing and were built by the Build button's action: they keep it while the window is open. */
    const buildOnly = new Set<string>();
    /**
     * The commands whose build ran to its end in this window compiling nothing (a missing destination, packages that
     * cannot be resolved): no file changes what such a build comes to, so later ones run beside the reply.
     */
    const triedInVain = new Set<string>();
    /** The requests that wait for the user's build or test run to end. */
    const idleWaiters: Array<() => void> = [];
    /** The second look at what a Mac build registered, which is still to come. */
    let registeredLater: { timer: ReturnType<typeof setTimeout>; record: string } | undefined;

    /** Takes a Mac build's apps out of the system's registry. Never rejects. */
    const takeOut = async (record: string): Promise<void> => {
        try {
            await unregister(record);
        } catch {
            // Nothing of a build's outcome depends on it.
        }
    };
    /**
     * Now, and once more a little later: the system can finish registering an app after the build that registered
     * it has exited, and what is taken out before that is back afterwards.
     */
    const takeOutRegistered = async (record: string): Promise<void> => {
        await takeOut(record);
        if (registeredLater) {
            clearTimeout(registeredLater.timer);
        }
        const timer = setTimeout(() => {
            registeredLater = undefined;
            void takeOut(record);
        }, registeredLateMs);
        // Nothing waits for it: a host that has nothing else to do may end.
        timer.unref?.();
        registeredLater = { timer, record };
    };

    /** The command a build would run now, asked only to compare: a failing answer is said where a build is due. */
    const commandNow = (): string | undefined => {
        try {
            return options.build()?.commandLine;
        } catch {
            return undefined;
        }
    };
    /**
     * The output of the command a build would run now is as new as the count of changes. A changed selection makes the
     * output not current by itself, at once: a change counted for it later, at the owner's refresh, could land after
     * the build for the new selection has started and leave that build's output looking old.
     */
    const isCurrent = (): boolean => {
        const command = commandNow();
        return command !== undefined && builtAt.get(command) === changes;
    };
    /** The build under way, read anew: after an await it may be another than before. */
    const runningNow = (): Running | undefined => running;
    const build = (): BackgroundBuild | undefined => {
        try {
            return options.build();
        } catch (error) {
            options.log(`[language] no background build: ${(error as { message?: string }).message || String(error)}`);
            return undefined;
        }
    };
    /** The owner's word that the stored selection has been checked, or the limit: asked once, when the first build is due. */
    let selectionChecked: Promise<void> | undefined;
    /** Ends the wait for that word: nothing waits for it once the coordinator is disposed. */
    let endSelectionWait: () => void = () => undefined;
    const selectionIsChecked = (): Promise<void> => {
        selectionChecked ??= new Promise<void>((resolve) => {
            let word: Promise<void> | undefined;
            try {
                word = options.selectionChecked?.();
            } catch {
                word = undefined;
            }
            if (!word) {
                resolve();
                return;
            }
            const timer = setTimeout(resolve, selectionCheckLimitMs);
            // Nothing waits for it: a host that has nothing else to do may end.
            timer.unref?.();
            const given = (): void => {
                clearTimeout(timer);
                resolve();
            };
            endSelectionWait = given;
            // A word that fails is a word: the selection stays as it is stored.
            word.then(given, given);
        });
        return selectionChecked;
    };
    const stamped = (command: BackgroundBuild): boolean => {
        try {
            return stamps.has(command.stamp);
        } catch {
            return false;
        }
    };
    const idle = (): Promise<void> => (options.busy() ? new Promise<void>((resolve) => { idleWaiters.push(resolve); }) : Promise.resolve());
    const releaseIdle = (everyone: boolean): void => {
        if (everyone || !options.busy()) {
            for (const resolve of idleWaiters.splice(0)) {
                resolve();
            }
        }
    };

    const start = (command: BackgroundBuild, owed: boolean, why: string): Running => {
        const since = changes;
        // A build made only for files that changed while the build before it ran: when this one sees such changes
        // only while it runs as well, the build itself is what changes the workspace, and building again would never end.
        const followUp = lastCompleted !== undefined && !changedOutside && lastCompleted === command.commandLine;
        changedOutside = false;
        const controller = new AbortController();
        const startedAt = Date.now();
        options.log(`[language] background build started: ${why}${command.describe ? `; ${command.describe}` : ''}`);
        const entry: Running = { owed, key: command.commandLine, controller, done: Promise.resolve() };
        // Before the build starts: whatever changes from here on changes while it runs.
        running = entry;
        // What reads the output never keeps a build from starting or its end from being taken in.
        let output: BuildOutput | undefined;
        try {
            output = options.output?.(command);
        } catch {
            output = undefined;
        }
        const reader = output;
        let environment: NodeJS.ProcessEnv | undefined;
        try {
            environment = options.environment?.();
        } catch {
            environment = undefined;
        }
        const once = async (commandLine: string): Promise<{ result: BackgroundBuildResult; compiled: boolean; refusedScheme: boolean; refused: boolean }> => {
            const seen = watchOutput();
            const take = (bytes: Buffer): void => {
                seen.write(bytes);
                reader?.write(bytes);
            };
            let result: BackgroundBuildResult;
            try {
                result = await run(commandLine, options.cwd, controller.signal, take, environment);
            } catch (error) {
                options.log(`[language] background build could not run: ${(error as { message?: string }).message || String(error)}`);
                result = { exitCode: null, stopped: false };
            }
            seen.end();
            return { result, compiled: seen.compiled, refusedScheme: seen.refusedScheme, refused: seen.refused };
        };
        /**
         * The build, with its two second tries. A scheme xcodebuild refuses for testing before anything is compiled
         * is built by the Build button's action; where the packages could not be resolved, once more from the cache.
         */
        const attempt = async (): Promise<{ result: BackgroundBuildResult; compiled: boolean; refused: boolean }> => {
            let action: EditorBuildAction = buildOnly.has(command.scheme) ? 'build' : 'build-for-testing';
            let skipPackageUpdates = false;
            let switched = false;
            let last = await once(command.commandLineFor(action, skipPackageUpdates));
            for (let tries = 0; tries < 2 && !last.result.stopped && !last.compiled; tries += 1) {
                if (action === 'build-for-testing' && last.result.exitCode === 70 && last.refusedScheme) {
                    options.log('[language] the scheme cannot be built for testing: the build goes on with the Build action');
                    action = 'build';
                    switched = true;
                } else if (!skipPackageUpdates && last.result.exitCode === 74) {
                    options.log('[language] the packages could not be fetched: the build tries once more without updating them');
                    skipPackageUpdates = true;
                } else {
                    break;
                }
                try {
                    // Each try is read on its own: its error lines, and whether xcodebuild refused it.
                    reader?.nextTry?.();
                } catch {
                    // What reads the output never keeps a build from going on.
                }
                last = await once(command.commandLineFor(action, skipPackageUpdates));
            }
            // Kept only once the other action got somewhere: a refusal of both says nothing about testing.
            if (switched && !last.result.stopped && (last.compiled || last.result.exitCode === 0)) {
                buildOnly.add(command.scheme);
            }
            return { result: last.result, compiled: last.compiled, refused: last.refused };
        };
        entry.done = Promise.resolve().then(attempt).then(async ({ result, compiled, refused }) => {
            if (command.registeredApps) {
                // Whether the build ran to its end or was stopped: what it registered is not to be the copy the system opens.
                await takeOutRegistered(command.registeredApps);
            }
            if (running === entry) {
                running = undefined;
            }
            const took = seconds(Date.now() - startedAt);
            let read: ReturnType<BuildOutput['ended']> | undefined;
            try {
                read = reader?.ended({ stopped: result.stopped, exitCode: result.exitCode, compiled, refused });
            } catch {
                read = undefined;
            }
            if (result.stopped) {
                // What it was started for is still to do.
                changedOutside = true;
                if (lastCompleted !== command.commandLine) {
                    // It left the folder between two commands' outputs, current for neither.
                    changes += 1;
                }
                options.log(`[language] background build stopped after ${took}: ${entry.stopReason ?? 'it was stopped'}${read ? `; ${read.driverLines} driver line(s) read` : ''}`);
                return;
            }
            if (compiled || result.exitCode === 0) {
                // From here a request is answered at once, in this window and the next.
                triedInVain.delete(command.commandLine);
                try {
                    stamps.leave(command.stamp);
                } catch (error) {
                    options.log(`[language] the build's stamp could not be written: ${(error as { message?: string }).message || String(error)}`);
                }
            } else {
                // No request waits for this command a second time in this window.
                triedInVain.add(command.commandLine);
            }
            const ownDoing = followUp && changes !== since && !changedOutside;
            builtAt.set(command.commandLine, ownDoing ? changes : since);
            lastCompleted = command.commandLine;
            lastEnded = { at: Date.now(), followUp, command: command.commandLine };
            // Its output is shown nowhere: a build that failed says why here.
            const failed = result.exitCode !== 0 && read && read.errors.length > 0 ? `: ${read.errors.join(' | ')}` : '';
            options.log(`[language] background build ended: exit ${result.exitCode ?? 'unknown'} after ${took}${failed}${ownDoing ? '; the workspace changed only while it ran, which is taken for the build\'s own doing' : ''}`);
            if (owed && !disposed) {
                options.lookAgain();
            }
            // The command changed while it ran with no request in between (the file in front is another scheme's):
            // the build owed to the command as it is now starts, as after a build of the user's. A stopped build
            // owes nothing here: whatever stopped it takes over.
            const now = disposed ? undefined : commandNow();
            if (now !== undefined && now !== command.commandLine) {
                owe();
            }
        }).then(undefined, (error) => {
            // Whatever went wrong in taking the build's end in: no build is held for running, and nobody waits for good.
            if (running === entry) {
                running = undefined;
            }
            options.log(`[language] the background build's end could not be taken in: ${(error as { message?: string }).message || String(error)}`);
        });
        return entry;
    };

    /**
     * Whether a build may start: the stored selection has been checked, Xcode is set up, and the selection is still
     * the one asked for. `changed` where only the last is not so: the build is then due for the selection as it is.
     * Takes a moment; never rejects.
     */
    const mayStart = async (command: BackgroundBuild): Promise<'yes' | 'no' | 'changed'> => {
        try {
            if (options.selectionChecked) {
                // No build for a simulator that the check is about to replace.
                await selectionIsChecked();
            }
            if (!(await options.firstLaunchComplete())) {
                return 'no';
            }
            return build()?.commandLine === command.commandLine ? 'yes' : 'changed';
        } catch (error) {
            options.log(`[language] whether to build in the background could not be asked: ${(error as { message?: string }).message || String(error)}`);
            return 'no';
        }
    };

    /** Starts the owed build once the check allows it; the state is read again after it, since it takes a while. */
    const startOwed = async (asked: BackgroundBuild, why: string): Promise<void> => {
        const may = await mayStart(asked);
        if (may === 'changed') {
            // The editor owed itself a build before the selection changed, and owes it still.
            owe();
            return;
        }
        if (may !== 'yes') {
            return;
        }
        const command = !disposed && !options.busy() && !isCurrent() && !running ? build() : undefined;
        if (command && command.commandLine === asked.commandLine) {
            start(command, true, why);
        }
    };

    /** Starts the build owed to the selection as it is now. */
    const owe = (): void => {
        const command = disposed || options.busy() || isCurrent() || running ? undefined : build();
        if (command) {
            // The user's builds go into a folder of their own, so the reason is the one a request would give.
            void startOwed(command, stamped(command) ? 'the build output is older than the workspace' : 'nothing is built yet');
        }
    };

    const settle = (): void => {
        releaseIdle(false);
        owe();
    };

    return {
        async prepare(): Promise<void> {
            requests += 1;
            // Each turn answers the request or waits for something to end, after which the state is looked at anew.
            for (let turn = 0; turn < MAX_TURNS && !disposed; turn += 1) {
                // Current while a build runs only where the selection came back to the one the output was built by,
                // with a build for another still under way: that build is stopped below, as of no use.
                if (isCurrent() && !runningNow()) {
                    return;
                }
                const asked = build();
                if (!asked) {
                    return;
                }
                const hasStamp = stamped(asked);
                // Nothing to wait for: an earlier build left its stamp, or this command's build already came to nothing here.
                const answersNow = hasStamp || triedInVain.has(asked.commandLine);
                if (options.busy()) {
                    if (answersNow) {
                        // What an earlier build left serves meanwhile; the owed build follows the user's.
                        return;
                    }
                    // Nothing is built yet: the editor's build comes after the user's, and the request waits for both.
                    await idle();
                    continue;
                }
                const current = runningNow();
                if (current) {
                    if (current.key !== asked.commandLine) {
                        // A build for another selection is of no use to this one.
                        current.stopReason = 'the selection changed';
                        current.controller.abort();
                        await current.done;
                        continue;
                    }
                    if (answersNow && current.owed) {
                        return;
                    }
                    await current.done;
                    continue;
                }
                if (answersNow) {
                    // Earlier output serves the editor meanwhile, or there is none to wait for: answer now, and run the
                    // check and the build beside the reply.
                    void startOwed(asked, hasStamp ? 'the build output is older than the workspace' : 'nothing is built yet');
                    return;
                }
                // Nothing is built yet: the request waits for the build, and so for the check before it.
                const may = await mayStart(asked);
                if (may === 'changed') {
                    // The selection changed while the check ran: the request waits for that selection's build.
                    continue;
                }
                if (may !== 'yes') {
                    return;
                }
                // Looked at again, in the step that starts a build: the check took a moment.
                if (disposed || options.busy() || isCurrent() || runningNow()) {
                    continue;
                }
                await start(asked, false, 'nothing is built yet').done;
            }
        },
        get requests(): number {
            return requests;
        },
        get current(): boolean {
            return isCurrent() && !running;
        },
        currentFor(commandLine: string): boolean {
            return builtAt.get(commandLine) === changes && running?.key !== commandLine;
        },
        get building(): boolean {
            return running !== undefined;
        },
        changed(watched = false): void {
            // Whether the last completed build's output was as new as the changes, before this one is counted.
            const wasCurrent = lastEnded !== undefined && builtAt.get(lastEnded.command) === changes;
            changes += 1;
            if (!watched) {
                changedOutside = true;
                return;
            }
            if (running) {
                // A file changed while a build runs: what that means is decided when the build ends.
                return;
            }
            if (lastEnded && Date.now() - lastEnded.at < lateReportMs) {
                // Reported late: the file changed while the build that just ended ran, and counts as that. After a
                // follow-up build it is the build's own doing, like the changes that build saw while it ran.
                if (lastEnded.followUp && wasCurrent) {
                    builtAt.set(lastEnded.command, changes);
                }
                return;
            }
            changedOutside = true;
        },
        userStarting(): Promise<void> {
            const current = running;
            if (!current) {
                return Promise.resolve();
            }
            current.stopReason = 'your build starts';
            current.controller.abort();
            return current.done;
        },
        userEnded(): void {
            if (disposed) {
                return;
            }
            // The user's builds go into a folder of their own: nothing of the editor's changed by them.
            settle();
        },
        settle,
        async dispose(): Promise<void> {
            disposed = true;
            releaseIdle(true);
            endSelectionWait();
            const current = running;
            if (current) {
                current.stopReason = 'the language support stops';
                current.controller.abort();
                await current.done;
            }
            // The second look that is still to come is taken now: nothing runs after the stop.
            const later = registeredLater;
            if (later) {
                registeredLater = undefined;
                clearTimeout(later.timer);
                await takeOut(later.record);
            }
        }
    };
}
