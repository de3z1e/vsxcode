import * as vscode from 'vscode';
import * as cp from 'child_process';
import type { BuildTaskConfig } from '../types/interfaces';
import { buildCommandLine, buildForTestingCommandLine, buildInstallCommandLine, runAndDebugCommandLine, debugConsoleCommandLine, testCommandLine } from '../generators/buildTasks';
import { currentXcodeToolchain } from '../utils/xcodeToolchain';
import { derivedDataWorkspacePath, getDestinationType } from '../utils/destination';
import { writeWorkspaceMarker } from '../utils/coreDataCodegen';
import type { UserActivity, UserActivityBracket } from '../utils/userActivity';

export const TASK_TYPE = 'xcode-build';
const TASK_SOURCE = 'xcode';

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

interface TaskTerminalOptions {
    colorize?: boolean;
    /** Where the task's process is counted as a build of the user's. */
    activity?: UserActivity;
}

/** Exported for scripts/prepare-check.js. */
export class TaskTerminal implements vscode.Pseudoterminal {
    private writeEmitter = new vscode.EventEmitter<string>();
    private closeEmitter = new vscode.EventEmitter<number | void>();
    onDidWrite = this.writeEmitter.event;
    onDidClose = this.closeEmitter.event;

    private process?: cp.ChildProcess;
    /** Set by `close()`: a terminal closed while it waited to start never starts its process. */
    private closed = false;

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
                bracket.end();
                this.closeEmitter.fire(1);
            });
        } else {
            try {
                this.start(bracket);
            } catch (error) {
                bracket?.end();
                throw error;
            }
        }
    }

    private start(bracket: UserActivityBracket | undefined): void {
        if (this.closed) {
            bracket?.end();
            // As a killed process reports.
            this.closeEmitter.fire(0);
            return;
        }
        this.process = cp.spawn('/bin/zsh', ['-c', this.commandLine], {
            cwd: this.cwd,
            env: process.env,
            detached: true,
        });

        const handleData = (data: Buffer) => {
            let text = data.toString().replace(/\r?\n/g, '\r\n');
            if (this.options?.colorize) {
                text = colorizeBuildOutput(text);
            }
            this.writeEmitter.fire(text);
        };

        this.process.stdout?.on('data', handleData);
        this.process.stderr?.on('data', handleData);

        // Settles once: a process that cannot start emits 'error' then 'close', and an unheard 'error' throws before 'close'.
        let settled = false;
        const settle = (exitCode: number): void => {
            if (settled) {
                return;
            }
            settled = true;
            bracket?.end();
            this.closeEmitter.fire(exitCode);
        };
        this.process.on('error', (error) => {
            this.writeEmitter.fire(`VSXcode could not start the task's process in ${this.cwd}: ${error.message}\r\n`);
            settle(1);
        });
        this.process.on('close', (code, signal) => {
            settle(signal === 'SIGTERM' ? 0 : (code ?? 1));
        });
    }

    killProcess(): void {
        if (this.process?.pid) {
            try { process.kill(-this.process.pid, 'SIGTERM'); } catch { /* already exited */ }
            // SIGKILL fallback: simctl --console-pty busy-loops when the simulator
            // dies and ignores SIGTERM, so force-kill after a short grace period.
            const pid = this.process.pid;
            setTimeout(() => {
                try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
            }, 500);
        }
    }

    write(text: string): void {
        this.writeEmitter.fire(text);
    }

    close(): void {
        this.closed = true;
        this.killProcess();
    }
}

export class XcodeBuildTaskProvider implements vscode.TaskProvider {
    private activeConsoleTerminal?: TaskTerminal;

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
                return new TaskTerminal(buildCommandLine(config, cwd), cwd, { colorize: true, activity: this.userActivity });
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
                return new TaskTerminal(buildForTestingCommandLine(config, cwd), cwd, { colorize: true, activity: this.userActivity });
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
                return new TaskTerminal(buildInstallCommandLine(config, cwd, currentXcodeToolchain()), cwd, { colorize: true, activity: this.userActivity });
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

    createPhysicalDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'run-and-debug', dontTriggerTestDiscovery: true },
            folder, 'Run and Debug', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                const terminal = new TaskTerminal(debugConsoleCommandLine(config, cwd), cwd);
                this.activeConsoleTerminal = terminal;
                return terminal;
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
    createRunAndDebugTask(config: BuildTaskConfig, folder: vscode.WorkspaceFolder): vscode.Task {
        const cwd = folder.uri.fsPath;
        const task = new vscode.Task(
            { type: TASK_TYPE, task: 'run-and-debug', dontTriggerTestDiscovery: true },
            folder, 'Run and Debug', TASK_SOURCE,
            new vscode.CustomExecution(async () => {
                const terminal = new TaskTerminal(runAndDebugCommandLine(config, cwd), cwd);
                this.activeConsoleTerminal = terminal;
                return terminal;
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
                return new TaskTerminal(testCommandLine(config, cwd, currentXcodeToolchain()), cwd, { colorize: true, activity: this.userActivity });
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
