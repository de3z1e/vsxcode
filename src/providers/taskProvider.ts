import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BuildTaskConfig } from '../types/interfaces';
import { buildCommandLine, buildForTestingCommandLine, buildInstallCommandLine, runAndDebugCommandLine, debugConsoleCommandLine, testCommandLine, testingViewCommandLine } from '../generators/buildTasks';
import { currentXcodeToolchain, resultStreamMeasured } from '../utils/xcodeToolchain';
import type { XcodeToolchain } from '../utils/xcodeToolchain';
import { buildConfigurationOf, builtAppPath, DEFAULT_BUILD_CONFIGURATION, derivedDataWorkspacePath, getDestinationType, testResultBundlePath } from '../utils/destination';
import { writeWorkspaceMarker } from '../utils/coreDataCodegen';
import { resolveBundleIdForLaunch } from '../utils/bundleId';
import { resolveProjectFile } from '../utils/projectFile';
import { formatXcodeVersion, resolveLaunchOutcome, runDestinationFromConfig, startRun, stripAnsi, stripLaunchTimestamp, tryCreateTransientResultBundlePath } from '../utils/runRecords';
import type { BuildRunAction, BuildRunRecord, DapAttachEndState, RunMetadataUpdate, RunRecordSession } from '../utils/runRecords';
import { ResultStreamReader, RunResults } from '../utils/testResultStream';
import type { UserActivity, UserActivityBracket } from '../utils/userActivity';
import { toolError } from '../agent/tools';
import type { BuildToolResult } from '../agent/tools';
import type { AgentBuildRequest } from '../agent/windowBridge';

export const TASK_TYPE = 'xcode-build';
const TASK_SOURCE = 'xcode';
const STREAM_POLL_MS = 250;
const ATTACH_SETTLE_TIMEOUT_MS = 500;
const TEST_STREAM_PREFIX = 'vsxcode-test-stream-';
// Exact launch confirmation lines printed by CoreDevice's `devicectl device process launch --console`.
const DEVICECTL_LAUNCHED_RE = /^(?:Launched application with .+ bundle identifier\.|Waiting for the application to terminate\b)/;
let testResultBundleSeq = 0;

// Colorize xcodebuild output: red errors, yellow warnings, green success
const BUILD_COLORS: [RegExp, string][] = [
    [/^(.*error:.*)$/gm, '\x1b[31m$1\x1b[0m'],
    [/^(.*ERROR:.*)$/gm, '\x1b[31m$1\x1b[0m'],
    [/^(.*warning:.*)$/gm, '\x1b[33m$1\x1b[0m'],
    [/^(.*WARNING:.*)$/gm, '\x1b[33m$1\x1b[0m'],
    [/^(.*BUILD FAILED.*)$/gm, '\x1b[31m$1\x1b[0m'],
    [/^(.*BUILD SUCCEEDED.*)$/gm, '\x1b[32m$1\x1b[0m'],
    [/^(.*TEST EXECUTE FAILED.*)$/gm, '\x1b[31m$1\x1b[0m'],
    [/^(.*TEST EXECUTE SUCCEEDED.*)$/gm, '\x1b[32m$1\x1b[0m'],
    [/^(.*Test Suite .* passed.*)$/gm, '\x1b[32m$1\x1b[0m'],
    [/^(.*Test Suite .* failed.*)$/gm, '\x1b[31m$1\x1b[0m'],
    [/^(.*failures\).*)$/gm, '\x1b[31m$1\x1b[0m'],
];

/** Defined in package.json as the Swift extension's `$swiftc` word for word, so builds report alike without that extension. */
const BUILD_PROBLEM_MATCHER = '$vsxcode-swiftc';

function colorizeBuildOutput(text: string): string {
    for (const [pattern, replacement] of BUILD_COLORS) {
        text = text.replace(pattern, replacement);
    }
    return text;
}

export interface TaskTerminalCloseInfo {
    cancelled: boolean;
    signal?: NodeJS.Signals | null;
}

interface TaskTerminalOptions {
    colorize?: boolean;
    /** Where the task's process is counted as a build of the user's. */
    activity?: UserActivity;
    /** Raw uncolorized stdout/stderr chunks received from the child process. */
    onOutput?: (rawChunk: string) => void;
    /** Called synchronously in `close()` before sending SIGTERM so callers can mark stop state before child teardown signals race in. */
    onBeforeClose?: () => void;
    /** Called once on terminal exit; if a Promise is returned, closeEmitter fires after it settles. */
    onClose?: (exitCode: number, info: TaskTerminalCloseInfo) => void | Promise<void>;
}

/** Exported for test scripts. */
export class TaskTerminal implements vscode.Pseudoterminal {
    private writeEmitter = new vscode.EventEmitter<string>();
    private closeEmitter = new vscode.EventEmitter<number | void>();
    onDidWrite = this.writeEmitter.event;
    onDidClose = this.closeEmitter.event;

    private process?: cp.ChildProcess;
    /** Set by `close()`: a terminal closed while it waited to start never starts its process. */
    private closed = false;
    private killed = false;
    /** Set on user-initiated stop: silences non-zero child exit codes and marks `onClose` cancelled. */
    private stopping = false;
    /** Silences non-zero child exit codes on VS Code's terminal without marking `onClose` cancelled. */
    private exitSilenced = false;
    private killTimer?: NodeJS.Timeout;
    private settled = false;
    private opened = false;

