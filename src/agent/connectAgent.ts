// Connect AI Agent QuickPick UX (zero repo files written; zero parser/buildServer imports).
import * as vscode from 'vscode';
import { execFile as execFileCallback } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    buildCheckCliCommand,
    buildClaudeCodeSetup,
    buildClaudeHookSnippet,
    buildCodexSetup,
    buildCursorMcpJsonSnippet,
    findAgentCliBinary,
    parseXcodeMcpStatus
} from './connectAgentCommands';
import type { XcodeMcpStatus } from './connectAgentCommands';
import { getCursorMcpApi } from './cursorMcp';
import { defaultLauncherPath } from './launcher';

type ConnectAgentItemId =
    | 'copilot'
    | 'cursor'
    | 'claude-add'
    | 'claude-copy'
    | 'codex-add'
    | 'codex-copy'
    | 'claude-hook'
    | 'check-cli'
    | 'xcode-mcp'
    | 'copy-failure-context'
    | 'copy-agent-prompt';

interface ConnectAgentItem extends vscode.QuickPickItem {
    id: ConnectAgentItemId;
}

export interface ConnectAgentOptions {
    projectRoot: string;
    launcherShimReady: Promise<string | undefined>;
    isTrusted: () => boolean;
    log: (message: string) => void;
    isCursorMcpRegistered?: () => boolean;
    execFileImpl?: typeof execFileCallback;
    homedir?: string;
    vscodeApi?: typeof vscode;
}

interface ExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    errorMessage?: string;
    aborted: boolean;
}

function runExecFile(
    execFileImpl: typeof execFileCallback,
    file: string,
    args: string[],
    options: { cwd?: string; timeout?: number; signal?: AbortSignal }
): Promise<ExecResult> {
    return new Promise((resolve) => {
        try {
            execFileImpl(
                file,
                args,
                {
                    cwd: options.cwd,
                    encoding: 'utf8',
                    timeout: options.timeout,
                    signal: options.signal,
                    maxBuffer: 1024 * 1024
                },
                (error, stdout, stderr) => {
                    const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
                    const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
                    if (!error) {
                        resolve({ exitCode: 0, stdout: outStr, stderr: errStr, aborted: false });
                        return;
                    }
                    const errObj = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
                    const aborted = Boolean(options.signal?.aborted) || errObj.name === 'AbortError' || errObj.code === 'ABORT_ERR';
                    const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
                    resolve({
                        exitCode,
                        stdout: outStr,
                        stderr: errStr,
                        errorMessage: errObj.message || String(error),
                        aborted
                    });
                }
            );
        } catch (error: unknown) {
            resolve({
                exitCode: 1,
                stdout: '',
                stderr: '',
                errorMessage: error instanceof Error ? error.message : String(error),
                aborted: Boolean(options.signal?.aborted)
            });
        }
    });
}

function formatXcodeMcpItem(status: XcodeMcpStatus): ConnectAgentItem {
    if (!status.available) {
        return {
            id: 'xcode-mcp',
            label: '$(info) Xcode 27 MCP Bridge (xcrun mcpbridge)',
            description: 'Not available',
            detail: 'Requires Xcode 27+ with MCP support; VSXcode MCP works independently.'
        };
    }
    const description = status.enabled
        ? (status.running ? 'Enabled & running' : 'Enabled (idle)')
        : 'Available (disabled in Xcode)';
    const detail = status.openWorkspaces.length > 0
        ? `Open in Xcode: ${status.openWorkspaces.join(', ')} — coexists with VSXcode MCP.`
        : 'Coexists alongside VSXcode MCP (enable in Xcode Settings > Intelligence for SwiftUI previews / docs).';
    return {
        id: 'xcode-mcp',
        label: '$(info) Xcode 27 MCP Bridge (xcrun mcpbridge)',
        description,
        detail
    };
}

