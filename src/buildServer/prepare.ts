// No vscode import: scripts/prepare-check.js runs this in plain Node.
import { spawn } from 'child_process';
import * as fs from 'fs';

import type { UserActivityKind } from '../utils/userActivity';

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
 * Runs a build's command line the way the tasks run theirs (`/bin/zsh -c`, a process group of its own). What it
 * prints goes to `onOutput` as it arrives, and is dropped without one. Aborting the signal stops it as a task is
 * stopped: SIGTERM to the group, SIGKILL half a second later. Resolves only once the process is gone, so whoever
 * stopped it may start a build of their own.
 */
export function runBackgroundBuild(commandLine: string, cwd: string, signal: AbortSignal, onOutput?: (bytes: Buffer) => void): Promise<BackgroundBuildResult> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve({ exitCode: null, stopped: true });
            return;
        }
        const child = spawn('/bin/zsh', ['-c', commandLine], { cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
            signalGroup('SIGTERM');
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

/** What reads one build's output. */
export interface BuildOutput {
    write(bytes: Buffer): void;
    /** The build has ended: the first lines of its output that named an error, and how many driver lines it printed. */
    ended(): { errors: readonly string[]; driverLines: number };
}

/** The build to run in the background now. */
export interface BackgroundBuild {
    commandLine: string;
    /** Which of the Build button's two actions it runs. */
    action: 'build' | 'build-for-testing';
    /** Where its products go: an entry there is output of an earlier build, to use until this one has ended. */
    productsFolder: string;
}

export interface PrepareOptions {
    /** The build for the stored selection; nothing when there is none to run (no selection, My Mac, a device). */
    build(): BackgroundBuild | undefined;
    /** The build's working directory: the workspace folder. */
    cwd: string;
    /** Whether something of the user's builds into the output or runs from it right now. */
    busy(): boolean;
    /** Whether Xcode is set up; no build can run before that. */
    firstLaunchComplete(): Promise<boolean>;
    /**
     * Whether this build may start now, where its destination sets conditions (My Mac and a device: something of the
     * user's built and signed there, a device whose development services are usable). Asked after the first-launch
     * check; it can take seconds, so a request that has output to use is answered before it. Without it, yes.
     */
    allowed?: (build: BackgroundBuild) => Promise<boolean>;
    /** A build no request waited for ended, or one of the user's did: open files are to look at the output again. */
    lookAgain(): void;
    log(message: string): void;
    /** Asked when a build starts: reads what that build prints. */
    output?: () => BuildOutput;
    /** In place of `runBackgroundBuild`, for the check. */
    run?: (commandLine: string, cwd: string, signal: AbortSignal, onOutput?: (bytes: Buffer) => void) => Promise<BackgroundBuildResult>;
    /** In place of a look into the products folder, for the check. */
    hasOutput?: (productsFolder: string) => boolean;
    /** In place of the time a late report gets, for the check. */
    lateReportMs?: number;
}

export interface Prepare {
    /**
     * What one prepare request of SourceKit-LSP waits for. Answered at once while something of the user's is under
     * way, while the output is current, when there is no build to run, and when output of an earlier build exists:
     * what a start depends on (Xcode set up, the destination's conditions) is then asked beside the reply, and an
     * owed build brings the output up to date, after which open files look again. Only with nothing built yet does
     * the request wait: for those checks and for the build. Never rejects.
     */
    prepare(): Promise<void>;
    /** How many prepare requests there have been. */
    readonly requests: number;
    /**
     * Something a build reads changed. `watched` says the editor's file watcher reported it: such a report comes
     * about 150 ms after the write, and a write can be the build's own. A change that is not watched (another translation,
     * another selection) is never taken for a build's doing.
     */
    changed(watched?: boolean): void;
    /** Something of the user's is about to start: a running build is stopped, and `ready` resolves once its process is gone. */
    userStarting(): { ready: Promise<void>; token: number };
    /** It ended; `token` is what `userStarting` gave, missing for one that began before this coordinator. */
    userEnded(kind: UserActivityKind, token: number | undefined, ranToItsEnd: boolean): void;
    /** Looks whether a build is owed now that less of the user's may be under way; a debug session's end asks this. */
    settle(): void;
    /** Stops a running build; resolves once its process is gone. Requests are answered at once from then on. */
    dispose(): Promise<void>;
}

interface Running {
    /** Whether no request waits for it: open files look again when it ends. */
    owed: boolean;
    controller: AbortController;
    /** Why it was stopped, for the log. */
    stopReason?: string;
    /** Resolves when the build has ended and the coordinator's state says so. Never rejects. */
    done: Promise<void>;
}

function hasEntries(folder: string): boolean {
    try {
        return fs.readdirSync(folder).length > 0;
    } catch {
        return false;
    }
}

const seconds = (milliseconds: number): string => `${(milliseconds / 1000).toFixed(1)} s`;

/**
 * Decides when VSXcode builds in the background and what a prepare request waits for. The build output is current
 * while no change has been counted since the last completed build started. A build starts for a prepare request, or
 * once when the user's activity ends with the output not current; never beside anything of the user's.
 */
export function createPrepare(options: PrepareOptions): Prepare {
    const run = options.run ?? runBackgroundBuild;
    const hasOutput = options.hasOutput ?? hasEntries;
    const lateReportMs = options.lateReportMs ?? LATE_REPORT_MS;

    let changes = 0;
    /** The count of changes the output is as new as; undefined before anything made it current. */
    let builtAt: number | undefined;
    /** Whether, since the last build started, a change came that no build can have made: one while none ran, or one not watched. */
    let changedOutside = false;
    /** The last build that completed: when, and whether it was a follow-up. A change reported just after it is its own. */
    let lastEnded: { at: number; followUp: boolean } | undefined;
    let running: Running | undefined;
    let requests = 0;
    let disposed = false;

    const isCurrent = (): boolean => builtAt === changes;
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

    const start = (command: BackgroundBuild, owed: boolean, why: string): Running => {
        const since = changes;
        // A build made only for files that changed while the build before it ran: when this one sees such changes
        // only while it runs as well, the build itself is what changes the workspace, and building again would never end.
        const followUp = builtAt !== undefined && !changedOutside;
        changedOutside = false;
        const controller = new AbortController();
        const startedAt = Date.now();
        options.log(`[language] background build started: ${why}`);
        const entry: Running = { owed, controller, done: Promise.resolve() };
        // Before the build starts: whatever changes from here on changes while it runs.
        running = entry;
        // What reads the output never keeps a build from starting or its end from being taken in.
        let output: BuildOutput | undefined;
        try {
            output = options.output?.();
        } catch {
            output = undefined;
        }
        const reader = output;
        entry.done = Promise.resolve().then(() => run(command.commandLine, options.cwd, controller.signal, reader && ((bytes) => reader.write(bytes)))).then(
            (result) => result,
            (error): BackgroundBuildResult => {
                options.log(`[language] background build could not run: ${(error as { message?: string }).message || String(error)}`);
                return { exitCode: null, stopped: false };
            }
        ).then((result) => {
            if (running === entry) {
                running = undefined;
            }
            const took = seconds(Date.now() - startedAt);
            let read: ReturnType<BuildOutput['ended']> | undefined;
            try {
                read = reader?.ended();
            } catch {
                read = undefined;
            }
            if (result.stopped) {
                // What it was started for is still to do.
                changedOutside = true;
                options.log(`[language] background build stopped after ${took}: ${entry.stopReason ?? 'it was stopped'}${read ? `; ${read.driverLines} driver line(s) read` : ''}`);
                return;
            }
            const ownDoing = followUp && changes !== since && !changedOutside;
            builtAt = ownDoing ? changes : since;
            lastEnded = { at: Date.now(), followUp };
            // Its output is shown nowhere: a build that failed says why here.
            const why = result.exitCode !== 0 && read && read.errors.length > 0 ? `: ${read.errors.join(' | ')}` : '';
            options.log(`[language] background build ended: exit ${result.exitCode ?? 'unknown'} after ${took}${why}${ownDoing ? '; the workspace changed only while it ran, which is taken for the build\'s own doing' : ''}`);
            if (owed && !disposed) {
                options.lookAgain();
            }
        });
        return entry;
    };

    /** Whether a build may start: Xcode is set up, and the destination's conditions hold. Takes a moment, or seconds; never rejects. */
    const mayStart = async (command: BackgroundBuild): Promise<boolean> => {
        try {
            if (!(await options.firstLaunchComplete())) {
                return false;
            }
            // Asked only for this command's selection, so an answer always belongs to the command it lets start.
            if (build()?.commandLine !== command.commandLine) {
                return false;
            }
            return options.allowed ? await options.allowed(command) : true;
        } catch (error) {
            options.log(`[language] whether to build in the background could not be asked: ${(error as { message?: string }).message || String(error)}`);
            return false;
        }
    };

    /** Starts the owed build once the checks allow it; the state is read again after them, since they take a while. */
    const startOwed = async (asked: BackgroundBuild, why: string): Promise<void> => {
        if (!(await mayStart(asked))) {
            return;
        }
        const command = !disposed && !options.busy() && !isCurrent() && !running ? build() : undefined;
        if (command && command.commandLine === asked.commandLine) {
            start(command, true, why);
        }
    };

    const settle = (): void => {
        const command = disposed || options.busy() || isCurrent() || running ? undefined : build();
        if (command) {
            void startOwed(command, 'your build or run ended and the workspace changed meanwhile');
        }
    };

    return {
        async prepare(): Promise<void> {
            requests += 1;
            const asked = disposed || options.busy() || isCurrent() ? undefined : build();
            if (!asked) {
                return;
            }
            if (running) {
                if (!running.owed) {
                    await running.done;
                }
                return;
            }
            if (hasOutput(asked.productsFolder)) {
                // Earlier output serves the editor meanwhile: answer now, and run the checks beside the reply.
                void startOwed(asked, 'the build output is older than the workspace');
                return;
            }
            // Nothing is built yet: the request waits for the build, and so for the checks before it.
            if (!(await mayStart(asked))) {
                return;
            }
            // Looked at again, in the step that starts a build: the checks took a moment.
            const command = !disposed && !options.busy() && !isCurrent() ? build() : undefined;
            if (!command || command.commandLine !== asked.commandLine) {
                return;
            }
            // Another request may have started the build while this one asked.
            const begun = runningNow();
            if (begun) {
                if (!begun.owed) {
                    await begun.done;
                }
                return;
            }
            await start(command, false, 'nothing is built yet').done;
        },
        get requests(): number {
            return requests;
        },
        changed(watched = false): void {
            const wasCurrent = isCurrent();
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
                    builtAt = changes;
                }
                return;
            }
            changedOutside = true;
        },
        userStarting(): { ready: Promise<void>; token: number } {
            const token = changes;
            const current = running;
            if (!current) {
                return { ready: Promise.resolve(), token };
            }
            current.stopReason = 'your build or run starts';
            current.controller.abort();
            return { ready: current.done, token };
        },
        userEnded(kind: UserActivityKind, token: number | undefined, ranToItsEnd: boolean): void {
            if (disposed) {
                return;
            }
            if (kind !== 'use') {
                // The Build button's own build, with nothing changed since it began, did what a background build would do.
                if (ranToItsEnd && token === changes && build()?.action === kind) {
                    builtAt = changes;
                }
                options.lookAgain();
            }
            settle();
        },
        settle,
        async dispose(): Promise<void> {
            disposed = true;
            const current = running;
            if (current) {
                current.stopReason = 'the language support stops';
                current.controller.abort();
                await current.done;
            }
        }
    };
}