    constructor(
        private commandLine: string,
        private cwd: string,
        private options?: TaskTerminalOptions,
    ) {}

    get wasOpened(): boolean {
        return this.opened;
    }

    open(): void {
        this.opened = true;
        if (this.closed || this.killed || this.stopping) {
            this.finish(0, { cancelled: true });
            return;
        }
        const bracket = this.options?.activity?.begin();
        if (bracket?.ready) {
            // In-memory mode: a background build goes out of the way first.
            void bracket.ready.then(() => this.start(bracket)).then(undefined, () => {
                // No process was started: the activity ends, and the task as one whose process failed.
                this.finish(1, { cancelled: this.closed || this.killed || this.stopping }, bracket);
            });
        } else {
            try {
                this.start(bracket);
            } catch (error) {
                this.finish(1, { cancelled: this.closed || this.killed || this.stopping }, bracket);
                throw error;
            }
        }
    }

    private finish(reportedExitCode: number, info: TaskTerminalCloseInfo, bracket?: UserActivityBracket): void {
        if (this.settled) {
            return;
        }
        this.settled = true;
        if (this.killTimer) {
            clearTimeout(this.killTimer);
            this.killTimer = undefined;
        }
        bracket?.end();
        const fireClose = (): void => {
            this.closeEmitter.fire((this.stopping || this.exitSilenced) ? 0 : reportedExitCode);
        };
        const onClose = this.options?.onClose;
        if (!onClose) {
            fireClose();
            return;
        }
        let result: void | Promise<void>;
        try {
            result = onClose(reportedExitCode, info);
        } catch {
            fireClose();
            return;
        }
        if (result && typeof (result as PromiseLike<void>).then === 'function') {
            void Promise.resolve(result)
                .catch(() => {})
                .finally(fireClose);
        } else {
            fireClose();
        }
    }

    private start(bracket: UserActivityBracket | undefined): void {
        if (this.closed || this.killed || this.stopping) {
            // As a killed process reports.
            this.finish(0, { cancelled: true }, bracket);
            return;
        }
        this.process = cp.spawn('/bin/zsh', ['-c', this.commandLine], {
            cwd: this.cwd,
            env: process.env,
            detached: true,
        });

        const handleData = (data: Buffer) => {
            const raw = data.toString();
            this.options?.onOutput?.(raw);
            let text = raw.replace(/\r?\n/g, '\r\n');
            if (this.options?.colorize) {
                text = colorizeBuildOutput(text);
            }
            this.writeEmitter.fire(text);
        };

        this.process.stdout?.on('data', handleData);
        this.process.stderr?.on('data', handleData);

        // Settles once: a process that cannot start emits 'error' then 'close', and an unheard 'error' throws before 'close'.
        this.process.on('error', (error) => {
            const message = `VSXcode could not start the task's process in ${this.cwd}: ${error.message}`;
            this.options?.onOutput?.(`${message}\n`);
            this.writeEmitter.fire(`${message}\r\n`);
            this.finish(1, { cancelled: this.closed || this.killed || this.stopping }, bracket);
        });
        this.process.on('close', (code, signal) => {
            const userCancelled = this.closed || this.killed || this.stopping;
            const exitCode = userCancelled && signal === 'SIGTERM' ? 0 : (code ?? 1);
            this.finish(exitCode, { cancelled: userCancelled, signal }, bracket);
        });
    }

    markStopping(): void {
        this.stopping = true;
    }

    silenceExit(): void {
        this.exitSilenced = true;
    }

    killProcess(options?: { userCancelled?: boolean }): void {
        if (options?.userCancelled === false) {
            this.exitSilenced = true;
        } else {
            this.killed = true;
        }
        if (!this.settled && this.process?.pid) {
            try { process.kill(-this.process.pid, 'SIGTERM'); } catch { /* already exited */ }
            // SIGKILL fallback: simctl --console-pty busy-loops when the simulator
            // dies and ignores SIGTERM, so force-kill after a short grace period.
            const pid = this.process.pid;
            if (this.killTimer) { clearTimeout(this.killTimer); }
            this.killTimer = setTimeout(() => {
                if (!this.settled) {
                    try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
                }
            }, 500);
            this.killTimer.unref();
        }
    }

    /** Terminates the detached child process group and waits (up to `timeoutMs`) for it to exit before cleanup deletes temp files. */
    killAndWait(timeoutMs = 1500): Promise<void> {
        this.stopping = true;
        const proc = this.process;
        if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
            this.killed = true;
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            let done = false;
            const settle = (): void => {
                if (done) { return; }
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(settle, timeoutMs);
            timer.unref();
            proc.once('close', settle);
            proc.once('error', settle);
            this.killProcess();
        });
    }

    write(text: string): void {
        this.writeEmitter.fire(text);
    }

    close(): void {
        this.closed = true;
        this.options?.onBeforeClose?.();
        this.killProcess();
    }
}

export interface ActiveLaunchAttachHandle {
    /** Arms the settle barrier once a debug session attaches so `onClose` waits briefly for DAP exit/termination. */
    arm(): void;
    isCurrent(): boolean;
    /** True only after a newer launch task has started (stays false when this launch's own console tab was merely closed). */
    isSuperseded(): boolean;
    markRunning(): void;
    setPid(pid: number): void;
    /** Silences non-zero shell pipeline exit codes on VS Code's task terminal without marking the Run Record user-stopped. */
    markTerminalStopping(): void;
    killConsoleProcess(): void;
    markUserStop(): void;
    markAttachFailed(reason?: string): void;
    markCrashed(reason: string): void;
    markExited(exitCode: number): void;
    markSessionEnded(state: DapAttachEndState): void;
}