export async function showConnectAgentPicker(options: ConnectAgentOptions): Promise<void> {
    const api = options.vscodeApi ?? vscode;
    const execFileImpl = options.execFileImpl ?? execFileCallback;
    const home = options.homedir ?? os.homedir();
    const fallbackLauncherPath = defaultLauncherPath();
    const trusted = options.isTrusted() === true;
    const cursorAutoRegistered = options.isCursorMcpRegistered
        ? options.isCursorMcpRegistered() === true
        : Boolean(getCursorMcpApi(api));
    const copilotSupported = typeof api.lm?.registerMcpServerDefinitionProvider === 'function'
        && typeof api.McpStdioServerDefinition === 'function';

    const previewClaude = buildClaudeCodeSetup(fallbackLauncherPath);
    const previewCodex = buildCodexSetup(fallbackLauncherPath);
    const previewCheck = buildCheckCliCommand(fallbackLauncherPath);

    let probedXcodeStatus: XcodeMcpStatus | undefined;

    const initialItems: ConnectAgentItem[] = [
        {
            id: 'copilot',
            label: '$(sparkle) VS Code Copilot',
            description: copilotSupported ? 'Auto-registered' : 'Requires VS Code 1.118+',
            detail: 'Exposed automatically via VSXcode MCP provider — zero setup and zero repo files.'
        },
        cursorAutoRegistered
            ? {
                id: 'cursor',
                label: '$(plug) Cursor',
                description: 'Auto-registered',
                detail: 'Registered automatically for this window via Cursor MCP API.'
            }
            : {
                id: 'cursor',
                label: '$(plug) Cursor — Copy ~/.cursor/mcp.json Snippet',
                description: 'User config (~/.cursor/mcp.json)',
                detail: 'Copies the MCP server entry for ~/.cursor/mcp.json (no repo files written).'
            },
        {
            id: 'claude-add',
            label: '$(terminal) Claude Code — Add VSXcode MCP Server',
            description: 'Local scope (no repo files)',
            detail: `Runs: ${previewClaude.command}`
        },
        {
            id: 'claude-copy',
            label: '$(copy) Claude Code — Copy Setup Command',
            description: 'Local scope (no repo files)',
            detail: `Copies: ${previewClaude.command}`
        },
        {
            id: 'codex-add',
            label: '$(terminal) Codex CLI — Add VSXcode MCP Server',
            description: 'User config (~/.codex/config.toml)',
            detail: `Runs: ${previewCodex.command}`
        },
        {
            id: 'codex-copy',
            label: '$(copy) Codex CLI — Copy Setup Command',
            description: 'User config (~/.codex/config.toml)',
            detail: `Copies: ${previewCodex.command}`
        },
        {
            id: 'claude-hook',
            label: '$(shield) Claude Code PostToolUse Hook (~/.claude/settings.json)',
            description: 'Copy hook JSON',
            detail: 'Runs vsxcode check after Edit/Write; blocks only on Swift errors (exit 1 -> 2).'
        },
        {
            id: 'check-cli',
            label: '$(checklist) Shell / Codex Check Command (vsxcode check --json)',
            description: 'Copy CLI command',
            detail: `Copies: ${previewCheck}`
        },
        trusted
            ? {
                id: 'xcode-mcp',
                label: '$(sync~spin) Xcode 27 MCP Bridge (xcrun mcpbridge)',
                description: 'Checking…',
                detail: 'Probing xcrun mcp-server status (read-only; coexists with VSXcode MCP).'
            }
            : {
                id: 'xcode-mcp',
                label: '$(info) Xcode 27 MCP Bridge (xcrun mcpbridge)',
                description: 'Skipped in untrusted workspace',
                detail: 'Trust this workspace to probe Xcode\'s native MCP bridge status.'
            },
        {
            id: 'copy-failure-context',
            label: '$(bug) Copy Failure Context for AI Agent',
            description: 'Latest failed run',
            detail: 'Copies structured build diagnostics, test failures, or crash output to clipboard.'
        },
        {
            id: 'copy-agent-prompt',
            label: '$(book) Copy Prompt for AI Agent (Legacy Guide Link)',
            description: 'Docs link',
            detail: 'Copies the one-line prompt linking docs/AGENT_README.md for agents without MCP.'
        }
    ];

    const quickPick = api.window.createQuickPick<ConnectAgentItem>();
    quickPick.title = 'Connect AI Agent to VSXcode';
    quickPick.placeholder = 'Choose an AI agent or workflow to connect (zero files written to your repo)';
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;
    quickPick.items = initialItems;

    let disposed = false;
    let probeController: AbortController | undefined;

    const resolveLauncherForDisplay = async (): Promise<string> => {
        try {
            const resolved = await options.launcherShimReady;
            if (resolved) {
                return resolved;
            }
        } catch { /* fall back */ }
        return fallbackLauncherPath;
    };

    const runOneClickAgentSetup = async (kind: 'claude' | 'codex'): Promise<void> => {
        const displayName = kind === 'claude' ? 'Claude Code' : 'Codex CLI';
        const fallbackSetup = kind === 'claude'
            ? buildClaudeCodeSetup(fallbackLauncherPath)
            : buildCodexSetup(fallbackLauncherPath);

        if (!options.isTrusted()) {
            await api.env.clipboard.writeText(fallbackSetup.command);
            void api.window.showWarningMessage(
                `VSXcode: workspace is not trusted — copied the ${displayName} setup command to your clipboard instead of running it.`
            );
            return;
        }

        let launcherPath: string | undefined;
        try {
            launcherPath = await options.launcherShimReady;
        } catch {
            launcherPath = undefined;
        }
        if (!launcherPath || !fs.existsSync(launcherPath)) {
            await api.env.clipboard.writeText(fallbackSetup.command);
            void api.window.showWarningMessage(
                `VSXcode: CLI launcher shim is unavailable — copied the ${displayName} setup command to your clipboard instead of running it.`
            );
            return;
        }

        const setup = kind === 'claude'
            ? buildClaudeCodeSetup(launcherPath)
            : buildCodexSetup(launcherPath);

        const envOverride = kind === 'claude'
            ? process.env.VSXCODE_CLAUDE_PATH
            : process.env.VSXCODE_CODEX_PATH;
        const binaryPath = await findAgentCliBinary(setup.binary, envOverride, {
            homedir: home,
            execFileImpl
        });
        if (!binaryPath) {
            await api.env.clipboard.writeText(setup.command);
            void api.window.showInformationMessage(
                `VSXcode: "${setup.binary}" CLI not found — copied the ${displayName} setup command to your clipboard.`
            );
            return;
        }

        const result = await runExecFile(execFileImpl, binaryPath, setup.args, {
            cwd: options.projectRoot,
            timeout: 15000
        });
        if (result.exitCode === 0) {
            const scopeNote = kind === 'claude'
                ? 'local scope for this workspace, zero repo files'
                : '~/.codex/config.toml, zero repo files';
            void api.window.showInformationMessage(
                `VSXcode: registered MCP server "vsxcode" for ${displayName} (${scopeNote}).`
            );
            return;
        }

        const combined = `${result.stderr}\n${result.stdout}\n${result.errorMessage ?? ''}`.trim();
        if (/already exists/i.test(combined)) {
            void api.window.showInformationMessage(
                `VSXcode: MCP server "vsxcode" is already registered in ${displayName}.`
            );
            return;
        }

        const firstLine = (result.stderr.trim() || result.stdout.trim() || result.errorMessage || `exit ${result.exitCode}`).split(/\r?\n/)[0];
        options.log(`[agent] ${setup.binary} mcp add exited ${result.exitCode}: ${firstLine}`);
        const choice = await api.window.showWarningMessage(
            `VSXcode: failed to register with ${displayName} (${firstLine}).`,
            'Copy Command'
        );
        if (choice === 'Copy Command') {
            await api.env.clipboard.writeText(setup.command);
            void api.window.showInformationMessage(`VSXcode: copied the ${displayName} setup command to your clipboard.`);
        }
    };

    const handleSelection = async (selected: ConnectAgentItem): Promise<void> => {
        try {
            switch (selected.id) {
                case 'copilot':
                    void api.window.showInformationMessage(
                        copilotSupported
                            ? 'VSXcode MCP tools are automatically available to VS Code Copilot in Xcode workspaces.'
                            : 'VSXcode MCP auto-registration requires VS Code 1.118 or later.'
                    );
                    return;

                case 'cursor': {
                    const launcherPath = await resolveLauncherForDisplay();
                    const snippet = buildCursorMcpJsonSnippet(launcherPath, home);
                    if (cursorAutoRegistered) {
                        const choice = await api.window.showInformationMessage(
                            'VSXcode MCP is auto-registered in Cursor for this window.',
                            'Copy ~/.cursor/mcp.json Snippet'
                        );
                        if (choice === 'Copy ~/.cursor/mcp.json Snippet') {
                            await api.env.clipboard.writeText(snippet);
                            void api.window.showInformationMessage('VSXcode: copied ~/.cursor/mcp.json snippet to your clipboard.');
                        }
                        return;
                    }
                    await api.env.clipboard.writeText(snippet);
                    const cursorMcpPath = path.join(home, '.cursor', 'mcp.json');
                    if (fs.existsSync(cursorMcpPath)) {
                        const choice = await api.window.showInformationMessage(
                            'VSXcode: copied the Cursor MCP snippet for ~/.cursor/mcp.json to your clipboard.',
                            'Open ~/.cursor/mcp.json'
                        );
                        if (choice === 'Open ~/.cursor/mcp.json') {
                            try {
                                const doc = await api.workspace.openTextDocument(api.Uri.file(cursorMcpPath));
                                await api.window.showTextDocument(doc);
                            } catch (error: unknown) {
                                options.log(`[agent] opening ~/.cursor/mcp.json failed: ${error instanceof Error ? error.message : String(error)}`);
                            }
                        }
                    } else {
                        void api.window.showInformationMessage(
                            'VSXcode: copied the Cursor MCP snippet to your clipboard. Paste it into ~/.cursor/mcp.json.'
                        );
                    }
                    return;
                }

                case 'claude-add':
                    await runOneClickAgentSetup('claude');
                    return;

                case 'claude-copy': {
                    const launcherPath = await resolveLauncherForDisplay();
                    await api.env.clipboard.writeText(buildClaudeCodeSetup(launcherPath).command);
                    void api.window.showInformationMessage('VSXcode: copied Claude Code MCP setup command to your clipboard.');
                    return;
                }

                case 'codex-add':
                    await runOneClickAgentSetup('codex');
                    return;

                case 'codex-copy': {
                    const launcherPath = await resolveLauncherForDisplay();
                    await api.env.clipboard.writeText(buildCodexSetup(launcherPath).command);
                    void api.window.showInformationMessage('VSXcode: copied Codex CLI MCP setup command to your clipboard.');
                    return;
                }

                case 'claude-hook': {
                    const launcherPath = await resolveLauncherForDisplay();
                    await api.env.clipboard.writeText(buildClaudeHookSnippet(launcherPath));
                    void api.window.showInformationMessage(
                        'VSXcode: copied Claude Code PostToolUse hook JSON to your clipboard. Merge it into ~/.claude/settings.json.'
                    );
                    return;
                }

                case 'check-cli': {
                    const launcherPath = await resolveLauncherForDisplay();
                    await api.env.clipboard.writeText(buildCheckCliCommand(launcherPath));
                    void api.window.showInformationMessage('VSXcode: copied "vsxcode check --json" command to your clipboard.');
                    return;
                }

                case 'xcode-mcp': {
                    if (!trusted) {
                        void api.window.showInformationMessage(
                            'VSXcode: trust this workspace to check Xcode 27 xcrun mcpbridge status.'
                        );
                        return;
                    }
                    if (!probedXcodeStatus) {
                        void api.window.showInformationMessage(
                            'VSXcode: still probing Xcode 27 xcrun mcpbridge status. Reopen Connect AI Agent in a moment to view it.'
                        );
                        return;
                    }
                    if (!probedXcodeStatus.available) {
                        void api.window.showInformationMessage(
                            'Xcode 27 MCP bridge (xcrun mcpbridge) was not detected. VSXcode MCP works independently.'
                        );
                        return;
                    }
                    const state = probedXcodeStatus.enabled
                        ? (probedXcodeStatus.running ? 'enabled and running' : 'enabled (idle)')
                        : 'available, currently disabled in Xcode Settings';
                    void api.window.showInformationMessage(
                        `Xcode 27 MCP bridge (xcrun mcpbridge) is ${state}. It coexists alongside VSXcode MCP.`
                    );
                    return;
                }

                case 'copy-failure-context':
                    await api.commands.executeCommand('vsxcode.copyFailureContext');
                    return;

                case 'copy-agent-prompt':
                    await api.commands.executeCommand('vsxcode.sidebar.copyAgentPrompt');
                    return;
            }
        } catch (error: unknown) {
            options.log(`[agent] connect agent action (${selected.id}) failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    if (trusted) {
        probeController = new AbortController();
        void runExecFile(execFileImpl, 'xcrun', ['mcp-server', 'status', '--format', 'json'], {
            timeout: 5000,
            signal: probeController.signal
        }).then((res) => {
            if (disposed || res.aborted) {
                return;
            }
            probedXcodeStatus = parseXcodeMcpStatus(res.stdout, res.exitCode);
            const updatedItem = formatXcodeMcpItem(probedXcodeStatus);
            const activeId = quickPick.activeItems?.[0]?.id;
            const nextItems = quickPick.items.map((item) => (item.id === 'xcode-mcp' ? updatedItem : item));
            quickPick.items = nextItems;
            if (activeId) {
                const activeMatch = nextItems.find((item) => item.id === activeId);
                if (activeMatch) {
                    quickPick.activeItems = [activeMatch];
                }
            }
        });
    }

    await new Promise<void>((resolve) => {
        let actionPromise: Promise<void> | undefined;
        let settled = false;
        const finish = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (actionPromise) {
                void actionPromise.finally(() => resolve());
            } else {
                resolve();
            }
        };

        quickPick.onDidAccept(() => {
            if (actionPromise) {
                return;
            }
            const selected = quickPick.selectedItems[0];
            if (!selected) {
                return;
            }
            actionPromise = handleSelection(selected);
            quickPick.hide();
        });

        quickPick.onDidHide(() => {
            disposed = true;
            probeController?.abort();
            quickPick.dispose();
            finish();
        });

        quickPick.show();
    });
}
