// Pure-Node Connect Agent command/snippet generators and CLI discovery (zero vscode imports).
import { execFile as execFileCallback } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { posixSingleQuote } from './launcher';

function execWhichStdout(execFileImpl: typeof execFileCallback, name: string): Promise<string> {
    return new Promise((resolve, reject) => {
        execFileImpl('which', [name], { encoding: 'utf8', timeout: 3000 }, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
        });
    });
}

export interface AgentCliSetupCommand {
    binary: 'claude' | 'codex';
    args: string[];
    command: string;
}

function expandTildePath(filePath: string, homedir: string = os.homedir()): string {
    if (filePath === '~') {
        return homedir;
    }
    if (filePath.startsWith('~/')) {
        return path.join(homedir, filePath.slice(2));
    }
    return filePath;
}

/** Uses --scope local so Claude stores the server in user state keyed to cwd (zero repo files). */
export function buildClaudeCodeSetup(launcherPath: string): AgentCliSetupCommand {
    const resolved = expandTildePath(launcherPath);
    return {
        binary: 'claude',
        args: ['mcp', 'add', '--scope', 'local', 'vsxcode', '--', resolved, 'mcp'],
        command: `claude mcp add --scope local vsxcode -- ${posixSingleQuote(resolved)} mcp`
    };
}

/** Writes only to ~/.codex/config.toml (zero repo files). */
export function buildCodexSetup(launcherPath: string): AgentCliSetupCommand {
    const resolved = expandTildePath(launcherPath);
    return {
        binary: 'codex',
        args: ['mcp', 'add', 'vsxcode', '--', resolved, 'mcp'],
        command: `codex mcp add vsxcode -- ${posixSingleQuote(resolved)} mcp`
    };
}

/** Uses an expanded path and cwd-routed `mcp` args so concurrent Cursor worktrees share ~/.cursor/mcp.json. */
export function buildCursorMcpJsonSnippet(launcherPath: string, homedir?: string): string {
    const resolved = expandTildePath(launcherPath, homedir);
    return JSON.stringify(
        {
            mcpServers: {
                vsxcode: {
                    command: resolved,
                    args: ['mcp']
                }
            }
        },
        null,
        2
    );
}

/** Maps only exit 1 (Swift errors, stderr already written) to Claude's blocking exit 2; exit 2 (non-Xcode/non-git/cold cache) becomes 0 so unrelated repos are never blocked. */
export function buildClaudeHookCommand(launcherPath: string): string {
    const resolved = expandTildePath(launcherPath);
    return `${posixSingleQuote(resolved)} check; rc=$?; if [ $rc -eq 1 ]; then exit 2; fi; exit 0`;
}

export function buildClaudeHookSnippet(launcherPath: string): string {
    return JSON.stringify(
        {
            hooks: {
                PostToolUse: [
                    {
                        matcher: 'Edit|Write',
                        hooks: [
                            {
                                type: 'command',
                                command: buildClaudeHookCommand(launcherPath)
                            }
                        ]
                    }
                ]
            }
        },
        null,
        2
    );
}

export function buildCheckCliCommand(launcherPath: string): string {
    const resolved = expandTildePath(launcherPath);
    return `${posixSingleQuote(resolved)} check --json`;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
    try {
        const stat = await fsp.stat(filePath);
        if (!stat.isFile()) {
            return false;
        }
        await fsp.access(filePath, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export interface FindAgentCliOptions {
    homedir?: string;
    execFileImpl?: typeof execFileCallback;
}

/** A non-empty envOverride is authoritative and never falls back to PATH or default install directories. */
export async function findAgentCliBinary(
    name: string,
    envOverride?: string,
    options: FindAgentCliOptions = {}
): Promise<string | null> {
    const trimmedOverride = envOverride?.trim();
    if (trimmedOverride) {
        return (await isExecutableFile(trimmedOverride)) ? trimmedOverride : null;
    }

    const execFileImpl = options.execFileImpl ?? execFileCallback;
    try {
        const stdout = await execWhichStdout(execFileImpl, name);
        const resolved = stdout.trim().split(/\r?\n/)[0]?.trim();
        if (resolved && await isExecutableFile(resolved)) {
            return resolved;
        }
    } catch { /* not in PATH */ }

    const home = options.homedir ?? os.homedir();
    const candidates = [
        `/opt/homebrew/bin/${name}`,
        `/usr/local/bin/${name}`,
        path.join(home, '.local', 'bin', name),
        path.join(home, '.npm-global', 'bin', name)
    ];
    for (const candidate of candidates) {
        if (await isExecutableFile(candidate)) {
            return candidate;
        }
    }
    return null;
}

export type XcodeMcpStatus =
    | {
        available: true;
        enabled: boolean;
        running: boolean;
        openWorkspaces: string[];
    }
    | {
        available: false;
    };

export function parseXcodeMcpStatus(stdout: string, exitCode: number): XcodeMcpStatus {
    if (exitCode !== 0 || !stdout || !stdout.trim()) {
        return { available: false };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout.trim());
    } catch {
        return { available: false };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { available: false };
    }
    const record = parsed as Record<string, unknown>;
    const hasRunning = typeof record.running === 'boolean';
    const permission = (typeof record.permission === 'object' && record.permission !== null && !Array.isArray(record.permission))
        ? record.permission as Record<string, unknown>
        : undefined;
    if (!hasRunning && !permission) {
        return { available: false };
    }
    const enabled = permission?.enabled === true || permission?.unsafeAlwaysAllowAllAgents === true;
    const running = record.running === true;
    const openWorkspaces = Array.isArray(record.openWorkspaces)
        ? record.openWorkspaces.filter((entry): entry is string => typeof entry === 'string')
        : [];
    return { available: true, enabled, running, openWorkspaces };
}