interface ActiveLaunchHandle {
    generation: number;
    terminal: TaskTerminal;
    session: RunRecordSession;
    running: boolean;
    crashReason?: string;
    dapExitCode?: number;
    forcedFailed: boolean;
    stopping: boolean;
    unexpectedTermination: boolean;
    attachSettled?: Promise<void>;
    resolveAttachSettled?: () => void;
}

export class XcodeBuildTaskProvider implements vscode.TaskProvider {
    private activeConsoleTerminal?: TaskTerminal;
    private activeLaunch?: ActiveLaunchHandle;
    private launchGeneration = 0;
    private readonly activeRunCleanups = new Set<() => Promise<void>>();
    private cancelEpoch = 0;
    private activeAgentBuildCount = 0;
    private agentBuildChain: Promise<void> = Promise.resolve();

    constructor(
        private workspaceState: vscode.Memento,
        private userActivity?: UserActivity,
        private log: (message: string) => void = () => {},
        private isBuildOrTestBusy?: () => boolean
    ) {}

    /** Writes `workspace.json` before xcodebuild creates a scheme folder under the workspace's DerivedData tree; non-fatal. */
    private async markDerivedDataWorkspace(cwd: string): Promise<void> {
        await writeWorkspaceMarker(derivedDataWorkspacePath(cwd), cwd).catch((error) => {
            const message = (error as { message?: string }).message || String(error);
            this.log(`[derived-data] could not write workspace marker: ${message}`);
        });
    }

    /** Kill the Run and Debug process (task completes, terminal stays open). */
    killConsoleProcess(): void {
        this.activeConsoleTerminal?.killProcess();
    }

    /** Write text to the active console terminal. */
    writeToConsole(text: string): void {
        this.activeConsoleTerminal?.write(text);
    }

    updateActiveLaunch(update: RunMetadataUpdate): void {
        this.activeLaunch?.session.updateMetadata(update);
    }

    attachActiveLaunch(): ActiveLaunchAttachHandle | undefined {
        const entry = this.activeLaunch;
        if (!entry) {
            return undefined;
        }
        return {
            arm: () => {
                if (!entry.attachSettled) {
                    entry.attachSettled = new Promise<void>((resolve) => {
                        entry.resolveAttachSettled = resolve;
                    });
                }
            },
            isCurrent: () => this.activeLaunch === entry,
            isSuperseded: () => this.launchGeneration !== entry.generation,
            markRunning: () => {
                if (entry.stopping) {
                    return;
                }
                entry.running = true;
            },
            setPid: (pid: number) => {
                entry.session.updateMetadata({ pid });
            },
            markTerminalStopping: () => {
                entry.terminal.silenceExit();
            },
            killConsoleProcess: () => {
                entry.terminal.killProcess({ userCancelled: false });
            },
            markUserStop: () => {
                entry.stopping = true;
                entry.terminal.markStopping();
            },
            markAttachFailed: (reason?: string) => {
                if (entry.stopping) {
                    return;
                }
                entry.forcedFailed = true;
                if (reason) {
                    entry.session.appendLog(`lldb-dap attach failed: ${reason}\n`);
                }
            },
            markCrashed: (reason: string) => {
                if (entry.stopping || entry.crashReason !== undefined) {
                    return;
                }
                entry.crashReason = reason;
                entry.session.updateMetadata({ crashReason: reason });
            },
            markExited: (exitCode: number) => {
                if (!entry.stopping) {
                    entry.dapExitCode = exitCode;
                }
            },
            markSessionEnded: ({ userStopped, attachFailed, dapExitCode, crashReason }: DapAttachEndState) => {
                if (attachFailed && !entry.stopping) {
                    entry.forcedFailed = true;
                } else if (!userStopped && !entry.stopping && dapExitCode !== 0 && !crashReason && !entry.crashReason) {
                    entry.unexpectedTermination = true;
                }
                entry.resolveAttachSettled?.();
            },
        };
    }

    /** Mark user-initiated stop before termination so a clean running session ends as passed (or pre-running as cancelled). */
    markActiveLaunchStopping(): void {
        if (!this.activeLaunch) { return; }
        this.activeLaunch.stopping = true;
        this.activeLaunch.terminal.markStopping();
    }

    /** Must be called before terminating the console task so exit records failure instead of cancellation. */
    markActiveLaunchFailed(exitCode?: number): void {
        if (!this.activeLaunch || this.activeLaunch.stopping) { return; }
        this.activeLaunch.forcedFailed = true;
        if (exitCode !== undefined && this.activeLaunch.dapExitCode === undefined) {
            this.activeLaunch.dapExitCode = exitCode;
        }
    }

    async cancelActiveRuns(): Promise<void> {
        this.cancelEpoch += 1;
        const cleanups = [...this.activeRunCleanups];
        this.activeRunCleanups.clear();
        await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
    }

