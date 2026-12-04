import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { BuildTaskConfig } from '../types/interfaces';
import { buildCommandLine, buildForTestingCommandLine, buildInstallCommandLine, runAndDebugCommandLine, debugConsoleCommandLine, testCommandLine } from '../generators/buildTasks';
import { currentXcodeToolchain, resultStreamMeasured } from '../utils/xcodeToolchain';
import type { XcodeToolchain } from '../utils/xcodeToolchain';
import { buildConfigurationOf, builtAppPath, DEFAULT_BUILD_CONFIGURATION, derivedDataWorkspacePath, getDestinationType } from '../utils/destination';
import { writeWorkspaceMarker } from '../utils/coreDataCodegen';
import { resolveBundleIdForLaunch } from '../utils/bundleId';
import { resolveProjectFile } from '../utils/projectFile';
import { formatXcodeVersion, runDestinationFromConfig, startRun, tryCreateTransientResultBundlePath } from '../utils/runRecords';
import type { BuildRunAction, RunMetadataUpdate, RunRecordSession } from '../utils/runRecords';
import { ResultStreamReader, RunResults } from '../utils/testResultStream';
import type { UserActivity, UserActivityBracket } from '../utils/userActivity';

export const TASK_TYPE = 'xcode-build';
const TASK_SOURCE = 'xcode';
const STREAM_POLL_MS = 250;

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
    /** Set before user-initiated shutdown (e.g. `simctl terminate`) so a non-zero child exit still closes cleanly as cancelled. */
    private stopping = false;
    private settled = false;

    constructor(
        private commandLine: string,
        private cwd: string,
        private options?: TaskTerminalOptions,
    ) {}

    open(): void {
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
        bracket?.end();
        const terminalCode = this.stopping ? 0 : reportedExitCode;
        const onClose = this.options?.onClose;
        if (!onClose) {
            this.closeEmitter.fire(terminalCode);
            return;
        }
        let result: void | Promise<void>;
        try {
            result = onClose(reportedExitCode, info);
        } catch {
            this.closeEmitter.fire(terminalCode);
            return;
        }
        if (result && typeof (result as PromiseLike<void>).then === 'function') {
            void Promise.resolve(result)
                .catch(() => {})
                .finally(() => { this.closeEmitter.fire(terminalCode); });
        } else {
            this.closeEmitter.fire(terminalCode);
        }
    }

    private start(bracket: UserActivityBracket | undefined): void {
        if (this.closed) {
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

    killProcess(): void {
        this.killed = true;
        if (this.process?.pid) {
            try { process.kill(-this.process.pid, 'SIGTERM'); } catch { /* already exited */ }
            // SIGKILL fallback: simctl --console-pty busy-loops when the simulator
            // dies and ignores SIGTERM, so force-kill after a short grace period.
            const pid = this.process.pid;
            setTimeout(() => {
                try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
            }, 500).unref();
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
        this.killProcess();
    }
}

interface ActiveLaunchHandle {
    terminal: TaskTerminal;
    session: RunRecordSession;
    forcedFailed: boolean;
    stopping: boolean;
}

export class XcodeBuildTaskProvider implements vscode.TaskProvider {
    private activeConsoleTerminal?: TaskTerminal;
    private activeLaunch?: ActiveLaunchHandle;
    private readonly activeRunCleanups = new Set<() => Promise<void>>();

    constructor(
        private workspaceState: vscode.Memento,
        private userActivity?: UserActivity,
        private log: (message: string) => void = () => {}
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

    /** Mark user-initiated stop before `simctl terminate` so a resulting console exit closes cleanly as cancelled. */
    markActiveLaunchStopping(): void {
        if (!this.activeLaunch) { return; }
        this.activeLaunch.stopping = true;
        this.activeLaunch.terminal.markStopping();
    }

    /** Must be called before terminating the console task so exit records failure instead of cancellation. */
    markActiveLaunchFailed(): void {
        if (!this.activeLaunch) { return; }
        this.activeLaunch.forcedFailed = true;
    }

    finishActiveLaunch(status: 'cancelled' | 'failed'): Promise<void> {
        const entry = this.activeLaunch;
        if (!entry) { return Promise.resolve(); }
        this.activeLaunch = undefined;
        entry.stopping = status === 'cancelled';
        entry.forcedFailed = status === 'failed';
        entry.terminal.markStopping();
        return entry.session.finish({
            status,
            ...(status === 'failed' ? { exitCode: 1 } : {}),
        }).then(() => undefined);
    }

    async cancelActiveRuns(): Promise<void> {
        const cleanups = [...this.activeRunCleanups];
        this.activeRunCleanups.clear();
        await Promise.allSettled([
            this.finishActiveLaunch('cancelled'),
            ...cleanups.map((cleanup) => cleanup()),
        ]);
    }

    private createRecordedBuildTerminal(
        config: BuildTaskConfig,
        cwd: string,
        action: BuildRunAction,
        configuration: string,
        buildCommand: (resultBundlePath: string | undefined, toolchain: XcodeToolchain) => string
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
        const cleanup = async (): Promise<void> => {
            await terminal.killAndWait();
            await session.finish({
                status: 'cancelled',
                exitCode: 0,
                resultBundlePath: transientBundle,
            });
        };
        this.activeRunCleanups.add(cleanup);
        terminal = new TaskTerminal(buildCommand(transientBundle, toolchain), cwd, {
            colorize: true,
            activity: this.userActivity,
            onOutput: (chunk) => session.appendLog(chunk),
            onClose: async (exitCode, info) => {
                this.activeRunCleanups.delete(cleanup);
                const status = info.cancelled ? 'cancelled' : (exitCode === 0 ? 'passed' : 'failed');
                await session.finish({ status, exitCode, resultBundlePath: transientBundle });
            },
        });
        return terminal;
    }

    private async createRecordedLaunchTerminal(
        config: BuildTaskConfig,
        cwd: string,
        commandLine: string,
        launchOptions?: { bundleId?: string }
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
            terminal: undefined as unknown as TaskTerminal,
            session,
            forcedFailed: false,
            stopping: false,
        };
        let terminal!: TaskTerminal;
        const cleanup = async (): Promise<void> => {
            entry.stopping = true;
            await terminal.killAndWait();
            await session.finish({ status: 'cancelled' });
        };
        this.activeRunCleanups.add(cleanup);
        terminal = new TaskTerminal(commandLine, cwd, {
            onOutput: (chunk) => session.appendLog(chunk),
            onClose: async (exitCode, info) => {
                this.activeRunCleanups.delete(cleanup);
                if (this.activeConsoleTerminal === terminal) {
                    this.activeConsoleTerminal = undefined;
                }
                if (this.activeLaunch === entry) {
                    this.activeLaunch = undefined;
                }
                const cancelled = !entry.forcedFailed && (entry.stopping || info.cancelled);
                const status = entry.forcedFailed
                    ? 'failed'
                    : cancelled
                        ? 'cancelled'
                        : (exitCode === 0 ? 'passed' : 'failed');
                const finalExitCode = entry.forcedFailed ? (exitCode !== 0 ? exitCode : 1) : exitCode;
                await session.finish({ status, exitCode: finalExitCode });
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

    createPhysicalDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder, launchOptions?: { bundleId?: string }): vscode.Task {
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
    createRunAndDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder, launchOptions?: { bundleId?: string }): vscode.Task {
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
                const transientBundle = tryCreateTransientResultBundlePath(this.log);
                let streamFile: string | undefined;
                if (transientBundle && resultStreamMeasured(toolchain) && getDestinationType(config) !== 'device') {
                    const candidate = path.join(path.dirname(transientBundle), 'results.stream');
                    try {
                        fs.writeFileSync(candidate, '');
                        streamFile = candidate;
                    } catch (error) {
                        const message = (error as { message?: string }).message || String(error);
                        this.log(`[run-records] could not create transient result stream (using console parser): ${message}`);
                    }
                }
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
                const results = new RunResults([]);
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
                const cmdOptions = transientBundle
                    ? { resultBundlePath: transientBundle, ...(streamFile ? { resultStreamPath: streamFile } : {}) }
                    : undefined;

                let terminal!: TaskTerminal;
                const cleanup = async (): Promise<void> => {
                    if (streamTimer) { clearInterval(streamTimer); }
                    await terminal.killAndWait();
                    results.end([], true);
                    const summary = results.summary();
                    await session.finish({
                        status: 'cancelled',
                        exitCode: 0,
                        ...summary,
                        includeBuildDiagnostics: false,
                        resultBundlePath: transientBundle,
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
                        readStream();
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
                            resultBundlePath: transientBundle,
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