    private createRecordedBuildTerminal(
        config: BuildTaskConfig,
        cwd: string,
        action: BuildRunAction,
        configuration: string,
        buildCommand: (resultBundlePath: string | undefined, toolchain: XcodeToolchain) => string,
        hooks?: {
            onFinished?: (record: BuildRunRecord) => void;
            onTerminalCreated?: (terminal: TaskTerminal, cleanup: () => Promise<void>) => void;
        }
    ): TaskTerminal {
        const toolchain = currentXcodeToolchain();
        const useBundle = !(action === 'build-install' && getDestinationType(config) === 'mac');
        const transientBundle = useBundle ? tryCreateTransientResultBundlePath(this.log) : undefined;
        const session = startRun({
            kind: 'build',
            buildAction: action,
            workspacePath: cwd,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration,
            destination: runDestinationFromConfig(config),
            devBundleId: config.devBundleId === true,
            xcodeVersion: formatXcodeVersion(toolchain),
            log: this.log,
        });
        let terminal!: TaskTerminal;
        let notified = false;
        let cleanupPromise: Promise<void> | undefined;
        let closeFinishPromise: Promise<void> | undefined;
        const notifyOnce = (record: BuildRunRecord): void => {
            if (notified) { return; }
            notified = true;
            hooks?.onFinished?.(record);
        };
        const cleanup = (): Promise<void> => {
            if (cleanupPromise) { return cleanupPromise; }
            cleanupPromise = (async () => {
                try {
                    await terminal.killAndWait();
                    if (closeFinishPromise) {
                        await closeFinishPromise;
                    } else {
                        const record = await session.finish({
                            status: 'cancelled',
                            exitCode: 0,
                            resultBundlePath: transientBundle,
                        });
                        notifyOnce(record as BuildRunRecord);
                    }
                } finally {
                    this.activeRunCleanups.delete(cleanup);
                }
            })();
            return cleanupPromise;
        };
        this.activeRunCleanups.add(cleanup);
        terminal = new TaskTerminal(buildCommand(transientBundle, toolchain), cwd, {
            colorize: true,
            activity: this.userActivity,
            onOutput: (chunk) => session.appendLog(chunk),
            onClose: async (exitCode, info) => {
                const finishWork = (async () => {
                    const status = info.cancelled ? 'cancelled' : (exitCode === 0 ? 'passed' : 'failed');
                    const record = await session.finish({ status, exitCode, resultBundlePath: transientBundle });
                    notifyOnce(record as BuildRunRecord);
                })();
                closeFinishPromise = finishWork;
                try {
                    await finishWork;
                } finally {
                    this.activeRunCleanups.delete(cleanup);
                }
            },
        });
        hooks?.onTerminalCreated?.(terminal, cleanup);
        return terminal;
    }

    private createImmediateCloseTerminal(): vscode.Pseudoterminal {
        const writeEmitter = new vscode.EventEmitter<string>();
        const closeEmitter = new vscode.EventEmitter<number | void>();
        return {
            onDidWrite: writeEmitter.event,
            onDidClose: closeEmitter.event,
            open: () => { closeEmitter.fire(0); },
            close: () => {}
        };
    }

    async runAgentBuild(request: AgentBuildRequest, signal?: AbortSignal): Promise<BuildToolResult> {
        const startEpoch = this.cancelEpoch;
        const isEpochCancelled = (): boolean => this.cancelEpoch !== startEpoch;
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Build request was cancelled before starting');
        }
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            return toolError('PROJECT_NOT_FOUND', 'No workspace folder is open in VS Code');
        }
        const cwd = folder.uri.fsPath;
        const busyNow = (): boolean => this.activeAgentBuildCount > 0 || (this.isBuildOrTestBusy?.() === true);

        if (!request.waitIfBusy && busyNow()) {
            return toolError('BUSY', 'A build or test run is already active in this VS Code window');
        }

        // Reserve a FIFO slot on agentBuildChain so concurrent agent builds never race on DerivedData.
        let releaseSlot!: () => void;
        const mySlot = new Promise<void>((resolve) => { releaseSlot = resolve; });
        const previous = this.agentBuildChain;
        this.agentBuildChain = previous.then(() => mySlot);
        let slotReleased = false;
        const releaseOnce = (): void => {
            if (slotReleased) { return; }
            slotReleased = true;
            releaseSlot();
        };

        let countedActive = false;
        if (!request.waitIfBusy) {
            this.activeAgentBuildCount += 1;
            countedActive = true;
        }

        let waitAborted = false;
        let triggerWaitAbort!: () => void;
        const waitAbortPromise = new Promise<void>((resolve) => { triggerWaitAbort = resolve; });
        const onWaitSignalAbort = (): void => {
            waitAborted = true;
            triggerWaitAbort();
        };
        const waitCleanup = async (): Promise<void> => {
            waitAborted = true;
            triggerWaitAbort();
        };

        try {
            if (request.waitIfBusy) {
                signal?.addEventListener('abort', onWaitSignalAbort, { once: true });
                this.activeRunCleanups.add(waitCleanup);
                try {
                    await Promise.race([previous, waitAbortPromise]);
                    if (waitAborted || signal?.aborted || isEpochCancelled()) {
                        return toolError('CANCELLED', 'Build request was cancelled while waiting for active run');
                    }
                    while (busyNow()) {
                        let pollTimer: NodeJS.Timeout | undefined;
                        await Promise.race([
                            new Promise<void>((resolve) => {
                                pollTimer = setTimeout(resolve, 200);
                            }),
                            waitAbortPromise
                        ]);
                        if (pollTimer) { clearTimeout(pollTimer); }
                        if (waitAborted || signal?.aborted || isEpochCancelled()) {
                            return toolError('CANCELLED', 'Build request was cancelled while waiting for active run');
                        }
                    }
                    this.activeAgentBuildCount += 1;
                    countedActive = true;
                } finally {
                    signal?.removeEventListener('abort', onWaitSignalAbort);
                    this.activeRunCleanups.delete(waitCleanup);
                }
            }

            if (signal?.aborted || isEpochCancelled()) {
                return toolError('CANCELLED', 'Build request was cancelled before starting');
            }

            const { config, forTesting, isTestTarget } = request;
            const action: 'build' | 'build-for-testing' = forTesting ? 'build-for-testing' : 'build';
            const configuration = forTesting ? DEFAULT_BUILD_CONFIGURATION : buildConfigurationOf(config);
            const taskName = forTesting ? 'Build for Testing [Agent]' : 'Build [Agent]';

            const buildResultFromRecord = (record: BuildRunRecord): BuildToolResult => {
                const status: 'passed' | 'failed' | 'cancelled' = record.status === 'running' ? 'cancelled' : record.status;
                return {
                    ok: true,
                    status,
                    action,
                    scheme: record.schemeName,
                    target: record.targetName,
                    configuration: record.configuration,
                    destination: record.destination,
                    durationMs: record.durationMs ?? 0,
                    exitCode: record.exitCode ?? (status === 'passed' || status === 'cancelled' ? 0 : 1),
                    errorCount: record.build.errorCount,
                    warningCount: record.build.warningCount,
                    errors: record.build.errors,
                    warnings: record.build.warnings,
                    recordPath: record.recordPath,
                    logPath: record.logPath,
                };
            };

            return await new Promise<BuildToolResult>((resolve) => {
                let settled = false;
                let runAborted = false;
                let execution: vscode.TaskExecution | undefined;
                let createdTerminal: TaskTerminal | undefined;
                let createdCleanup: (() => Promise<void>) | undefined;
                let runCleanupPromise: Promise<void> | undefined;
                let endTaskSub: vscode.Disposable | undefined;

                const isCancelled = (): boolean => Boolean(signal?.aborted) || runAborted || isEpochCancelled();

                const finish = (result: BuildToolResult): void => {
                    if (settled) { return; }
                    settled = true;
                    this.activeRunCleanups.delete(runCleanup);
                    signal?.removeEventListener('abort', onRunAbort);
                    endTaskSub?.dispose();
                    endTaskSub = undefined;
                    resolve(result);
                };

                const runCleanup = (): Promise<void> => {
                    runAborted = true;
                    if (runCleanupPromise) {
                        return runCleanupPromise;
                    }
                    runCleanupPromise = (async () => {
                        try { execution?.terminate(); } catch { /* ignore */ }
                        if (createdCleanup) {
                            await createdCleanup();
                            return;
                        }
                        finish(toolError('CANCELLED', 'Build request was cancelled before starting'));
                    })();
                    return runCleanupPromise;
                };

                const onRunAbort = (): void => {
                    if (settled) { return; }
                    void runCleanup();
                };

                this.activeRunCleanups.add(runCleanup);
                signal?.addEventListener('abort', onRunAbort, { once: true });

                const task = new vscode.Task(
                    { type: TASK_TYPE, task: 'build', dontTriggerTestDiscovery: true },
                    folder,
                    taskName,
                    TASK_SOURCE,
                    new vscode.CustomExecution(async () => {
                        if (settled || isCancelled()) {
                            finish(toolError('CANCELLED', 'Build request was cancelled before starting'));
                            return this.createImmediateCloseTerminal();
                        }
                        await this.markDerivedDataWorkspace(cwd);
                        if (settled || isCancelled()) {
                            finish(toolError('CANCELLED', 'Build request was cancelled before starting'));
                            return this.createImmediateCloseTerminal();
                        }
                        return this.createRecordedBuildTerminal(
                            config,
                            cwd,
                            action,
                            configuration,
                            (resultBundlePath, toolchain) => {
                                const headlessToolchain: XcodeToolchain = { ...toolchain, simulatorUI: null };
                                if (forTesting) {
                                    return testingViewCommandLine(
                                        config,
                                        cwd,
                                        {
                                            action: 'build-for-testing',
                                            include: isTestTarget ? [config.targetName] : [],
                                            exclude: [],
                                            resultBundlePath
                                        },
                                        headlessToolchain
                                    );
                                }
                                return buildCommandLine(
                                    config,
                                    cwd,
                                    resultBundlePath ? { resultBundlePath } : undefined
                                );
                            },
                            {
                                onTerminalCreated: (terminal, cleanup) => {
                                    createdTerminal = terminal;
                                    createdCleanup = cleanup;
                                    if (isCancelled() && !settled) {
                                        void runCleanup();
                                    }
                                },
                                onFinished: (record) => {
                                    finish(buildResultFromRecord(record));
                                }
                            }
                        );
                    }),
                    BUILD_PROBLEM_MATCHER
                );
                task.group = vscode.TaskGroup.Build;
                task.presentationOptions = {
                    reveal: vscode.TaskRevealKind.Always,
                    focus: false,
                    panel: vscode.TaskPanelKind.Dedicated,
                    clear: true
                };

                endTaskSub = vscode.tasks.onDidEndTask((event) => {
                    if (execution && event.execution !== execution) {
                        return;
                    }
                    if (!execution && event.execution.task !== task) {
                        return;
                    }
                    queueMicrotask(() => {
                        if (settled) { return; }
                        if (createdTerminal && !createdTerminal.wasOpened && createdCleanup) {
                            void createdCleanup();
                        } else if (!createdTerminal) {
                            finish(
                                isCancelled()
                                    ? toolError('CANCELLED', 'Build request was cancelled')
                                    : toolError('INTERNAL_ERROR', 'VS Code ended the build task before execution started')
                            );
                        }
                    });
                });

                Promise.resolve(vscode.tasks.executeTask(task)).then(
                    (exec) => {
                        execution = exec;
                        if (settled || isCancelled()) {
                            try { exec.terminate(); } catch { /* ignore */ }
                            if (!settled) {
                                void runCleanup();
                            }
                        }
                    },
                    (error) => {
                        finish(
                            isCancelled()
                                ? toolError('CANCELLED', 'Build request was cancelled')
                                : toolError(
                                    'INTERNAL_ERROR',
                                    `Failed to start VS Code build task: ${(error as Error)?.message || String(error)}`
                                )
                        );
                    }
                );
            });
        } finally {
            if (countedActive) {
                this.activeAgentBuildCount -= 1;
            }
            releaseOnce();
        }
    }

    private async createRecordedLaunchTerminal(
        config: BuildTaskConfig,
        cwd: string,
        commandLine: string,
        launchOptions?: { bundleId?: string; expectsDebuggerAttach?: boolean }
    ): Promise<TaskTerminal> {
        const toolchain = currentXcodeToolchain();
        let bundleId = launchOptions?.bundleId;
        if (!bundleId && getDestinationType(config) !== 'mac') {
            const projectRes = resolveProjectFile(path.join(cwd, config.projectFile));
            bundleId = await resolveBundleIdForLaunch({
                appPath: builtAppPath(config, cwd),
                pbxprojPath: 'error' in projectRes ? undefined : projectRes.path,
                targetName: config.targetName,
                configurationName: buildConfigurationOf(config),
                devBundleId: config.devBundleId,
            }).then((resolved) => resolved?.bundleId).catch(() => undefined);
        }
        const session = startRun({
            kind: 'launch',
            workspacePath: cwd,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration: buildConfigurationOf(config),
            destination: runDestinationFromConfig(config),
            bundleId,
            devBundleId: config.devBundleId === true,
            xcodeVersion: formatXcodeVersion(toolchain),
            log: this.log,
        });
        const entry: ActiveLaunchHandle = {
            generation: ++this.launchGeneration,
            terminal: undefined as unknown as TaskTerminal,
            session,
            running: false,
            forcedFailed: false,
            stopping: false,
            unexpectedTermination: false,
        };
        let terminal!: TaskTerminal;
        const cleanup = async (): Promise<void> => {
            entry.stopping = true;
            entry.terminal.markStopping();
            if (this.activeConsoleTerminal === terminal) {
                this.activeConsoleTerminal = undefined;
            }
            if (this.activeLaunch === entry) {
                this.activeLaunch = undefined;
            }
            entry.resolveAttachSettled?.();
            await terminal.killAndWait();
            await session.finish(resolveLaunchOutcome({
                forcedFailed: entry.forcedFailed || entry.unexpectedTermination,
                crashReason: entry.crashReason,
                dapExitCode: entry.dapExitCode,
                userStopped: true,
                running: entry.running,
            }));
        };
        this.activeRunCleanups.add(cleanup);
        // Manual device launches omit `--start-stopped`, so no debugger attach calls markRunning().
        const autoDetectDeviceRunning = getDestinationType(config) === 'device' && launchOptions?.expectsDebuggerAttach !== true;
        let launchLineBuffer = '';
        terminal = new TaskTerminal(commandLine, cwd, {
            onOutput: (chunk) => {
                session.appendLog(chunk);
                if (autoDetectDeviceRunning && !entry.running && !entry.stopping) {
                    const combined = launchLineBuffer + stripAnsi(chunk);
                    const lines = combined.split(/\r?\n/);
                    launchLineBuffer = lines.pop() ?? '';
                    const isLaunched = (rawLine: string): boolean =>
                        DEVICECTL_LAUNCHED_RE.test(stripLaunchTimestamp(rawLine).trim());
                    if (lines.some(isLaunched) || isLaunched(launchLineBuffer)) {
                        entry.running = true;
                        launchLineBuffer = '';
                    } else if (launchLineBuffer.length > 4096) {
                        launchLineBuffer = launchLineBuffer.slice(-512);
                    }
                }
            },
            onBeforeClose: () => {
                entry.stopping = true;
            },
            onClose: async (exitCode, info) => {
                this.activeRunCleanups.delete(cleanup);
                if (info.cancelled) {
                    entry.stopping = true;
                }
                if (!entry.stopping && !info.cancelled && entry.attachSettled) {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                        await Promise.race([
                            entry.attachSettled,
                            new Promise<void>((resolve) => {
                                timer = setTimeout(resolve, ATTACH_SETTLE_TIMEOUT_MS);
                            }),
                        ]);
                    } finally {
                        if (timer !== undefined) {
                            clearTimeout(timer);
                        }
                    }
                }
                if (this.activeConsoleTerminal === terminal) {
                    this.activeConsoleTerminal = undefined;
                }
                if (this.activeLaunch === entry) {
                    this.activeLaunch = undefined;
                }
                const preAttachCleanExitFailure = launchOptions?.expectsDebuggerAttach === true
                    && !entry.running && !entry.stopping && !info.cancelled
                    && entry.dapExitCode === undefined && entry.crashReason === undefined;
                await session.finish(resolveLaunchOutcome({
                    forcedFailed: entry.forcedFailed || entry.unexpectedTermination || preAttachCleanExitFailure,
                    crashReason: entry.crashReason,
                    dapExitCode: entry.dapExitCode,
                    userStopped: entry.stopping || info.cancelled,
                    running: entry.running,
                    processExitCode: exitCode,
                }));
            },
        });
        entry.terminal = terminal;
        this.activeConsoleTerminal = terminal;
        this.activeLaunch = entry;
        return terminal;
    }

    provideTasks(_token: vscode.CancellationToken): vscode.Task[] {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            return [];
        }
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            return [];
        }
        return [
            this.createBuildTask(config, folder),
            this.createBuildInstallTask(config, folder),
            this.createRunAndDebugTask(config, folder),
            this.createTestTask(config, folder),
        ];
    }

    resolveTask(task: vscode.Task, _token: vscode.CancellationToken): vscode.Task | undefined {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            return undefined;
        }
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            return undefined;
        }
        const taskName = task.definition.task as string;
        switch (taskName) {
            case 'build':
                return this.createBuildTask(config, folder);
            case 'build-install':
                return this.createBuildInstallTask(config, folder);
            case 'run-and-debug':
                return this.createRunAndDebugTask(config, folder);
            case 'test':
                return this.createTestTask(config, folder);
            default:
                return undefined;
        }
    }

    private createBuildTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'build', dontTriggerTestDiscovery: true },
            folder, 'Build', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                await this.markDerivedDataWorkspace(cwd);
                return this.createRecordedBuildTerminal(
                    config,
                    cwd,
                    'build',
                    buildConfigurationOf(config),
                    (resultBundlePath) => buildCommandLine(config, cwd, resultBundlePath ? { resultBundlePath } : undefined)
                );
            }),
            BUILD_PROBLEM_MATCHER
        );
        task.group = vscode.TaskGroup.Build;
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Dedicated,
            clear: true
        };
        return task;
    }

    createBuildForTestingTask(): vscode.Task | undefined {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) { return undefined; }
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) { return undefined; }
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'build', dontTriggerTestDiscovery: true },
            folder, 'Build for Testing', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                await this.markDerivedDataWorkspace(cwd);
                return this.createRecordedBuildTerminal(
                    config,
                    cwd,
                    'build-for-testing',
                    DEFAULT_BUILD_CONFIGURATION,
                    (resultBundlePath) => buildForTestingCommandLine(config, cwd, resultBundlePath ? { resultBundlePath } : undefined)
                );
            }),
            BUILD_PROBLEM_MATCHER
        );
        task.group = vscode.TaskGroup.Build;
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Dedicated,
            clear: true
        };
        return task;
    }

    private createBuildInstallTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'build-install', dontTriggerTestDiscovery: true },
            folder, 'Build and Install', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                if (getDestinationType(config) !== 'mac') {
                    await this.markDerivedDataWorkspace(cwd);
                }
                return this.createRecordedBuildTerminal(
                    config,
                    cwd,
                    'build-install',
                    buildConfigurationOf(config),
                    (resultBundlePath, toolchain) => buildInstallCommandLine(
                        config,
                        cwd,
                        toolchain,
                        resultBundlePath ? { resultBundlePath } : undefined
                    )
                );
            }),
            BUILD_PROBLEM_MATCHER
        );
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Shared,
            showReuseMessage: false,
            clear: true,
        };
        return task;
    }

    createPhysicalDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder, launchOptions?: { bundleId?: string; expectsDebuggerAttach?: boolean }): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'run-and-debug', dontTriggerTestDiscovery: true },
            folder, 'Run and Debug', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                return this.createRecordedLaunchTerminal(config, cwd, debugConsoleCommandLine(config, cwd), launchOptions);
            }),
            []
        );
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Shared,
            showReuseMessage: false,
        };
        return task;
    }

    /** The simulator's launch for a selection; Build & Run makes it from the selection its run began with. */
    createRunAndDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder, launchOptions?: { bundleId?: string; expectsDebuggerAttach?: boolean }): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'run-and-debug', dontTriggerTestDiscovery: true },
            folder, 'Run and Debug', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                return this.createRecordedLaunchTerminal(config, cwd, runAndDebugCommandLine(config, cwd), launchOptions);
            }),
            []
        );
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Shared,
            showReuseMessage: false,
        };
        return task;
    }

    private createTestTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'test', dontTriggerTestDiscovery: true },
            folder, 'Test', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                await this.markDerivedDataWorkspace(cwd);
                const toolchain = currentXcodeToolchain();
                // Keep .xcresult under DerivedData/.../Logs/Test so UI-test screenshots and attachments persist after the run.
                const now = new Date();
                const two = (value: number): string => String(value).padStart(2, '0');
                testResultBundleSeq += 1;
                const stamp = `${now.getFullYear()}.${two(now.getMonth() + 1)}.${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}-${testResultBundleSeq}`;
                // xcodebuild creates Logs/Test/ on demand; skipping eager mkdir avoids empty scheme folders on early cancel.
                const resultBundlePath = testResultBundlePath(cwd, config.schemeName, stamp);
                let streamDir: string | undefined;
                let streamFile: string | undefined;
                // xcodebuild rejects -resultStreamPath without -resultBundlePath.
                if (resultStreamMeasured(toolchain) && getDestinationType(config) !== 'device') {
                    try {
                        streamDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_STREAM_PREFIX));
                        const candidate = path.join(streamDir, 'results.stream');
                        fs.writeFileSync(candidate, '');
                        streamFile = candidate;
                    } catch (error) {
                        if (streamDir) {
                            try { fs.rmSync(streamDir, { recursive: true, force: true }); } catch { /* ignore */ }
                            streamDir = undefined;
                        }
                        const message = (error as { message?: string }).message || String(error);
                        this.log(`[run-records] could not create transient result stream (using console parser): ${message}`);
                    }
                }
                const disposeStreamDir = (): void => {
                    if (!streamDir) { return; }
                    const dir = streamDir;
                    streamDir = undefined;
                    try {
                        fs.rmSync(dir, { recursive: true, force: true });
                    } catch { /* best-effort cleanup */ }
                };
                const session = startRun({
                    kind: 'test',
                    workspacePath: cwd,
                    projectFile: config.projectFile,
                    schemeName: config.schemeName,
                    targetName: config.targetName,
                    configuration: DEFAULT_BUILD_CONFIGURATION,
                    destination: runDestinationFromConfig(config),
                    devBundleId: config.devBundleId === true,
                    xcodeVersion: formatXcodeVersion(toolchain),
                    log: this.log,
                });
                const results = new RunResults([], { defaultTarget: config.targetName });
                const reader = new ResultStreamReader();
                let streamOffset = 0;
                const readStream = (): void => {
                    if (!streamFile) { return; }
                    let handle: number | undefined;
                    try {
                        handle = fs.openSync(streamFile, 'r');
                        const chunk = Buffer.alloc(64 * 1024);
                        for (;;) {
                            const read = fs.readSync(handle, chunk, 0, chunk.length, streamOffset);
                            if (read <= 0) { break; }
                            streamOffset += read;
                            for (const event of reader.push(chunk.subarray(0, read))) {
                                results.stream(event);
                            }
                        }
                    } catch {
                        // Stream file not written yet; next poll or final read retries.
                    } finally {
                        if (handle !== undefined) { fs.closeSync(handle); }
                    }
                };
                const streamTimer = streamFile ? setInterval(readStream, STREAM_POLL_MS) : undefined;
                streamTimer?.unref();

                // Use config.targetName so XCTest console lines unify with stream IDs even when target names have spaces/hyphens.
                const consoleIdOf = (qualifiedClass: string, method: string): string => {
                    const parts = qualifiedClass.split('.');
                    return `${config.targetName}/${parts[parts.length - 1]}/${method}`;
                };
                let lineBuffer = '';
                const cmdOptions = {
                    resultBundlePath,
                    ...(streamFile ? { resultStreamPath: streamFile } : {}),
                };

                let terminal!: TaskTerminal;
                const cleanup = async (): Promise<void> => {
                    if (streamTimer) { clearInterval(streamTimer); }
                    try {
                        await terminal.killAndWait();
                    } finally {
                        disposeStreamDir();
                    }
                    results.end([], true);
                    const summary = results.summary();
                    await session.finish({
                        status: 'cancelled',
                        exitCode: 0,
                        ...summary,
                        includeBuildDiagnostics: false,
                        resultBundlePath,
                        keepResultBundle: true,
                    });
                };
                this.activeRunCleanups.add(cleanup);

                terminal = new TaskTerminal(testCommandLine(config, cwd, toolchain, cmdOptions), cwd, {
                    colorize: true,
                    activity: this.userActivity,
                    onOutput: (chunk) => {
                        session.appendLog(chunk);
                        lineBuffer += chunk;
                        const lines = lineBuffer.split('\n');
                        lineBuffer = lines.pop() || '';
                        for (const line of lines) {
                            results.console(line.replace(/\r$/, ''), consoleIdOf);
                        }
                    },
                    onClose: async (exitCode, info) => {
                        this.activeRunCleanups.delete(cleanup);
                        if (streamTimer) { clearInterval(streamTimer); }
                        if (lineBuffer.length > 0) {
                            results.console(lineBuffer.replace(/\r$/, ''), consoleIdOf);
                            lineBuffer = '';
                        }
                        try {
                            readStream();
                        } finally {
                            disposeStreamDir();
                        }
                        results.end([], info.cancelled);
                        const summary = results.summary();
                        const includeBuildDiagnostics = !info.cancelled && exitCode !== 0 && summary.failed === 0;
                        const status = info.cancelled
                            ? 'cancelled'
                            : (exitCode === 0 && summary.failed === 0 ? 'passed' : 'failed');
                        await session.finish({
                            status,
                            exitCode,
                            ...summary,
                            includeBuildDiagnostics,
                            resultBundlePath,
                            keepResultBundle: true,
                        });
                    },
                });
                return terminal;
            }),
            BUILD_PROBLEM_MATCHER
        );
        task.group = vscode.TaskGroup.Test;
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Shared,
            showReuseMessage: false,
            clear: true,
        };
        return task;
    }
}
